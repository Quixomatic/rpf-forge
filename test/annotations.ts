/**
 * B8 in Forge (.plans/forge-portal-builder.md §7.6): the Preview's annotations router (saved to the workspace with
 * the component folder filled in, the screenshot through the core's annotationShot stored as a chat attachment, a
 * failed crop kept as an annotation without one, a bad payload refused), the composer's message (markers, one
 * envelope, the screenshots as file parts), the model receiving the record and the image (the replay model's
 * `annotations?`), `@ref:` mentions merging into the same envelope, and the bubble's split. No network, no live model.
 *
 *   bun run test/annotations.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startForge, type ForgeCore } from '../src/server/index.ts';
import { projectReferences } from '../src/server/attachments.ts';
import { annotationFileParts, withPendingAnnotations } from '../src/client/lib/preview-annotations.ts';
import { normalizeAnnotation, splitAnnotations } from '../../forge-core/src/annotations/annotation.ts';
import { addFiles } from '../../forge-core/src/refs/refs.ts';

process.env.FORGE_MOCK_DELAY_MS = '0';
let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(
        `${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra).slice(0, 500)})` : ''}`
    );
};

const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
);
const TMP = mkdtempSync(join(tmpdir(), 'forge-annotations-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
mkdirSync(join(PROJ, 'components', '@hr', 'card'), { recursive: true });
writeFileSync(join(PROJ, 'components', '@hr', 'card', 'component.json'), '{}');
writeFileSync(join(PROJ, 'README.md'), '# Demo\n');

let shotMode: 'ok' | 'fail' = 'ok';
const shots: string[] = [];
const core: ForgeCore = {
    version: '0.0.0-test',
    home: HOME,
    secrets: null,
    findWorkspace: () => '',
    workspaceFacts: () => null,
    mcpCommand: () => ({ command: 'false', args: [] }),
    agentGuide: () => '',
    // The crop runs in a browser in rpf; here it answers like one, or fails like a stopped dev server.
    annotationShot: async (dir: string, id: string) => {
        shots.push(id);
        if (shotMode === 'fail') throw new Error('No rpf dev server runs for this workspace');
        const a = JSON.parse(readFileSync(join(dir, '.forge', 'annotations', id, 'annotation.json'), 'utf8'));
        return {
            annotation: {
                ...a,
                screenshot: {
                    file: 'shot.png',
                    mimeType: 'image/png',
                    width: 1,
                    height: 1,
                    cropRect: { x: 0, y: 0, width: 1, height: 1 },
                },
            },
            image: { data: PNG.toString('base64'), mimeType: 'image/png', width: 1, height: 1 },
            path: `.forge/annotations/${id}/shot.png`,
        };
    },
};
const srv = await startForge({ core, appDir: join(TMP, 'noapp'), open: PROJ, devMock: true });
const pid = srv.projectId!;
const state = JSON.parse(readFileSync(join(HOME, 'forge-server.json'), 'utf8'));
const cookie = `forge_run=${state.run}; forge_csrf=${state.csrf}`;
const H = { cookie, 'x-forge-token': state.csrf, 'content-type': 'application/json' };

/** tRPC call (query = GET, mutation = POST). */
async function trpc(path: string, input?: unknown, mutation = false): Promise<any> {
    const url =
        `${srv.url}/api/trpc/${path}` + (mutation ? '' : `?input=${encodeURIComponent(JSON.stringify(input ?? {}))}`);
    const r = await fetch(url, {
        method: mutation ? 'POST' : 'GET',
        headers: H,
        body: mutation ? JSON.stringify(input ?? {}) : undefined,
    });
    const j: any = await r.json();
    if (j.error) throw new Error(`${path}: ${j.error.message}`);
    return j.result.data;
}

