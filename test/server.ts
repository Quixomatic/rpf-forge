/**
 * Server tests (no network, no model calls): the run-key guard, settings and key redaction, a full replay-model run
 * with tool calls and persistence, approvals (delete_path) and the file-tool sandbox.
 *
 *   bun run test/server.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startForge, type ForgeCore } from '#src/server/index.ts';
import { fileTools, globToRegExp, lineStat } from '#src/server/agent/file-tools.ts';
import { resolveInRoot } from '#src/server/agent/sandbox.ts';
import { scrubSecrets } from '#src/server/settings.ts';
import { WriteGate } from '#src/server/agent/write-gate.ts';
import { WebSocket as WsClient } from 'ws';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

process.env.FORGE_MOCK_DELAY_MS = '0';
let frameSeen = '';
let failed = 0;
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};

const TMP = mkdtempSync(join(tmpdir(), 'forge-test-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
mkdirSync(join(PROJ, 'components'), { recursive: true });
writeFileSync(join(PROJ, 'README.md'), '# Demo\n\nA test project.\n');
writeFileSync(join(PROJ, 'components', 'main.tsx'), 'export const a = 1;\nexport const b = 2;\n');
writeFileSync(join(PROJ, 'junk.txt'), 'delete me\n');

const mem = new Map<string, Record<string, string>>();
const core: ForgeCore = {
    version: '0.0.0-test',
    home: HOME,
    secrets: {
        get: (e) => ({ ...(mem.get(e) || {}) }),
        set: (e, s) => (Object.keys(s).length ? mem.set(e, s) : mem.delete(e)) && undefined,
        describe: () => ({ file: 'memory', keySource: 'test' }),
    },
    findWorkspace: () => '',
    workspaceFacts: () => null,
    mcpCommand: () => ({ command: 'false', args: [] }),
    agentGuide: () => '',
};

const srv = await startForge({ core, appDir: join(TMP, 'noapp'), open: PROJ, devMock: true });
const state = JSON.parse(readFileSync(join(HOME, 'forge-server.json'), 'utf8'));
const cookie = `forge_run=${state.run}; forge_csrf=${state.csrf}`;
const H = { cookie, 'x-forge-token': state.csrf, 'content-type': 'application/json' };

/** tRPC call (query = GET, mutation = POST). */
async function trpc(path: string, input?: unknown, mutation = false): Promise<any> {
    const url =
        `${srv.url}/api/trpc/${path}` +
        (mutation ? '' : input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`);
    const r = await fetch(url, {
        method: mutation ? 'POST' : 'GET',
        headers: H,
        body: mutation ? JSON.stringify(input ?? {}) : undefined,
    });
    const j: any = await r.json();
    if (j.error) throw new Error(`${path}: ${j.error.message}`);
    return j.result.data;
}

/** Reads a UI message stream (SSE) to the end; returns the chunks. */
async function chat(body: unknown): Promise<any[]> {
    const r = await fetch(`${srv.url}/api/chat`, { method: 'POST', headers: H, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`chat ${r.status}: ${await r.text()}`);
    const text = await r.text();
    return text
        .split('\n')
        .filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
        .map((l) => JSON.parse(l.slice(6)));
}

try {
    // Guard
    ok('no cookie → 401', (await fetch(`${srv.url}/api/trpc/meta`)).status === 401);
    ok(
        'wrong Host → 403',
        (await fetch(`${srv.url}/api/trpc/meta`, { headers: { ...H, host: 'evil.test' } })).status === 403
    );
    ok('no CSRF token → 403', (await fetch(`${srv.url}/api/trpc/meta`, { headers: { cookie } })).status === 403);
    ok(
        'foreign Origin on POST → 403',
        (
            await fetch(`${srv.url}/api/chat`, {
                method: 'POST',
                headers: { ...H, origin: 'https://evil.test' },
                body: '{}',
            })
        ).status === 403
    );
    const enter = await fetch(srv.enterUrl, { redirect: 'manual' });
    ok(
        'enter sets HttpOnly cookie',
        enter.status === 302 &&
            /forge_run=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Strict/.test(enter.headers.get('set-cookie') || '')
    );
    ok('bad enter key → 401', (await fetch(`${srv.url}/__forge/enter?k=00`, { redirect: 'manual' })).status === 401);
    ok('meta', (await trpc('meta')).version === '0.0.0-test');

    // Projects
    const projects = await trpc('projects.list');
    ok('opened project listed', projects.length === 1 && projects[0].path === PROJ);
    const pid = projects[0].id;

    // Settings: a key is write-only
    await trpc(
        'settings.saveConnection',
        { connection: { id: 'z', kind: 'zai', name: 'z.ai' }, apiKey: 'sk-test-1234567890abcd' },
        true
    );
    const s = await trpc('settings.get');
    const z = s.connections.find((c: any) => c.id === 'z');
    ok('key hint only', z.key.set && z.key.last4 === 'abcd' && !JSON.stringify(s).includes('1234567890'));
    ok(
        'zai default models',
        z.models.some((m: any) => m.id === 'glm-5.3') && z.models.some((m: any) => m.id === 'glm-5.3-flash')
    );
    ok('key stored as ai:<id>', mem.get('ai:z')?.apiKey === 'sk-test-1234567890abcd');
    await trpc('settings.saveConnection', { connection: { id: 'mock', kind: 'mock', name: 'Replay' } }, true);
    await trpc('settings.setDefault', { which: 'chat', model: { connectionId: 'mock', model: 'replay' } }, true);

    // A run: list_dir → read_file README → summary
    const c = await trpc('chats.create', { projectId: pid }, true);
    const chunks = await chat({
        projectId: pid,
        chatId: c.id,
        message: { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'What is in this project?' }] },
    });
    const types = chunks.map((x) => x.type);
    ok('stream has tool calls', types.includes('tool-input-available') && types.includes('tool-output-available'));
    ok('stream has reasoning and text', types.includes('reasoning-delta') && types.includes('text-delta'));
    ok(
        'finish metadata carries usage',
        chunks.some((x) => x.type === 'finish' && x.messageMetadata?.usage)
    );
    // The turn is saved after the stream ends: ask until it is there (5 s) instead of waiting a fixed time.
    let saved = await trpc('chats.get', { projectId: pid, chatId: c.id });
    for (const end = Date.now() + 5000; saved.messages.length < 2 && Date.now() < end; ) {
        await new Promise((r) => setTimeout(r, 25));
        saved = await trpc('chats.get', { projectId: pid, chatId: c.id });
    }
    const tools = saved.messages[1].parts.filter((p: any) => p.type.startsWith('tool-')).map((p: any) => p.type);
    ok('persisted turn', saved.messages.length === 2 && tools.join() === 'tool-list_dir,tool-read_file', tools.join());
    ok('title from first message', saved.title === 'What is in this project?');
    ok(
        'chat stored in rpf home, not project',
        existsSync(join(HOME, 'projects', pid, 'chats', `${c.id}.json`)) && !existsSync(join(PROJ, '.forge'))
    );

    // ask: the stream stops at the question; the answer (only for an open question) continues the turn.
    {
        const ca = await trpc('chats.create', { projectId: pid }, true);
        const q = await chat({
            projectId: pid,
            chatId: ca.id,
            message: { id: 'ua', role: 'user', parts: [{ type: 'text', text: 'ask me' }] },
        });
        ok(
            'ask: question streamed',
            q.some((x) => x.type === 'tool-input-available' && x.toolName === 'ask')
        );
        let rec = await trpc('chats.get', { projectId: pid, chatId: ca.id });
        const msg = structuredClone(rec.messages[1]);
        const part = msg.parts.find((p: any) => p.type === 'tool-ask');
        ok('ask: stored as an open question', part?.state === 'input-available');
        part.state = 'output-available';
        part.output = { answer: 'Grid' };
        const cont = await chat({ projectId: pid, chatId: ca.id, message: msg });
        const said = cont
            .filter((x) => x.type === 'text-delta')
            .map((x) => x.delta)
            .join('');
        ok('ask: answer continues the turn', said.includes('You chose Grid'), said);
        rec = await trpc('chats.get', { projectId: pid, chatId: ca.id });
        const again = structuredClone(rec.messages[1]);
        again.parts.find((p: any) => p.type === 'tool-ask').output = { answer: 'List' };
        const dup = await fetch(`${srv.url}/api/chat`, {
            method: 'POST',
            headers: H,
            body: JSON.stringify({ projectId: pid, chatId: ca.id, message: again }),
        });
        ok('ask: an answered question can’t be re-answered', dup.status === 409);
    }

    // shell: reads run; the project's scripts ask once per chat in Workspace mode (with the reason and the rule "Allow
    // for this chat" grants); code the gate can't read asks every time; rpf push refused.
    {
        writeFileSync(join(PROJ, 'exit.mjs'), 'process.exit(Number(process.argv[2]));\n');
        const cs = await trpc('chats.create', { projectId: pid }, true);
        const send = (text: string) =>
            chat({
                projectId: pid,
                chatId: cs.id,
                message: { id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] },
            });
        const said = (chunks: any[]) =>
            chunks
                .filter((x) => x.type === 'text-delta')
                .map((x) => x.delta)
                .join('');
        const r1 = await send('run git status');
        ok(
            'shell: read-only command runs without asking',
            !r1.some((x) => x.type === 'tool-approval-request') && /Exit code/.test(said(r1))
        );
        const r2 = await send('run node exit.mjs 3');
        const req = r2.find((x) => x.type === 'tool-approval-request');
        ok('shell: other commands ask', !!req);
        let rec = await trpc('chats.get', { projectId: pid, chatId: cs.id });
        const last = structuredClone(rec.messages[rec.messages.length - 1]);
        const sp = last.parts.find((p: any) => p.type === 'tool-shell' && p.state === 'approval-requested');
        ok(
            'shell: approval says why (command) and offers the build-tools grant',
            /^\[grant=shell:build\] command:/.test(sp?.approval?.requestReason || ''),
            sp?.approval?.requestReason
        );
        sp.state = 'approval-responded';
        sp.approval = { ...sp.approval, approved: true, reason: 'always' };
        const r3 = await chat({ projectId: pid, chatId: cs.id, message: last });
        ok('shell: approved command ran', /Exit code 3/.test(said(r3)), said(r3));
        rec = await trpc('chats.get', { projectId: pid, chatId: cs.id });
        ok(
            'shell: "Allow for this chat" saved the rule, not a prefix',
            (rec.grants || []).map((g: any) => g.key).join() === 'shell:build',
            rec.grants
        );
        const r4 = await send('run node exit.mjs 0');
        ok(
            'shell: the granted rule runs without asking',
            !r4.some((x) => x.type === 'tool-approval-request') && /Exit code 0/.test(said(r4)),
            said(r4)
        );
        const r4b = await send('run node -e "process.exit(0)"');
        const rq4b = r4b.find((x) => x.type === 'tool-approval-request');
        ok('shell: code the gate can’t read still asks, with no grant', !!rq4b);
        rec = await trpc('chats.get', { projectId: pid, chatId: cs.id });
        const p4b = rec.messages[rec.messages.length - 1].parts.find(
            (p: any) => p.type === 'tool-shell' && p.state === 'approval-requested'
        );
        ok(
            'shell: …and its card offers no grant',
            !/^\[grant=/.test(p4b?.approval?.requestReason || ''),
            p4b?.approval
        );
        // Decline it, so the chat is free for the next message.
        p4b.state = 'approval-responded';
        p4b.approval = { ...p4b.approval, approved: false };
        await chat({ projectId: pid, chatId: cs.id, message: rec.messages[rec.messages.length - 1] });
        const r5 = await send('run rpf push --yes');
        rec = await trpc('chats.get', { projectId: pid, chatId: cs.id });
        const p5 = rec.messages[rec.messages.length - 1].parts.find((p: any) => p.type === 'tool-shell');
        ok(
            'shell: rpf push refused (denied automatically)',
            p5?.state === 'output-denied' && /not run/.test(said(r5)),
            `${p5?.state} ${said(r5)}`
        );
        const r6 = await send('run rpf pull');
        const rq6 = r6.find((x) => x.type === 'tool-approval-request');
        rec = await trpc('chats.get', { projectId: pid, chatId: cs.id });
        const p6 = rec.messages[rec.messages.length - 1].parts.find(
            (p: any) => p.type === 'tool-shell' && p.state === 'approval-requested'
        );
        ok(
            'shell: instance-reaching command asks (instance)',
            !!rq6 && /^instance:/.test(p6?.approval?.requestReason || '')
        );
        const terms = await trpc('terminals.list', { projectId: pid });
        ok(
            'shell: commands mirrored as read-only sessions',
            terms.filter((t: any) => t.kind === 'command' && t.readOnly).length >= 3
        );
    }

    // Terminal: a real PTY over the WebSocket (cookie + Origin required), input echoed back through the shell.
    {
        const t = await trpc('terminals.create', { projectId: pid, cols: 100, rows: 30 }, true);
        ok('terminal: native PTY loaded', t.mode === 'pty', t.mode);
        const wsUrl = srv.url.replace('http', 'ws') + `/api/pty/${t.id}`;
        const refused = await new Promise<boolean>((r) => {
            const w = new WsClient(wsUrl, {
                headers: { cookie: `forge_run=${state.run}`, origin: 'https://evil.test' },
            });
            w.on('open', () => r(false));
            w.on('error', () => r(true));
            w.on('unexpected-response', () => r(true));
        });
        ok('terminal: foreign Origin refused', refused);
        const noCookie = await new Promise<boolean>((r) => {
            const w = new WsClient(wsUrl, { headers: { origin: srv.url } });
            w.on('open', () => r(false));
            w.on('error', () => r(true));
            w.on('unexpected-response', () => r(true));
        });
        ok('terminal: no run cookie refused', noCookie);
        const out = await new Promise<string>((resolve) => {
            const w = new WsClient(wsUrl, { headers: { cookie, origin: srv.url } });
            let buf = '';
            const done = setTimeout(() => (w.close(), resolve(buf)), 12_000);
            w.on('open', () =>
                setTimeout(() => w.send(JSON.stringify({ t: 'i', d: 'echo forge-pty-$((6*7))\r' })), 1500)
            );
            w.on('message', (m) => {
                const f = JSON.parse(String(m));
                if (f.t === 'o') buf += f.d;
                if (/forge-pty-42/.test(buf)) {
                    clearTimeout(done);
                    w.close();
                    resolve(buf);
                }
            });
        });
        ok('terminal: typed command runs in the shell', /forge-pty-42/.test(out), out.slice(-200));
        await trpc('terminals.close', { id: t.id }, true);
        ok('terminal: closed', !(await trpc('terminals.list', { projectId: pid })).some((x: any) => x.id === t.id));
    }

    // An edit run
    const c2 = await trpc('chats.create', { projectId: pid }, true);
    await chat({
        projectId: pid,
        chatId: c2.id,
        message: { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'edit components/main.tsx' }] },
    });
    ok(
        'edit applied',
        readFileSync(join(PROJ, 'components', 'main.tsx'), 'utf8').startsWith('export const a = 1; // forge\n')
    );

    // F3: the ledger behind the edit run: diff scopes, undo, outside edits, accept / revert, rewind.
    {
        const mainFile = join(PROJ, 'components', 'main.tsx');
        let rec = await trpc('chats.get', { projectId: pid, chatId: c2.id });
        const editPart = rec.messages[1].parts.find((p: any) => p.type === 'tool-edit_file');
        const editId = editPart?.output?.editId;
        ok('edit result carries its editId', typeof editId === 'string');
        // The context chip's number: the last model call (input + output), not the run's sum over its three steps.
        const runUsage = rec.messages[1].metadata?.usage;
        ok(
            'usage: context is the last call, smaller than the run total',
            runUsage?.context > 0 && runUsage.context < runUsage.input + runUsage.output,
            JSON.stringify(runUsage)
        );
        const ed = await trpc('edits.diff', { projectId: pid, editId });
        ok(
            'edit diff has before and after',
            ed.old.startsWith('export const a = 1;\n') && ed.new.startsWith('export const a = 1; // forge')
        );
        let files = await trpc('diffs.files', { projectId: pid, chatId: c2.id, scope: 'session' });
        ok(
            'session scope lists the edited file (agent)',
            files.length === 1 &&
                files[0].path === 'components/main.tsx' &&
                files[0].origin === 'agent' &&
                files[0].added === 1
        );
        const turn = await trpc('diffs.files', { projectId: pid, chatId: c2.id, scope: 'turn' });
        ok('turn scope lists it too', turn.length === 1);
        const u = await trpc('edits.undo', { projectId: pid, chatId: c2.id, editId }, true);
        ok(
            'undo restores the file',
            u.ok && readFileSync(mainFile, 'utf8') === 'export const a = 1;\nexport const b = 2;\n'
        );
        files = await trpc('diffs.files', { projectId: pid, chatId: c2.id, scope: 'session' });
        ok('after undo the session is clean', files.length === 0);
        const undoneIds = await trpc('edits.undone', { projectId: pid });
        ok('undone list has the edit', undoneIds.includes(editId));
        // Redo through the ledger (undo the undo), then an outside edit shows as such.
        const all = readFileSync(join(HOME, 'projects', pid, 'ledger.jsonl'), 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l));
        const undoRec = all.filter((r: any) => r.kind === 'undo').at(-1);
        await trpc('edits.undo', { projectId: pid, chatId: c2.id, editId: undoRec.editId }, true);
        writeFileSync(mainFile, readFileSync(mainFile, 'utf8') + '// by hand\n');
        files = await trpc('diffs.files', { projectId: pid, chatId: c2.id, scope: 'session' });
        ok('a change made outside Forge is marked outside', files[0]?.origin === 'outside');
        await trpc('diffs.accept', { projectId: pid, chatId: c2.id, path: 'components/main.tsx' }, true);
        files = await trpc('diffs.files', { projectId: pid, chatId: c2.id, scope: 'session' });
        ok('accept moves the session base (clean)', files.length === 0);
        writeFileSync(mainFile, 'changed again\n');
        await trpc('diffs.revert', { projectId: pid, chatId: c2.id, path: 'components/main.tsx' }, true);
        ok('revert goes back to the accepted base', readFileSync(mainFile, 'utf8').endsWith('// by hand\n'));
        // A human save from a file tab, guarded by the base hash.
        const fr = await trpc('files.read', { projectId: pid, path: 'components/main.tsx' });
        await trpc(
            'files.write',
            { projectId: pid, path: 'components/main.tsx', content: fr.content + '// tab\n', baseHash: fr.hash },
            true
        );
        const stale = await fetch(`${srv.url}/api/trpc/files.write`, {
            method: 'POST',
            headers: H,
            body: JSON.stringify({ projectId: pid, path: 'components/main.tsx', content: 'x', baseHash: fr.hash }),
        });
        ok(
            'file tab: save works, a stale save is refused',
            readFileSync(mainFile, 'utf8').endsWith('// tab\n') && stale.status === 409
        );
        const ro = await trpc('files.read', { projectId: pid, path: 'README.md' });
        ok('file tab: reads text with a hash', ro.hash.length === 64 && !ro.binary);
        // Ctrl/Cmd+click on an import: the workspace component, its .forge/deps copy, the kit's declare module line, a
        // relative file; nothing for an import the workspace has no file for.
        const put = (rel: string, text: string) => {
            mkdirSync(join(PROJ, rel, '..'), { recursive: true });
            writeFileSync(join(PROJ, rel), text);
        };
        put('components/@acme/card/main.tsx', 'export const card = 1;\n');
        put('components/@acme/card/row.tsx', 'export const row = 1;\n');
        put('.forge/deps/@app/field/main.tsx', 'export const field = 1;\n');
        put('.forge/types/host-kit.d.ts', "// kit\n\ndeclare module 'components:button' {\n}\n");
        const at = (specifier: string) =>
            trpc('files.resolveImport', { projectId: pid, from: 'components/@acme/card/main.tsx', specifier });
        const [own, dep, kit, rel, none] = await Promise.all([
            at('components:acme/card'),
            at('utilities:app/field'),
            at('components:button'),
            at('./row'),
            at('components:app/missing'),
        ]);
        ok(
            'resolveImport: workspace, .forge/deps, the kit line, relative, none',
            own?.path === 'components/@acme/card/main.tsx' &&
                dep?.path === '.forge/deps/@app/field/main.tsx' &&
                kit?.path === '.forge/types/host-kit.d.ts' &&
                kit.line === 3 &&
                rel?.path === 'components/@acme/card/row.tsx' &&
                none === null,
            { own, dep, kit, rel, none }
        );
        // Rewind: a fresh edit chat, rewound to before its first message.
        writeFileSync(mainFile, 'export const a = 1;\n');
        const cr = await trpc('chats.create', { projectId: pid }, true);
        await chat({
            projectId: pid,
            chatId: cr.id,
            message: { id: 'ur1', role: 'user', parts: [{ type: 'text', text: 'edit components/main.tsx' }] },
        });
        ok('rewind setup: edited', readFileSync(mainFile, 'utf8').includes('// forge'));
        const rw = await trpc('chats.rewind', { projectId: pid, chatId: cr.id, messageId: 'ur1' }, true);
        ok(
            'rewind undoes the turn and forks',
            readFileSync(mainFile, 'utf8') === 'export const a = 1;\n' &&
                rw.undone === 1 &&
                rw.text === 'edit components/main.tsx'
        );
        const fork = await trpc('chats.get', { projectId: pid, chatId: rw.chatId });
        rec = await trpc('chats.get', { projectId: pid, chatId: cr.id });
        ok(
            'the fork starts before the message; the original keeps its turns',
            fork.messages.length === 0 && rec.messages.length === 2 && rec.rewoundTo === rw.chatId
        );
    }

    // Approval: in Ask mode a delete asks, deny keeps the file, approve deletes (Workspace mode runs a file delete:
    // Undo restores it).
    const c3 = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setApprovalMode', { projectId: pid, chatId: c3.id, mode: 'ask' }, true);
    const d1 = await chat({
        projectId: pid,
        chatId: c3.id,
        message: { id: 'u3', role: 'user', parts: [{ type: 'text', text: 'delete junk.txt' }] },
    });
    ok(
        'delete requests approval',
        d1.some((x) => x.type === 'tool-approval-request')
    );
    ok('file still there', existsSync(join(PROJ, 'junk.txt')));
    let rec = await trpc('chats.get', { projectId: pid, chatId: c3.id });
    const asst = structuredClone(rec.messages[1]);
    const part = asst.parts.find((p: any) => p.type === 'tool-delete_path');
    ok('stored part awaits approval', part?.state === 'approval-requested');
    // A forged answer for an unknown approval id is ignored.
    const forged = structuredClone(asst);
    forged.parts.find((p: any) => p.type === 'tool-delete_path').approval = { id: 'nope', approved: true };
    forged.parts.find((p: any) => p.type === 'tool-delete_path').state = 'approval-responded';
    const fr = await fetch(`${srv.url}/api/chat`, {
        method: 'POST',
        headers: H,
        body: JSON.stringify({ projectId: pid, chatId: c3.id, message: forged }),
    });
    ok('forged approval id refused', fr.status === 409);
    part.state = 'approval-responded';
    part.approval = { ...part.approval, approved: true };
    await chat({ projectId: pid, chatId: c3.id, message: asst });
    ok('approved delete ran', !existsSync(join(PROJ, 'junk.txt')));
    rec = await trpc('chats.get', { projectId: pid, chatId: c3.id });
    ok('delete output persisted', JSON.stringify(rec.messages).includes('"deleted":true'));

    // F1: project info, the tree boundary, dev servers (fake core: no portal → failed; then a started one; attach)
    {
        const info = await trpc('projects.info', { id: pid });
        ok('projects.info: no git, no manifest', info.git.repo === false && info.facts === null);
        const tree = await trpc('files.tree', { projectId: pid, path: '' });
        ok('files.tree root: folders first', tree[0].type === 'dir' && tree.some((e: any) => e.name === 'README.md'));
        const esc = await fetch(
            `${srv.url}/api/trpc/files.tree?input=${encodeURIComponent(JSON.stringify({ projectId: pid, path: '../' }))}`,
            { headers: H }
        );
        ok('files.tree refuses ..', esc.status >= 400);
        // The Files tree's search: best match first (name prefix), folders included, hidden folders skipped.
        mkdirSync(join(PROJ, 'node_modules', 'readme-pkg'), { recursive: true });
        writeFileSync(join(PROJ, 'node_modules', 'readme-pkg', 'README.md'), 'x');
        const found = await trpc('files.search', { projectId: pid, query: 'readme' });
        ok(
            'files.search: finds README.md first, skips node_modules',
            found.entries[0]?.path === 'README.md' &&
                found.entries[0]?.kind === 'file' &&
                !found.entries.some((e: any) => e.path.startsWith('node_modules')),
            JSON.stringify(found.entries.slice(0, 3))
        );
        const none = await trpc('files.search', { projectId: pid, query: '' });
        ok('files.search: an empty query finds nothing', none.entries.length === 0 && none.truncated === false);
        // Raw bytes for image previews and downloads: cookie-gated GET (no CSRF header), inside the project only.
        writeFileSync(join(PROJ, 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
        const img = await fetch(`${srv.url}/api/files/${encodeURIComponent(pid)}/raw?path=pic.svg`, {
            headers: { cookie },
        });
        ok(
            'raw file: an image previews inline, sandboxed',
            img.status === 200 &&
                img.headers.get('content-type') === 'image/svg+xml' &&
                (img.headers.get('content-security-policy') || '').includes('sandbox') &&
                !img.headers.get('content-disposition')
        );
        const dl = await fetch(`${srv.url}/api/files/${encodeURIComponent(pid)}/raw?path=README.md`, {
            headers: { cookie },
        });
        ok(
            'raw file: anything else is an attachment',
            dl.status === 200 &&
                dl.headers.get('content-type') === 'application/octet-stream' &&
                (dl.headers.get('content-disposition') || '').startsWith('attachment')
        );
        const out = await fetch(`${srv.url}/api/files/${encodeURIComponent(pid)}/raw?path=../secret.txt`, {
            headers: { cookie },
        });
        const anon = await fetch(`${srv.url}/api/files/${encodeURIComponent(pid)}/raw?path=README.md`);
        ok(
            'raw file: refuses paths outside the project and requests without the cookie',
            out.status === 400 && anon.status === 401
        );
        const st = await trpc('dev.ensure', { projectId: pid }, true);
        ok('dev: no portal.mjs → failed no_portal', st.state === 'failed' && st.code === 'no_portal');
        writeFileSync(join(PROJ, 'portal.mjs'), 'export default {};\n');
        let closed = 0;
        core.startDevServer = async (_dir, log, extra) => {
            log('compiling');
            frameSeen = extra?.frameAncestors?.[0] || '';
            return {
                url: 'http://127.0.0.1:1',
                enterUrl: 'http://127.0.0.1:1/__rpf/enter?k=x',
                close: async () => void closed++,
            };
        };
        await trpc('dev.restart', { projectId: pid }, true);
        let run = await trpc('dev.status', { projectId: pid });
        for (const end = Date.now() + 5000; run.state !== 'running' && Date.now() < end; ) {
            await new Promise((r) => setTimeout(r, 25));
            run = await trpc('dev.status', { projectId: pid });
        }
        ok(
            'dev: started in process',
            run.state === 'running' && run.enterUrl.endsWith('k=x') && run.log.includes('compiling')
        );
        ok('dev: Forge origin allowed to frame', frameSeen === srv.url);
        await trpc('dev.stop', { projectId: pid }, true);
        ok('dev: stop closes it', closed === 1 && (await trpc('dev.status', { projectId: pid })).state === 'idle');
        // An rpf dev already serving the folder: attach (the parent process stands in for a live pid).
        mkdirSync(join(PROJ, '.forge', 'dev'), { recursive: true });
        writeFileSync(
            join(PROJ, '.forge', 'dev', 'session.json'),
            JSON.stringify({
                url: 'http://127.0.0.1:2',
                enterUrl: 'http://127.0.0.1:2/__rpf/enter?k=y',
                pid: process.ppid,
            })
        );
        const att = await trpc('dev.ensure', { projectId: pid }, true);
        ok('dev: attaches to an external rpf dev', att.state === 'attached' && att.url === 'http://127.0.0.1:2');
        await trpc('dev.stop', { projectId: pid }, true);
        rmSync(join(PROJ, '.forge'), { recursive: true, force: true });
        rmSync(join(PROJ, 'portal.mjs'), { force: true });
    }

    // F4: pushes through a fake engine: the dialog's dry run, the reviewed hash only, force needs the slug, commit.
    {
        const calls: any[] = [];
        let counter = 0;
        core.workspaceFacts = () => ({ portal: 'demo', instances: ['https://x.service-now.com'] });
        core.workspace = {
            status: async () => ({
                clean: false,
                counts: { clean: 3, local: 1, instance: 0, conflicts: 0, converged: 0 },
                local: [{ key: 'component:demo/kpi' }],
            }),
            check: async () => ({ ok: true, problems: [] }),
            push: async (_dir, args) => {
                calls.push(args);
                if (args.dryRun)
                    return {
                        dryRun: true,
                        planHash: `hash${String(++counter).padStart(8, '0')}`,
                        chunks: [{ updates: [{ key: 'component:demo/kpi' }] }],
                        app: 'x_demo',
                        updateSet: 'Demo',
                    };
                args.onProgress?.({ phase: 'chunk', chunk: 1, of: 2 });
                progressSeen.push(JSON.stringify((await trpc('push.state', { projectId: pid })).progress));
                args.onProgress?.({ phase: 'chunk', chunk: 2, of: 2 });
                return { dryRun: false, pushed: 1, planHash: args.planHash, status: { clean: true, counts: {} } };
            },
            diff: async (_dir, keys) => ({
                entries: keys.map((id) => ({ id, diffs: [{ from: 'base', to: 'local', diff: '+x' }] })),
            }),
            resolve: async (_dir, keys, action) => ({ resolved: keys, action }),
        };
        const progressSeen: string[] = [];
        const st = await trpc('push.status', { projectId: pid }, true);
        ok('push: status from the engine', st.counts.local === 1);
        const plan = await trpc('push.plan', { projectId: pid, force: false }, true);
        ok('push: dialog dry run', plan.result.planHash === 'hash00000001' && calls.at(-1).dryRun === true);
        const wrong = await fetch(`${srv.url}/api/trpc/push.run`, {
            method: 'POST',
            headers: H,
            body: JSON.stringify({ projectId: pid, planHash: 'hash99999999', force: false }),
        });
        ok('push: a hash that is not the latest plan is refused', wrong.status === 409 && calls.length === 1);
        await trpc('push.plan', { projectId: pid, force: true }, true);
        const noSlug = await fetch(`${srv.url}/api/trpc/push.run`, {
            method: 'POST',
            headers: H,
            body: JSON.stringify({ projectId: pid, planHash: 'hash00000002', force: true, confirm: 'nope' }),
        });
        ok('push: force without the slug typed back is refused', noSlug.status === 400 && calls.length === 2);
        // A project file changing after the dry run makes the plan stale (the watcher's files event).
        writeFileSync(join(PROJ, 'stale-probe.txt'), String(Date.now()));
        let staleState: any = {};
        for (let i = 0; i < 40 && !staleState.plan?.stale; i++) {
            await new Promise((r) => setTimeout(r, 100));
            staleState = await trpc('push.state', { projectId: pid });
        }
        rmSync(join(PROJ, 'stale-probe.txt'), { force: true });
        await new Promise((r) => setTimeout(r, 500));
        const staleRun = await fetch(`${srv.url}/api/trpc/push.run`, {
            method: 'POST',
            headers: H,
            body: JSON.stringify({ projectId: pid, planHash: 'hash00000002', force: true, confirm: 'demo' }),
        });
        ok(
            'push: a file change makes the plan stale',
            staleState.plan.stale === true && staleRun.status === 409 && calls.length === 2
        );
        await trpc('push.plan', { projectId: pid, force: true }, true);
        // Commit after push: make the project a git repository first.
        const g = (args: string[]) =>
            require('node:child_process').execFileSync('git', args, { cwd: PROJ, stdio: 'ignore' });
        let gitOk = true;
        try {
            g(['init', '-q']);
            g(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
            g(['config', 'user.email', 't@t']);
            g(['config', 'user.name', 't']);
        } catch {
            gitOk = false;
        }
        const pushed = await trpc(
            'push.run',
            {
                projectId: pid,
                planHash: 'hash00000003',
                force: true,
                confirm: 'demo',
                commit: { message: 'feat: demo' },
            },
            true
        );
        ok(
            'push: the reviewed plan is pushed with its hash',
            pushed.result.pushed === 1 && calls.at(-1).planHash === 'hash00000003' && calls.at(-1).dryRun === false
        );
        ok(
            'push: chunk progress is visible while pushing',
            progressSeen[0] === JSON.stringify({ phase: 'chunk', chunk: 1, of: 2 }),
            progressSeen[0]
        );
        const done = await trpc('push.state', { projectId: pid });
        ok(
            'push: progress clears after the push',
            done.running === false && done.progress === null && done.push.result.pushed === 1
        );
        if (gitOk)
            ok(
                'push: commit after push',
                pushed.commit?.ok === true && /Committed/.test(pushed.commit.message),
                JSON.stringify(pushed.commit)
            );
        const after = await fetch(`${srv.url}/api/trpc/push.run`, {
            method: 'POST',
            headers: H,
            body: JSON.stringify({ projectId: pid, planHash: 'hash00000003', force: true, confirm: 'demo' }),
        });
        ok('push: a spent plan can not be pushed again', after.status === 409);
        const df = await trpc('push.diff', { projectId: pid, keys: ['page:home'] });
        ok('push: the conflicts view reads the engine diff', df.entries[0].id === 'page:home');
        // vs instance: the files against .forge/base (local reads only).
        mkdirSync(join(PROJ, '.forge', 'base'), { recursive: true });
        writeFileSync(join(PROJ, '.forge', 'base', 'portal.mjs'), 'export default {};\n');
        writeFileSync(join(PROJ, '.forge', 'base', 'only-base.txt'), 'gone\n');
        writeFileSync(join(PROJ, 'portal.mjs'), 'export default { title: 1 };\n');
        const inst = await trpc('diffs.files', { projectId: pid, scope: 'instance' });
        const instFile = await trpc('diffs.file', { projectId: pid, scope: 'instance', path: 'portal.mjs' });
        ok(
            'diff: vs instance base',
            inst.some((f: any) => f.path === 'portal.mjs' && f.status === 'modified') &&
                inst.some((f: any) => f.path === 'only-base.txt' && f.status === 'deleted') &&
                !inst.some((f: any) => f.path === 'forge.workspace.json') &&
                instFile.old === 'export default {};\n',
            JSON.stringify(inst.map((f: any) => f.path))
        );
        rmSync(join(PROJ, '.forge', 'base'), { recursive: true, force: true });
        rmSync(join(PROJ, 'portal.mjs'), { force: true });
        const rs = await trpc('push.resolve', { projectId: pid, keys: ['page:home'], action: 'take-instance' }, true);
        ok('push: resolve passes through', rs.action === 'take-instance');
        rmSync(join(PROJ, '.git'), { recursive: true, force: true });
        core.workspaceFacts = () => null;
        delete core.workspace;
    }

    // F5: usage rows and the chat's cost, /compact (refused with too few turns, then a summary), runs after it.
    {
        const c5 = await trpc('chats.create', { projectId: pid }, true);
        let n5 = 0;
        const say = (text: string) =>
            chat({
                projectId: pid,
                chatId: c5.id,
                message: { id: `f5-${++n5}`, role: 'user', parts: [{ type: 'text', text }] },
            });
        await say('list tools');
        const u1 = await trpc('chats.usage', { projectId: pid, chatId: c5.id });
        ok(
            'usage: a run is recorded with its cost',
            u1.totals.calls === 1 && u1.totals.cost > 0 && Object.keys(u1.messages).length === 1,
            JSON.stringify(u1)
        );
        const early = await fetch(`${srv.url}/api/trpc/chats.compact`, {
            method: 'POST',
            headers: H,
            body: JSON.stringify({ projectId: pid, chatId: c5.id }),
        });
        ok('compact: refused while only recent turns exist', early.status === 400);
        for (let i = 0; i < 5; i++) await say('list tools');
        const comp = await trpc('chats.compact', { projectId: pid, chatId: c5.id }, true);
        ok('compact: older turns summarized by the helper model', comp.turns === 2 && /## Goal/.test(comp.summary));
        const rec = await trpc('chats.get', { projectId: pid, chatId: c5.id });
        ok('compact: kept on the chat, full history kept', rec.compactions.length === 1 && rec.messages.length === 12);
        const after = await say('list tools');
        ok(
            'compact: the next run works on the compacted context',
            after.some((x: any) => x.type === 'finish')
        );
        const rep = await trpc('usage.report', { days: 30 });
        ok(
            'usage: report with runs and the compaction',
            rep.totals.calls >= 8 && rep.kinds.some((k: any) => k.key === 'compaction') && rep.projects.length >= 1
        );
        const ov = await trpc('chats.overlaps', { projectId: pid, chatId: c5.id });
        ok('overlaps: none for a chat without edits', Array.isArray(ov) && ov.length === 0);
    }

    // No key → clear error
    await trpc('settings.setDefault', { which: 'chat', model: { connectionId: 'z', model: 'glm-5.3' } }, true);
    await trpc('settings.saveConnection', { connection: { id: 'z', kind: 'zai', name: 'z.ai' }, apiKey: '' }, true);
    const c4 = await trpc('chats.create', { projectId: pid }, true);
    const nk = await fetch(`${srv.url}/api/chat`, {
        method: 'POST',
        headers: H,
        body: JSON.stringify({
            projectId: pid,
            chatId: c4.id,
            message: { id: 'u4', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        }),
    });
    ok('no key → 400 no_key', nk.status === 400 && (await nk.json()).code === 'no_key');
} finally {
    await srv.close();
}

// Sandbox and helpers (no server)
let threw = '';
try {
    resolveInRoot(PROJ, '../outside.txt');
} catch (e) {
    threw = (e as Error).message;
}
ok('sandbox: .. refused', /outside the project/.test(threw));
const ft = fileTools(PROJ);
const w1: any = await (ft.write_file as any)
    .execute({ path: '.git/config', content: 'x' }, {})
    .catch((e: Error) => ({ error: e.message }));
ok('sandbox: .git write refused', /never writes inside \.git/.test(w1.error || ''));
const w2: any = await (ft.write_file as any)
    .execute({ path: 'forge.workspace.json', content: '{}' }, {})
    .catch((e: Error) => ({ error: e.message }));
ok('sandbox: manifest write refused', /owned by the workspace engine/.test(w2.error || ''));
const ed: any = await (ft.edit_file as any).execute(
    { path: 'README.md', edits: [{ oldText: 'missing', newText: 'x' }] },
    {}
);
ok('edit_file: no match reports 0 changes', /not found \(0 changes made\)/.test(ed.error || ''));
ok(
    'glob **',
    globToRegExp('components/**/*.tsx').test('components/a/b/main.tsx') && globToRegExp('**/*.md').test('README.md')
);
const st = lineStat('a\nb\nc', 'a\nB\nc\nd');
ok('lineStat', st.added === 2 && st.removed === 1);
ok(
    'scrub',
    !scrubSecrets('bad key sk-abcdefghijklmnop1234 Bearer abcdefghijklmnopqrstu', ['sk-abcdefghijklmnop1234']).includes(
        'abcdefghijklmnop'
    )
);

// Browser writes (write-gate.ts): no driving chat or the switch off → refusal stands; otherwise parked until answered.
{
    const events: any[] = [];
    let browserWrites = true;
    const fakeCtx: any = {
        store: { chat: () => ({ safety: { remoteWrites: false, browserWrites } }) },
        bus: { emit: (e: any) => events.push(e) },
    };
    const gate = new WriteGate(fakeCtx);
    const w = {
        method: 'PATCH',
        path: '/api/now/table/incident/' + 'a'.repeat(32),
        table: 'incident',
        fields: ['state'],
        reason: 'write',
    };
    ok('gate: no chat drives the browser → refusal stands', (await gate.decide('p1', w)) === null);
    gate.browserChat.set('p1', 'c1');
    browserWrites = false;
    ok('gate: Browser writes off → refusal stands', (await gate.decide('p1', w)) === null);
    browserWrites = true;
    const approved = gate.decide('p1', w);
    const [pending] = gate.list('c1');
    ok(
        'gate: parked write listed for its chat',
        !!pending && pending.table === 'incident' && events.at(-1)?.state === 'pending'
    );
    gate.answer(pending!.id, true);
    ok('gate: Approve lets it through', (await approved) === true && events.at(-1)?.state === 'approved');
    const declined = gate.decide('p1', w);
    gate.answer(gate.list('c1')[0]!.id, false);
    ok('gate: Decline refuses it', (await declined) === false && gate.list('c1').length === 0);
    const closing = gate.decide('p1', w);
    gate.closeAll();
    ok('gate: closing Forge declines what waits', (await closing) === false);
}

rmSync(TMP, { recursive: true, force: true });
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
