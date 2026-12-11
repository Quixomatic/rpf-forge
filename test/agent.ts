/**
 * F2 integration test: rpf's MCP tools wrapped for the agent (from source, a fake env-mode instance: no network is
 * used because no instance tool is called), the Safety switches, and the agent browser's live view (a real headless
 * Chrome / Edge, its screencast over SSE).
 *
 *   bun run test/agent.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER_START_MS } from '#src/server/agent/browser.ts';
import { startForge, type ForgeCore } from '#src/server/index.ts';
// forge-core is typechecked with its own settings: load the browser finder untyped.
const agentModule = '@quixomatic/rpf-core/dev/agent.ts';
const { findBrowser } = (await import(agentModule)) as { findBrowser: () => string };

process.env.FORGE_MOCK_DELAY_MS = '0';
// The env-mode instance rpf mcp starts with (nothing contacts it in this test).
Object.assign(process.env, {
    RP_INSTANCE: 'https://forge-agent-test.invalid',
    RP_USER: 'probe',
    RP_PASSWORD: 'probe',
    RPFORGE_KEY_SOURCE: 'env',
});
let failed = 0;
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};
/**
 * A check that reports but never fails the run (for what a hosted CI runner can't do).
 * @param name what is checked
 * @param cond the result
 * @param extra printed when it doesn't hold
 */
const warnOnly = (name: string, cond: boolean, extra = '') =>
    console.log(`${cond ? 'ok  ' : 'WARN'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);

const TMP = mkdtempSync(join(tmpdir(), 'forge-agent-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
mkdirSync(PROJ, { recursive: true });
writeFileSync(join(PROJ, 'README.md'), '# Agent test\n');
process.env.RPFORGE_HOME = HOME;
const cli = join(dirname(fileURLToPath(import.meta.resolve('@quixomatic/rpf/package.json'))), 'src', 'cli.ts');

const core: ForgeCore = {
    version: 'agent-test',
    home: HOME,
    secrets: null,
    findWorkspace: () => '',
    workspaceFacts: () => null,
    mcpCommand: () => ({ command: process.execPath, args: ['run', cli, 'mcp'] }),
    agentGuide: () => '',
    findBrowser: () => findBrowser(),
    profileFor: () => '',
};

const srv = await startForge({ core, appDir: join(TMP, 'noapp'), open: PROJ, devMock: true });
const st = JSON.parse(readFileSync(join(HOME, 'forge-server.json'), 'utf8'));
const H = {
    cookie: `forge_run=${st.run}; forge_csrf=${st.csrf}`,
    'x-forge-token': st.csrf,
    'content-type': 'application/json',
};
async function trpc(path: string, input?: unknown, mutation = false): Promise<any> {
    const url =
        `${srv.url}/api/trpc/${path}` +
        (mutation || input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`);
    const r = await fetch(url, {
        method: mutation ? 'POST' : 'GET',
        headers: H,
        body: mutation ? JSON.stringify(input ?? {}) : undefined,
    });
    const j: any = await r.json();
    if (j.error) throw new Error(`${path}: ${j.error.message}`);
    return j.result.data;
}
/** One chat turn with the replay model; returns the assistant's text. */
async function say(pid: string, chatId: string, text: string): Promise<string> {
    const r = await fetch(`${srv.url}/api/chat`, {
        method: 'POST',
        headers: H,
        body: JSON.stringify({
            projectId: pid,
            chatId,
            message: { id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] },
        }),
    });
    const body = await r.text();
    return body
        .split('\n')
        .filter((l) => l.startsWith('data: {'))
        .map((l) => JSON.parse(l.slice(6)))
        .filter((x) => x.type === 'text-delta')
        .map((x) => x.delta)
        .join('');
}

