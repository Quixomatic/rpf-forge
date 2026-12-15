import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { Hono } from 'hono';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import type { ForgeContext } from './context.ts';
import { RunError, runChat, type ChatRequest } from './agent/run.ts';
import { CSRF_COOKIE, RUN_COOKIE, guard, safeEqual, type Keys } from './security.ts';
import { router } from './trpc.ts';
import { blobMediaType, readBlob } from './agent/mcp.ts';
import { resolveInRoot } from './agent/sandbox.ts';
import { contentSecurityPolicy } from './csp.ts';
import { AttachmentError, readAttachment, saveAttachment } from './attachments.ts';
import { HandoffError, handleHandoff, type HandoffRequest } from './host.ts';
import { transcribeRequest } from './speech/index.ts';
import { SPEECH_TRANSCRIBE_PATH } from '#src/shared/speech.ts';
import { getRef, REF_IMAGE_TYPES, resolveInRef } from '@quixomatic/rpf-core/refs/refs.ts';
import { evidenceFile } from '@quixomatic/rpf-core/compare/evidence.ts';

/**
 * The Hono app (design §1b): the guard, the enter link, the AI SDK chat endpoint, tRPC, and the prebuilt client.
 */

const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
};

/**
 * Where a project usually keeps its icon: its root, then the folders web frameworks serve static files or app icons
 * from (public/ for Vite and CRA, app/ for Next, src/ and assets/ elsewhere). Tried in this order; the first file
 * that exists is the project's icon.
 */
const FAVICON_CANDIDATES: string[] = (
    [
        ['', ['favicon.svg', 'favicon.ico', 'favicon.png']],
        ['public', ['favicon.svg', 'favicon.ico', 'favicon.png']],
        ['app', ['favicon.ico', 'favicon.png', 'icon.svg', 'icon.png']],
        ['src', ['favicon.ico', 'favicon.svg']],
        ['assets', ['icon.svg', 'icon.png', 'logo.svg', 'logo.png']],
    ] as const
).flatMap(([dir, names]) => names.map((name) => (dir ? `${dir}/${name}` : name)));
const FAVICON_TYPES: Record<string, string> = {
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.png': 'image/png',
};

/** Content types for the File tab's image previews (anything else is served as a download). */
const PREVIEW_TYPES: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.ico': 'image/x-icon',
    '.svg': 'image/svg+xml',
};

/**
 * Builds the app.
 * @param ctx the server context
 * @param keys this run's keys
 * @param appDir the built client (index.html, assets/)
 * @param port the bound port, read lazily (it is known only after listen)
 */
