/**
 * B5 in Forge (.plans/forge-portal-builder.md §7, §10): T3's attachment limits, the attachment store and its routes,
 * user messages carrying only stored attachments, the model's view (saved-path lines, images for vision models, a
 * note for others, `@ref:` context envelopes, Claude's image blocks), the newest message's images surviving the
 * screenshot pass, read access to the store, ref_capture's approval (external URLs ask every time, never "always";
 * instance pages don't), the References router (Save to references, link, update, remove) and vision captions with
 * the replay model as the helper. No network, no live model.
 *
 *   bun run test/refs.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startForge, type ForgeCore } from '../src/server/index.ts';
import {
    MAX_ATTACHMENTS,
    MAX_FILE_BYTES,
    MAX_IMAGE_BYTES,
    MAX_INPUT_CHARS,
    MAX_TOTAL_IMAGE_BYTES,
    PASTED_TEXT_THRESHOLD,
    SUPPORTED_IMAGE_TYPES,
    attachmentLimitError,
    foldsPaste,
    nextPastedTextName,
} from '../src/shared/attachments.ts';
import {
    NO_VISION_ATTACHMENT,
    attachmentsDir,
    claudeAttachmentContent,
    projectReferences,
    shapeUserMessages,
} from '../src/server/attachments.ts';
import { pruneImages } from '../src/server/agent/context.ts';
import { fileTools } from '../src/server/agent/file-tools.ts';
import { classifyMcpTool, mcpNeedsApproval } from '../src/server/agent/mcp.ts';
import { makeGate } from '../src/server/claude/gate.ts';
import { promptForTranscript } from '../src/server/claude/query-runner.ts';
import { addFiles, getRef } from '../../forge-core/src/refs/refs.ts';

process.env.FORGE_MOCK_DELAY_MS = '0';
let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(
        `${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra).slice(0, 400)})` : ''}`
    );
};

const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
);
const TMP = mkdtempSync(join(tmpdir(), 'forge-refs-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
mkdirSync(PROJ, { recursive: true });
writeFileSync(join(PROJ, 'README.md'), '# Demo\n');

const core: ForgeCore = {
    version: '0.0.0-test',
    home: HOME,
    secrets: null,
    findWorkspace: () => '',
    workspaceFacts: () => null,
    mcpCommand: () => ({ command: 'false', args: [] }),
    agentGuide: () => '',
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

/** Uploads one attachment like the composer. */
async function upload(name: string, type: string, bytes: Uint8Array, extra: Record<string, string> = {}) {
    const r = await fetch(`${srv.url}/api/attachments/${pid}`, {
        method: 'POST',
        headers: {
            cookie,
            'x-forge-token': state.csrf,
            'content-type': type,
            'x-forge-name': encodeURIComponent(name),
            ...extra,
        },
        body: bytes as BodyInit,
    });
    return { status: r.status, body: (await r.json()) as any };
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

try {
    // T3's constants (packages/contracts/src/chatAttachment.ts, client-runtime textPaste.ts)
    ok(
        'limits: 100 attachments, 10 MiB image, 80 MiB images, 50 MiB file, 120k chars',
        MAX_ATTACHMENTS === 100 &&
            MAX_IMAGE_BYTES === 10 * 1024 * 1024 &&
            MAX_TOTAL_IMAGE_BYTES === 80 * 1024 * 1024 &&
            MAX_FILE_BYTES === 50 * 1024 * 1024 &&
            MAX_INPUT_CHARS === 120_000
    );
    ok(
        'image types: gif, jpeg, png, webp',
        SUPPORTED_IMAGE_TYPES.join() === 'image/gif,image/jpeg,image/png,image/webp'
    );
    ok(
        'paste folds at 32 KiB',
        PASTED_TEXT_THRESHOLD === 32 * 1024 && foldsPaste('x'.repeat(32 * 1024)) && !foldsPaste('x'.repeat(100))
    );
    ok('paste folds multi-byte text by bytes', foldsPaste('é'.repeat(17 * 1024)));
    ok('pasted-text names', nextPastedTextName(['pasted-text.txt']) === 'pasted-text-2.txt');
    ok(
        '101 attachments refused',
        !!attachmentLimitError(
            Array.from({ length: 101 }, () => ({ type: 'file' as const, mimeType: 'text/plain', sizeBytes: 1 }))
        )
    );
    ok(
        '81 MiB of images refused',
        !!attachmentLimitError(
            Array.from({ length: 9 }, () => ({
                type: 'image' as const,
                mimeType: 'image/png',
                sizeBytes: 9 * 1024 * 1024,
            }))
        )
    );

    // The store and its routes
    const img = await upload('shot.png', 'image/png', PNG);
    ok('upload: an image', img.status === 200 && img.body.type === 'image' && /^att-/.test(img.body.id), img);
    ok('stored under the rpf home', existsSync(join(attachmentsDir(HOME, pid), `${img.body.id}.png`)));
    const txt = await upload('pasted-text.txt', 'text/plain', Buffer.from('long paste'), {
        'x-forge-source': 'pasted-text',
    });
    ok('upload: a pasted-text file', txt.body.type === 'file' && txt.body.source === 'pasted-text');
    ok('upload: an empty file refused', (await upload('e.txt', 'text/plain', new Uint8Array())).status === 400);
    ok(
        'upload: an image over 10 MiB refused',
        (await upload('big.png', 'image/png', new Uint8Array(MAX_IMAGE_BYTES + 1))).status === 413
    );
    ok('upload: HEIC refused (not a model image type)', (await upload('a.heic', 'image/heic', PNG)).status === 415);
    const noToken = await fetch(`${srv.url}/api/attachments/${pid}`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'image/png' },
        body: PNG,
    });
    ok('upload: needs the CSRF token', noToken.status === 403);
    const got = await fetch(`${srv.url}/api/attachments/${pid}/${img.body.id}`, { headers: { cookie } });
    ok(
        'GET: the image inline with the cookie only',
        got.status === 200 && got.headers.get('content-type') === 'image/png'
    );
    const gotTxt = await fetch(`${srv.url}/api/attachments/${pid}/${txt.body.id}`, { headers: { cookie } });
    ok('GET: a file as a download', /attachment/.test(gotTxt.headers.get('content-disposition') || ''));
    ok(
        'GET: a bad id 404s',
        (await fetch(`${srv.url}/api/attachments/${pid}/..%2Fx`, { headers: { cookie } })).status === 404
    );

    // A reference to mention
    addFiles(PROJ, { files: [{ name: 'hero.png', bytes: PNG }], title: 'Brand <context>', id: 'brand' });

    // A run with attachments and a mention (the replay model reports what reached it)
    await trpc('settings.saveConnection', { connection: { id: 'mock', kind: 'mock', name: 'Replay' } }, true);
    await trpc('settings.setDefault', { which: 'chat', model: { connectionId: 'mock', model: 'replay' } }, true);
    const c = await trpc('chats.create', { projectId: pid }, true);
    const text = await chatText({
        projectId: pid,
        chatId: c.id,
        message: {
            id: 'u1',
            role: 'user',
            parts: [
                { type: 'text', text: 'attachments? compare with @ref:brand please' },
                { type: 'file', mediaType: 'image/png', filename: 'shot.png', url: `forge-attachment:${img.body.id}` },
                { type: 'file', mediaType: 'text/plain', filename: 'p.txt', url: `forge-attachment:${txt.body.id}` },
                {
                    type: 'file',
                    mediaType: 'image/png',
                    filename: 'evil.png',
                    url: `data:image/png;base64,${PNG.toString('base64')}`,
                },
                {
                    type: 'file',
                    mediaType: 'image/png',
                    filename: 'gone.png',
                    url: 'forge-attachment:att-00000000-0000-0000-0000-000000000000',
                },
            ],
        },
    });
    ok(
        'the model sees the image, both saved paths and the reference',
        text === 'I see 1 image, 2 saved paths and 1 reference.',
        text
    );
    const saved = await trpc('chats.get', { projectId: pid, chatId: c.id });
    const files = saved.messages[0].parts.filter((p: any) => p.type === 'file');
    ok(
        'stored: only the store’s attachments, by id (no data URLs)',
        files.length === 2 && files.every((p: any) => p.url.startsWith('forge-attachment:')),
        files
    );
    const noText = await trpc('chats.create', { projectId: pid }, true);
    await chatText({
        projectId: pid,
        chatId: noText.id,
        message: { id: 'u2', role: 'user', parts: [{ type: 'file', url: `forge-attachment:${img.body.id}` }] },
    });
    ok(
        'a message with only an image is titled by its name',
        (await trpc('chats.get', { projectId: pid, chatId: noText.id })).title === 'shot.png'
    );

    // The model's view, directly
    const msg: any = {
        id: 'm',
        role: 'user',
        parts: [
            { type: 'text', text: 'look' },
            { type: 'file', url: `forge-attachment:${img.body.id}` },
        ],
    };
    const vis = shapeUserMessages([msg], { home: HOME, projectId: pid, dir: PROJ, vision: true })[0] as any;
    ok(
        'vision: an image part first, then the text with the saved path',
        vis.parts[0].type === 'file' &&
            vis.parts[0].url.startsWith('data:image/png;base64,') &&
            /\[Attached image "shot.png" is saved at: .+shot|att-/.test(vis.parts[1].text),
        vis.parts
    );
    const blind = shapeUserMessages([msg], { home: HOME, projectId: pid, dir: PROJ, vision: false })[0] as any;
    ok(
        'no vision: no image part, the path and the note',
        blind.parts.length === 1 && blind.parts[0].text.includes(NO_VISION_ATTACHMENT)
    );
    const plain: any = { id: 'p', role: 'user', parts: [{ type: 'text', text: 'hello' }] };
    ok(
        'plain messages untouched',
        shapeUserMessages([plain], { home: HOME, projectId: pid, dir: PROJ, vision: true })[0] === plain
    );
    const env = projectReferences('see @ref:brand and @ref:nope.', PROJ);
    ok('envelope: marker for a known ref', env.includes('[Reference: Brand &lt;context>; ref=brand]'), env);
    ok(
        'envelope: one entry each, unknown unavailable',
        env.includes('<context kind="reference" id="brand">') &&
            env.includes('<context kind="reference" id="nope" unavailable="true"/>')
    );
    ok(
        'envelope: payload tags escaped',
        !/<context>/.test(env.split('<forge_context')[1]!.replace(/<context kind[^>]*>/g, '')),
        env
    );
    ok('envelope: the license rule and the tools', /study-only/.test(env) && /ref_view \{ id: "brand" \}/.test(env));
    ok('no mention, no envelope', projectReferences('email me @someone', PROJ) === 'email me @someone');
    const claude = claudeAttachmentContent(msg, { home: HOME, projectId: pid, dir: PROJ })!;
    ok(
        'Claude: a base64 image block, then the text',
        claude.images[0]?.type === 'image' &&
            (claude.images[0] as any).source.media_type === 'image/png' &&
            claude.text.startsWith('look')
    );
    ok(
        'Claude: no attachments → the plain path',
        claudeAttachmentContent(plain, { home: HOME, projectId: pid, dir: PROJ }) === null
    );
    ok(
        'replay transcripts list images without bytes',
        JSON.stringify(promptForTranscript([claude.images[0] as any, 'hi'])) ===
            '[{"type":"image","media_type":"image/png"},"hi"]'
    );

    // Screenshot pass: the newest user message keeps all its images
    const imgPart = { type: 'file', mediaType: 'image/png', data: 'x' };
    const pruned = pruneImages(
        [
            { role: 'user', content: [imgPart, imgPart] },
            { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
            { role: 'user', content: [imgPart, imgPart, imgPart] },
        ] as any,
        1
    ) as any[];
    ok('newest user images all kept', pruned[2].content.filter((p: any) => p.type === 'file').length === 3);
    ok('older user images pruned to the budget', pruned[0].content.filter((p: any) => p.type === 'file').length === 1);

    // Read access: the store, read-only, nothing else outside the project
    const tools: any = fileTools(PROJ, () => {}, [attachmentsDir(HOME, pid)]);
    const read = await tools.read_file.execute(
        { path: join(attachmentsDir(HOME, pid), `${txt.body.id}.txt`) },
        {} as any
    );
    ok('read_file reads a saved attachment', read.content === 'long paste', read);
    let refused = '';
    try {
        await tools.read_file.execute({ path: join(TMP, 'home', 'forge.json') }, {} as any);
    } catch (e: any) {
        refused = e.message;
    }
    ok('read_file refuses other paths outside the project', /outside/.test(refused), refused);
    let wrote = '';
    try {
        await tools.write_file.execute({ path: join(attachmentsDir(HOME, pid), 'x.txt'), content: 'x' }, {} as any);
    } catch (e: any) {
        wrote = e.message;
    }
    ok('writes into the store refused', /outside/.test(wrote), wrote);

    // ref_capture approvals
    ok('ref_capture is its own effect', classifyMcpTool('ref_capture', false) === 'capture');
    ok('ref_add is a local write', classifyMcpTool('ref_add', false) === 'local-write');
    ok('BYOK: an external capture needs approval', mcpNeedsApproval('capture', { url: 'https://x.test' }));
    ok('BYOK: an instance capture does not', !mcpNeedsApproval('capture', { url: '/esc', instance: true }));
    const asks: any[] = [];
    const gate = makeGate({
        root: PROJ,
        hosts: [],
        safety: { remoteWrites: false, browserWrites: false },
        allowPrefixes: [],
        mcpReadOnly: (n) => !['ref_capture', 'ref_add'].includes(n),
        mcpPinned: () => true,
        ask: async (req) => {
            asks.push(req);
            return { approved: true, always: true };
        },
        remember: () => asks.push('remembered'),
        readRoots: [attachmentsDir(HOME, pid)],
        planMode: true,
    });
    const ext: any = await gate('mcp__rpf__ref_capture', { url: 'https://example.test', widths: [1440, 390] });
    ok(
        'Claude: an external capture asks (even in plan mode)',
        ext.behavior === 'allow' && asks[0]?.kind === 'capture' && /example\.test at 1440 and 390/.test(asks[0].reason),
        asks
    );
    ok('Claude: "always" is never remembered for captures', !asks.includes('remembered'));
    const inst: any = await gate('mcp__rpf__ref_capture', { url: '/esc', instance: true });
    ok('Claude: an instance capture runs', inst.behavior === 'allow' && asks.length === 1);
    ok(
        'Claude: ref_add runs in plan mode',
        ((await gate('mcp__rpf__ref_add', { files: ['a.png'] })) as any).behavior === 'allow'
    );
    ok(
        'Claude: Read opens a saved attachment',
        ((await gate('Read', { file_path: join(attachmentsDir(HOME, pid), `${img.body.id}.png`) })) as any).behavior ===
            'allow'
    );
    ok(
        'Claude: Read elsewhere outside the project refused',
        ((await gate('Read', { file_path: join(HOME, 'forge.json') })) as any).behavior === 'deny'
    );

    // The References router
    const fromAtt = await trpc(
        'refs.fromAttachments',
        { projectId: pid, attachmentIds: [img.body.id], title: 'Screens' },
        true
    );
    ok(
        'Save to references: a new image reference, study-only',
        fromAtt.id === 'screens' && fromAtt.files[0] === 'shot.png' && fromAtt.license === 'study-only',
        fromAtt
    );
    const list = await trpc('refs.list', { projectId: pid });
    ok(
        'list: references with their main image',
        list.refs.some((r: any) => r.id === 'screens' && r.mainImage === 'shot.png')
    );
    await trpc('refs.update', { projectId: pid, id: 'screens', license: 'own', notes: 'our app' }, true);
    ok(
        'update: license and notes',
        getRef(PROJ, 'screens')?.license === 'own' && getRef(PROJ, 'screens')?.notes === 'our app'
    );
    const thumb = await fetch(`${srv.url}/api/refs/${pid}/screens/file?path=shot.png`, { headers: { cookie } });
    ok('thumbnail route serves the image', thumb.status === 200 && thumb.headers.get('content-type') === 'image/png');
    ok(
        'thumbnail route refuses an escape',
        (await fetch(`${srv.url}/api/refs/${pid}/screens/file?path=../index.json`, { headers: { cookie } })).status ===
            404
    );

    // Vision captions with the replay model as the helper
    ok('helper: the replay model can see images', list.describeHelper.model === 'replay', list.describeHelper);
    const d1 = await trpc('refs.describe', { projectId: pid, id: 'screens' }, true);
    ok('describe: the helper’s caption', /^Replay caption: .*\(1 image\)/.test(d1.description), d1);
    ok('describe: cached in ref.json', getRef(PROJ, 'screens')?.description === d1.description);
    const usage = readFileSync(join(HOME, 'projects', pid, 'usage.jsonl'), 'utf8');
    ok('describe: a caption usage row', usage.includes('"kind":"caption"'));
    const rows = usage.split('\n').filter((l) => l.includes('"caption"')).length;
    await trpc('refs.describe', { projectId: pid, id: 'screens' }, true);
    ok(
        'describe again: cached, no model call',
        readFileSync(join(HOME, 'projects', pid, 'usage.jsonl'), 'utf8')
            .split('\n')
            .filter((l) => l.includes('"caption"')).length === rows
    );
    await trpc(
        'settings.saveConnection',
        { connection: { id: 'z2', kind: 'zai', name: 'GLM', apiKey: 'sk-test' } },
        true
    );
    await trpc('settings.setDefault', { which: 'helper', model: { connectionId: 'z2', model: 'glm-5.3' } }, true);
    const blindHelper = (await trpc('refs.list', { projectId: pid })).describeHelper;
    ok('helper without vision: says so', /can't see images/.test(blindHelper.error || ''), blindHelper);
    await trpc('refs.remove', { projectId: pid, id: 'screens' }, true);
    ok('remove: gone', !getRef(PROJ, 'screens'));
    let linkErr = '';
    try {
        await trpc('refs.link', { projectId: pid, path: 'relative' }, true);
    } catch (e: any) {
        linkErr = e.message;
    }
    ok('link: a relative path refused readably', /absolute/.test(linkErr), linkErr);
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