/** Reads a chat stream to the end; returns its text. */
async function chatText(body: unknown): Promise<string> {
    const r = await fetch(`${srv.url}/api/chat`, { method: 'POST', headers: H, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`chat ${r.status}: ${await r.text()}`);
    return (await r.text())
        .split('\n')
        .filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
        .map((l) => JSON.parse(l.slice(6)))
        .filter((c) => c.type === 'text-delta')
        .map((c) => c.delta)
        .join('');
}

/** An annotation as the dev page sends it. */
const pagePayload = (id: string, comment: string) => ({
    version: 1,
    id,
    pageUrl: 'http://127.0.0.1:5555/x/312987/portal/site/hr',
    pageTitle: 'HR',
    route: '',
    portal: 'hr',
    layout: 'app-shell',
    comment,
    viewport: { width: 1440, height: 900, theme: 'light' },
    elements: [
        {
            id: 'element-1',
            element: {
                tagName: 'div',
                selector: '[data-rp-placement="p1"]',
                htmlPreview: '<div>Card</div>',
                componentName: null,
                styles: '',
                text: 'Card',
                portal: {
                    placement: {
                        id: 'p1',
                        unit: 'placement:page:home/card',
                        component: 'hr/card',
                        name: 'Card',
                        region: 'main',
                        scope: 'page',
                    },
                    within: [],
                    kind: 'widget',
                    source: 'workspace',
                    embed: null,
                },
            },
            rect: { x: 10, y: 10, width: 100, height: 40 },
        },
    ],
    regions: [],
    screenshot: null,
    createdAt: new Date().toISOString(),
});

try {
    // The router: saved, enriched, screenshot stored as an attachment.
    const r1 = await trpc(
        'annotations.add',
        { projectId: pid, annotation: pagePayload('ann-20261129120000-aaaaaa', 'taller please') },
        true
    );
    ok(
        'add: saved to the workspace',
        existsSync(join(PROJ, '.forge', 'annotations', 'ann-20261129120000-aaaaaa', 'annotation.json'))
    );
    ok(
        'add: the component folder is filled in',
        r1.annotation.elements[0].element.portal.files === 'components/@hr/card/',
        r1.annotation.elements[0].element.portal
    );
    ok(
        'add: the screenshot is a chat attachment',
        r1.attachment?.type === 'image' &&
            r1.attachment.name === 'annotation-ann-20261129120000-aaaaaa.png' &&
            /^att-/.test(r1.attachment.id),
        r1.attachment
    );
    ok(
        'add: the saved path comes back',
        r1.shotPath === '.forge/annotations/ann-20261129120000-aaaaaa/shot.png' && !r1.shotError
    );
    ok('add: the crop ran once for it', shots.join() === 'ann-20261129120000-aaaaaa');

    shotMode = 'fail';
    const r2 = await trpc(
        'annotations.add',
        { projectId: pid, annotation: pagePayload('ann-20261129120001-bbbbbb', 'and blue') },
        true
    );
    ok(
        'add: a failed crop keeps the annotation without a screenshot',
        !r2.attachment && /dev server/.test(r2.shotError || ''),
        r2
    );
    let refused = '';
    try {
        await trpc('annotations.add', { projectId: pid, annotation: { id: 'nope' } }, true);
    } catch (e: any) {
        refused = e.message;
    }
    ok('add: a bad payload is refused', /valid annotation/.test(refused), refused);
    const listed = await trpc('annotations.list', { projectId: pid });
    ok('list: newest first', listed.length === 2 && listed[0].id === 'ann-20261129120001-bbbbbb', listed);

    // The composer's message: markers, one envelope, the screenshot as a file part.
    const pending = [
        {
            annotation: normalizeAnnotation(r1.annotation)!,
            status: 'ready' as const,
            attachment: r1.attachment,
            shotPath: r1.shotPath,
        },
        { annotation: normalizeAnnotation(r2.annotation)!, status: 'ready' as const, shotError: r2.shotError },
    ];
    const text = withPendingAnnotations('annotations?', pending);
    ok(
        'message: two markers and one envelope',
        text.split('[Preview annotation:').length === 3 && text.split('<forge_context').length === 2,
        text
    );
    ok(
        'message: the screenshot line names the attachment and the saved path',
        /screenshot: "annotation-ann-20261129120000-aaaaaa\.png" \(attached image\), saved at \.forge\/annotations\/ann-20261129120000-aaaaaa\/shot\.png/.test(
            text
        )
    );
    const parts = annotationFileParts(pending);
    ok(
        'message: one file part (the one with a screenshot)',
        parts.length === 1 && parts[0]!.url === `forge-attachment:${r1.attachment.id}`,
        parts
    );

    // The model gets the records and the image (the replay model says what reached it).
    await trpc('settings.saveConnection', { connection: { id: 'mock', kind: 'mock', name: 'Replay' } }, true);
    await trpc('settings.setDefault', { which: 'chat', model: { connectionId: 'mock', model: 'replay' } }, true);
    const c = await trpc('chats.create', { projectId: pid }, true);
    const reply = await chatText({
        projectId: pid,
        chatId: c.id,
        message: { id: 'u1', role: 'user', parts: [{ type: 'text', text }, ...parts] },
    });
    ok(
        'the model sees both annotations, the component and the image',
        reply === 'I see 2 preview annotations on Card (hr/card) (widget) and 1 image.',
        reply
    );
    const saved = await trpc('chats.get', { projectId: pid, chatId: c.id });
    const bubble = splitAnnotations(saved.messages[0].parts.find((p: any) => p.type === 'text').text);
    ok(
        'bubble: the text, then a chip per annotation (no envelope)',
        bubble.length === 3 &&
            bubble[0]!.type === 'text' &&
            bubble[1]!.type === 'annotation' &&
            bubble[2]!.type === 'annotation',
        bubble
    );

    // A reference mention joins the same envelope; a mention inside a comment is left alone.
    addFiles(PROJ, { files: [{ name: 'hero.png', bytes: PNG }], title: 'Brand', id: 'brand' });
    const withRef = projectReferences(
        withPendingAnnotations('match @ref:brand here', [
            {
                annotation: normalizeAnnotation(pagePayload('ann-20261129120002-cccccc', 'like @ref:brand'))!,
                status: 'ready',
            },
        ]),
        PROJ
    );
    ok(
        'refs: one envelope with the annotation and the reference',
        withRef.split('<forge_context').length === 2 &&
            /<context kind="reference" id="brand">/.test(withRef) &&
            /<context kind="preview-annotation"/.test(withRef),
        withRef
    );
    ok('refs: the mention in the text becomes a marker', /match \[Reference: Brand; ref=brand\] here/.test(withRef));
    ok('refs: the mention in the comment stays as typed', /comment: like @ref:brand/.test(withRef));
} finally {
    await srv.close();
    try {
        rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
        // left in the temp folder
    }
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