export function createApp(ctx: ForgeContext, keys: Keys, appDir: string, port: () => number): Hono {
    const app = new Hono();
    app.use('*', guard(keys, port));

    // The launch link: sets the run cookie (HttpOnly) and the CSRF cookie (readable by the page), then opens the app.
    app.get('/__forge/enter', (c) => {
        if (!safeEqual(c.req.query('k') || '', keys.run))
            return c.text('rpf forge: that link is from another run', 401);
        const to = c.req.query('to') || '/';
        c.header('Set-Cookie', `${RUN_COOKIE}=${keys.run}; Path=/; HttpOnly; SameSite=Strict`, { append: true });
        c.header('Set-Cookie', `${CSRF_COOKIE}=${keys.csrf}; Path=/; SameSite=Strict`, { append: true });
        // Only same-origin paths: never an open redirect.
        return c.redirect(/^\/(?!\/)/.test(to) ? to : '/', 302);
    });

    // The one-Forge lock's probe (forge-core/src/forge-lock.ts): which process this is, and nothing else.
    app.get('/__forge/health', (c) => c.json({ forge: true, pid: process.pid, host: ctx.host.kind }));

    // A second `rpf forge` or the desktop app handing off to this Forge (host.ts): open a project, focus, or stop.
    // Behind the run cookie and the CSRF token like every API call; callers read both from forge-server.json.
    app.post('/api/handoff', async (c) => {
        let body: HandoffRequest;
        try {
            body = await c.req.json();
        } catch {
            return c.json({ code: 'bad_request', message: 'Expected JSON' }, 400);
        }
        try {
            return c.json(handleHandoff(ctx, ctx.host, body || {}));
        } catch (e) {
            if (e instanceof HandoffError) return c.json({ code: e.code, message: e.message }, e.status as 400);
            return c.json({ code: 'failed', message: (e as Error).message }, 500);
        }
    });

    app.post('/api/chat', async (c) => {
        let body: ChatRequest;
        try {
            body = await c.req.json();
        } catch {
            return c.json({ code: 'bad_request', message: 'Expected JSON' }, 400);
        }
        try {
            return await runChat(ctx, body);
        } catch (e) {
            if (e instanceof RunError) return c.json({ code: e.code, message: e.message }, e.status as 400);
            return c.json({ code: 'failed', message: (e as Error).message }, 500);
        }
    });

    // Voice input's one-shot transcription (speech/index.ts; live recordings use the /ws/voice socket).
    app.post(SPEECH_TRANSCRIBE_PATH, async (c) => {
        const r = await transcribeRequest(ctx, new Uint8Array(await c.req.arrayBuffer()));
        return c.json(r.json, r.status);
    });

    // Screenshots and other blobs of a project (content-addressed, read-only; <img> can't send the CSRF header).
    app.get('/api/blob/:projectId/:id', (c) => {
        const b = readBlob(ctx.core.home, c.req.param('projectId'), c.req.param('id'));
        if (!b) return c.text('not found', 404);
        const type = blobMediaType(c.req.param('id'));
        return c.body(new Uint8Array(b), 200, {
            'Content-Type': type,
            'Cache-Control': 'private, max-age=31536000, immutable',
        });
    });

    // Chat attachments (T3's attachment store): the composer uploads each file as it is attached and sends only its
    // id with the message. The body is the raw file; its name and the pasted-text source ride in headers.
    app.post('/api/attachments/:projectId', async (c) => {
        const project = ctx.store.project(c.req.param('projectId'));
        if (!project) return c.json({ code: 'no_project', message: 'Unknown project' }, 404);
        let name = 'file';
        try {
            name = decodeURIComponent(c.req.header('x-forge-name') || 'file');
        } catch {
            // keep the default
        }
        try {
            const bytes = new Uint8Array(await c.req.arrayBuffer());
            const meta = saveAttachment(ctx.core.home, project.id, {
                name,
                mimeType: c.req.header('content-type') || 'application/octet-stream',
                bytes,
                source: c.req.header('x-forge-source') === 'pasted-text' ? 'pasted-text' : undefined,
            });
            return c.json(meta);
        } catch (e) {
            if (e instanceof AttachmentError) return c.json({ code: 'refused', message: e.message }, e.status as 400);
            return c.json({ code: 'failed', message: (e as Error).message }, 500);
        }
    });

    // An attachment's bytes (composer tiles, the user bubble): images inline, anything else as a download.
    app.get('/api/attachments/:projectId/:id', (c) => {
        const project = ctx.store.project(c.req.param('projectId'));
        const a = project ? readAttachment(ctx.core.home, project.id, c.req.param('id')) : null;
        if (!a) return c.text('not found', 404);
        const inline = a.type === 'image' && c.req.query('download') !== '1';
        return c.body(new Uint8Array(readFileSync(a.path)), 200, {
            'Content-Type': inline ? a.mimeType : 'application/octet-stream',
            'Cache-Control': 'private, max-age=31536000, immutable',
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            ...(inline ? {} : { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(a.name)}` }),
        });
    });

    // A reference's image (the References tab's thumbnails), through the reference read rules (no escape).
    app.get('/api/refs/:projectId/:id/file', (c) => {
        const project = ctx.store.project(c.req.param('projectId'));
        if (!project || project.missing) return c.text('not found', 404);
        const r = getRef(project.path, c.req.param('id'));
        if (!r) return c.text('not found', 404);
        let abs: string;
        try {
            abs = resolveInRef(project.path, r, c.req.query('path') || '').abs;
        } catch {
            return c.text('not found', 404);
        }
        const type = REF_IMAGE_TYPES[extname(abs).toLowerCase()];
        if (!type || !statSync(abs).isFile()) return c.text('not an image', 415);
        return c.body(new Uint8Array(readFileSync(abs)), 200, {
            'Content-Type': type,
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'; sandbox",
        });
    });

    // A saved comparison's or kept screenshot's image (the Compare tab, the Build plan tab's thumbnails), by evidence id.
    app.get('/api/compare/:projectId/:id/:file', (c) => {
        const project = ctx.store.project(c.req.param('projectId'));
        if (!project || project.missing) return c.text('not found', 404);
        const buf = evidenceFile(project.path, c.req.param('id'), c.req.param('file'));
        if (!buf) return c.text('not found', 404);
        return c.body(new Uint8Array(buf), 200, {
            'Content-Type': 'image/png',
            // A result's images never change (a new comparison gets a new id).
            'Cache-Control': 'private, max-age=31536000, immutable',
            'Content-Security-Policy': "default-src 'none'; sandbox",
        });
    });

    // A project's favicon for the sidebar (the reference app's candidate list, minus the macOS icon bundles). 404 when
    // the folder has none: the row falls back to the monogram.
    app.get('/api/projects/:projectId/favicon', (c) => {
        const project = ctx.store.project(c.req.param('projectId'));
        if (!project || project.missing) return c.text('not found', 404);
        for (const rel of FAVICON_CANDIDATES) {
            const file = join(project.path, rel);
            try {
                // A favicon is small; anything over 512 KB isn't one.
                if (!existsSync(file) || !statSync(file).isFile() || statSync(file).size > 512 * 1024) continue;
                return c.body(new Uint8Array(readFileSync(file)), 200, {
                    'Content-Type': FAVICON_TYPES[extname(file)] || 'application/octet-stream',
                    'Cache-Control': 'private, max-age=300',
                    // SVGs can carry script; an <img> never runs it, and a direct visit gets a sandbox.
                    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
                });
            } catch {
                // unreadable: try the next candidate
            }
        }
        return c.text('not found', 404);
    });

    // A project file's bytes for the File tab: image previews (<img> can't send the CSRF header, so this is a GET
    // under the run cookie, like the blobs) and the tree's Download. The path passes the same realpath boundary as the
    // agent's tools; anything that isn't a previewable image is sent as an attachment, never rendered as a page.
    app.get('/api/files/:projectId/raw', (c) => {
        const project = ctx.store.project(c.req.param('projectId'));
        if (!project || project.missing) return c.text('not found', 404);
        let abs: string;
        try {
            abs = resolveInRoot(project.path, c.req.query('path') || '').abs;
        } catch {
            return c.text('outside the project', 400);
        }
        if (!existsSync(abs) || !statSync(abs).isFile()) return c.text('not found', 404);
        if (statSync(abs).size > 64 * 1024 * 1024) return c.text('too large', 413);
        const name = abs.split(/[\\/]/).pop() || 'file';
        const type = PREVIEW_TYPES[extname(abs).toLowerCase()];
        const download = c.req.query('download') === '1' || !type;
        return c.body(new Uint8Array(readFileSync(abs)), 200, {
            'Content-Type': download ? 'application/octet-stream' : type,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            // SVGs can carry script: an <img> never runs it, and a direct visit gets a sandbox.
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            ...(download ? { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` } : {}),
        });
    });

    app.all('/api/trpc/*', (c) =>
        fetchRequestHandler({
            endpoint: '/api/trpc',
            req: c.req.raw,
            router,
            createContext: () => ctx,
            onError: ({ error, path }) => {
                if (error.code === 'INTERNAL_SERVER_ERROR') console.error(`[forge] ${path}: ${error.message}`);
            },
        })
    );

    // The client: files from appDir, every other path falls back to index.html (client-side routes).
    app.get('*', (c) => {
        const rel = normalize(decodeURIComponent(c.req.path)).replace(/^[\\/]+/, '');
        const file = join(appDir, rel);
        const safe = file.startsWith(appDir + sep) && existsSync(file) && statSync(file).isFile();
        // Only client routes (no file extension, outside assets/) fall back to index.html. A missing asset is a 404:
        // after an update, a tab still holding the old build asks for chunks that are gone, and HTML in their place
        // fails as "MIME type text/html" instead of the client's chunk-reload path seeing a load error.
        if (!safe && (rel.startsWith('assets' + sep) || rel.startsWith('assets/') || extname(rel)))
            return c.text('Not found', 404, { 'Cache-Control': 'no-store' });
        const target = safe ? file : join(appDir, 'index.html');
        if (!existsSync(target)) return c.text('rpf forge: the app build is missing (build packages/forge-app)', 500);
        const type = MIME[extname(target)] || 'application/octet-stream';
        // Hashed assets are immutable; index.html is never cached so a new build shows up on reload.
        const cache = rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-store';
        const body = readFileSync(target);
        if (type === MIME['.html']) {
            c.header('Content-Security-Policy', contentSecurityPolicy(body.toString('utf8'), c.req.header('host')!));
            c.header('X-Frame-Options', 'DENY');
        }
        return c.body(body, 200, { 'Content-Type': type, 'Cache-Control': cache });
    });
    return app;
}
