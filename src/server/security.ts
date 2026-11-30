import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';

/**
 * The local server's hardening (design §11), the same rules as `rpf dev`:
 * - 127.0.0.1 only (the listener) and a Host check against DNS rebinding;
 * - a per-run secret: `/__forge/enter?k=<key>` sets an HttpOnly, SameSite=Strict cookie, so other sites can't ride it;
 * - every API call also sends `X-Forge-Token` (the page reads it from a non-HttpOnly cookie set at enter): a CSRF
 *   check a cross-site form or img can't satisfy;
 * - a foreign Origin on a non-GET is refused; no CORS headers are ever sent.
 */

export const RUN_COOKIE = 'forge_run';
export const CSRF_COOKIE = 'forge_csrf';
export const CSRF_HEADER = 'x-forge-token';

export interface Keys {
    /** The run key printed in the launch link (64 hex chars). */
    run: string;
    /** The CSRF token the page echoes in X-Forge-Token. */
    csrf: string;
}

/** Fresh random keys for one server run. */
export function newKeys(): Keys {
    return { run: randomBytes(32).toString('hex'), csrf: randomBytes(24).toString('hex') };
}

/** Constant-time string compare (false for different lengths). */
export function safeEqual(a: string, b: string): boolean {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    return x.length === y.length && timingSafeEqual(x, y);
}

/** Reads one cookie from a Cookie header. */
export function cookie(header: string | undefined, name: string): string {
    const m = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(header || '');
    return m ? decodeURIComponent(m[1]!) : '';
}

/**
 * The guard middleware.
 * @param keys this run's keys
 * @param port the listening port (for the Host and Origin allow lists)
 */
export function guard(keys: Keys, port: () => number): MiddlewareHandler {
    return async (c, next) => {
        const hosts = new Set([`127.0.0.1:${port()}`, `localhost:${port()}`]);
        const host = c.req.header('host') || '';
        if (!hosts.has(host)) return c.text('rpf forge: wrong Host', 403);
        const path = c.req.path;
        // The enter link carries the key itself; the health probe answers only "a Forge, this pid" (forge-core's
        // lock uses it to tell a live Forge from a reused pid) and needs no key.
        if (path === '/__forge/enter' || path === '/__forge/health') return next();
        const cookies = c.req.header('cookie');
        if (!safeEqual(cookie(cookies, RUN_COOKIE), keys.run))
            return c.text('rpf forge: open the link rpf forge printed (it carries this run’s key)', 401);
        if (path.startsWith('/api/')) {
            const origin = c.req.header('origin');
            if (origin && c.req.method !== 'GET' && !hosts.has(origin.replace(/^https?:\/\//, '')))
                return c.text('rpf forge: foreign origin', 403);
            // SSE (EventSource) can't set headers: the subscription is a GET and read-only, and the cookie gates it.
            // The agent frames subscription, blob images, chat attachments, reference images and comparison images are
            // read-only GETs too, and so are the File tab's raw file bytes (image previews in an <img>, downloads through a link); the
            // SameSite=Strict run cookie still gates them, so another site can't make the browser send it.
            const sse =
                c.req.method === 'GET' &&
                (path.startsWith('/api/trpc/events') ||
                    path.startsWith('/api/trpc/agent.frames') ||
                    path.startsWith('/api/blob/') ||
                    /^\/api\/attachments\/[^/]+\/[^/]+$/.test(path) ||
                    /^\/api\/refs\/[^/]+\/[^/]+\/file$/.test(path) ||
                    /^\/api\/attachments\/[^/]+\/[^/]+$/.test(path) ||
                    /^\/api\/refs\/[^/]+\/[^/]+\/file$/.test(path) ||
                    /^\/api\/compare\/[^/]+\/[^/]+\/[a-z]+\.png$/.test(path) ||
                    /^\/api\/files\/[^/]+\/raw$/.test(path));
            if (!sse && !safeEqual(c.req.header(CSRF_HEADER) || '', keys.csrf))
                return c.text('rpf forge: missing token', 403);
        }
        await next();
        c.header('X-Content-Type-Options', 'nosniff');
        c.header('Referrer-Policy', 'no-referrer');
        if (
            !c.res.headers.has('Content-Security-Policy') &&
            (c.res.headers.get('content-type') || '').startsWith('text/html')
        )
            c.header('X-Frame-Options', 'DENY');
    };
}