try {
    const pid = (await trpc('projects.list'))[0].id;
    await trpc('settings.saveConnection', { connection: { id: 'mock', kind: 'mock', name: 'Replay' } }, true);
    await trpc('settings.setDefault', { which: 'chat', model: { connectionId: 'mock', model: 'replay' } }, true);
    const c = await trpc('chats.create', { projectId: pid }, true);

    const t0 = Date.now();
    const safe = await say(pid, c.id, 'list tools');
    const names = safe.replace(/^Tools: /, '').split(', ');
    ok(
        `MCP tools offered (${names.length}, first run ${Date.now() - t0} ms)`,
        names.includes('search_docs') && names.includes('dev_open'),
        safe.slice(0, 200)
    );
    ok(
        'file tools and ask offered',
        names.includes('read_file') && names.includes('edit_file') && names.includes('ask')
    );
    ok('switch_app never offered', !names.includes('switch_app'));
    const deferredSafe = (await say(pid, c.id, 'list deferred tools')).replace(/^Deferred: /, '').split(', ');
    ok(
        'remote write tools hidden when Safe (not sent, not listed)',
        !names.includes('create_component') && !deferredSafe.includes('create_component')
    );
    ok(
        'rarely used tools deferred: listed under More tools, not sent',
        deferredSafe.includes('workspace_pull') && !names.includes('workspace_pull') && names.includes('load_tools')
    );
    ok('workspace_push offered (dry runs only)', names.includes('workspace_push'));

    await trpc(
        'chats.setSafety',
        { projectId: pid, chatId: c.id, safety: { remoteWrites: true, browserWrites: false } },
        true
    );
    const wide = (await say(pid, c.id, 'list deferred tools')).replace(/^Deferred: /, '').split(', ');
    ok(
        'remote write tools appear with Remote writes (listed, loaded on demand)',
        wide.includes('create_component') && wide.includes('apply_spec')
    );
    ok('switch_app still never offered', !wide.includes('switch_app'));

    // The agent browser started with the MCP child (FORGE_DEV_ATTACH): live frames over SSE. Forge reports a launch
    // that failed, with its reason; the limit (well over a launch's own) only catches one that never ends.
    let info: any = await trpc('agent.info', { projectId: pid });
    for (const end = Date.now() + 2 * BROWSER_START_MS; !info.running && !info.error && Date.now() < end; ) {
        await new Promise((r) => setTimeout(r, 250));
        info = await trpc('agent.info', { projectId: pid });
    }
    ok(
        'agent browser running, headless',
        info.running === true && info.headless === true,
        info.error || JSON.stringify(info)
    );
    if (info.running) {
        const port = readFileSync(join(PROJ, '.forge', 'dev', 'agent-browser', 'DevToolsActivePort'), 'utf8').split(
            /\r?\n/
        )[0];
        // Navigate the browser's page so it paints (the agent would do this with dev_open).
        const targets: any[] = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        const page = targets.find((t) => t.type === 'page');
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((r) => ws.addEventListener('open', r, { once: true }));
        const ac = new AbortController();
        const sse = fetch(
            `${srv.url}/api/trpc/agent.frames?input=${encodeURIComponent(JSON.stringify({ projectId: pid }))}`,
            {
                headers: { cookie: H.cookie },
                signal: ac.signal,
            }
        );
        setTimeout(
            () =>
                ws.send(
                    JSON.stringify({
                        id: 1,
                        method: 'Page.navigate',
                        params: { url: 'data:text/html,<h1 style="font:48px sans-serif">Forge agent test</h1>' },
                    })
                ),
            300
        );
        const res = await sse;
        const reader = res.body!.getReader();
        let got = '';
        const until = Date.now() + 10_000;
        while (Date.now() < until && !/"data":"[A-Za-z0-9+/]{100}/.test(got)) {
            const { value, done } = await Promise.race([
                reader.read(),
                new Promise<any>((r) => setTimeout(() => r({ value: undefined, done: false }), 500)),
            ]);
            if (done) break;
            if (value) got += new TextDecoder().decode(value);
        }
        const framed = /"data":"[A-Za-z0-9+/]{100}/.test(got);
        // The agent cursor: real DevTools input (what rpf's dev_click sends) reaches the live view as pointer events.
        got = '';
        const mouse = (id: number, type: string) =>
            ws.send(
                JSON.stringify({
                    id,
                    method: 'Input.dispatchMouseEvent',
                    params: { type, x: 120, y: 80, button: 'left', clickCount: 1 },
                })
            );
        mouse(2, 'mouseMoved');
        mouse(3, 'mousePressed');
        mouse(4, 'mouseReleased');
        const until2 = Date.now() + 5_000;
        while (Date.now() < until2 && !/"phase":"click"/.test(got)) {
            const { value, done } = await Promise.race([
                reader.read(),
                new Promise<any>((r) => setTimeout(() => r({ value: undefined, done: false }), 500)),
            ]);
            if (done) break;
            if (value) got += new TextDecoder().decode(value);
        }
        ac.abort();
        ws.close();
        // Hosted CI runners' headless Chrome doesn't send screencast frames in time (no GPU, no display): there the two
        // live-view checks only warn. On a developer machine they fail as usual.
        const check = process.env.CI ? warnOnly : ok;
        check('screencast frames stream to the client', framed);
        check(
            'agent pointer moves and clicks stream with the page coordinates',
            /"pointer":\{"x":120,"y":80,"phase":"move"/.test(got) && /"x":120,"y":80,"phase":"click"/.test(got),
            got.replace(/"data":"[^"]*"/g, '"data":…').slice(0, 300)
        );
    }
} finally {
    await srv.close();
}
// Chrome may still hold its profile for a moment on Windows: retry the cleanup.
await new Promise((r) => setTimeout(r, 1500));
try {
    rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
} catch {
    // left in the temp folder
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
