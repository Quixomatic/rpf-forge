/**
 * The update's steps before the hand-off, in a real Forge (the 0.3.6 → 0.3.7 update hung at "updating"): a temp
 * Forge (temp home) runs a project's preview with forge-core's real dev server against a fake instance, and Forge's
 * own headless agent browser has the preview open, holding connections to it the way the agent's preview does
 * (keep-alive sockets, the live-reload stream, AMB's long poll). Then:
 *
 * - stopping the preview servers finishes promptly (it waited on those connections forever before);
 * - Update runs every step, shows each in the state's log, and hands off (to a fake quitAndInstall: nothing is
 *   installed and nothing exits) within the deadlines.
 *
 * Skipped without Chrome / Edge.
 *
 *   bun run test/update-steps.ts
 */
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { startForge, type ForgeCore } from '#src/server/index.ts';
import type { UpdateApi, UpdateState } from '#src/server/core.ts';
import { HANDOFF_DEADLINE_MS } from '#src/server/updater.ts';
import { buildConfig } from '@quixomatic/rpf-core/config.ts';
import { ForgeClient } from '@quixomatic/rpf-core/client.ts';
import { startDevServer } from '@quixomatic/rpf-core/dev/server.ts';
import { stopEsbuild } from '@quixomatic/rpf-core/dev/compile.ts';
import { findBrowser } from '@quixomatic/rpf-core/dev/agent.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};

let browser = '';
try {
    browser = findBrowser();
} catch {
    console.log('skip  no Chrome / Edge: the update-steps test needs one');
    process.exit(0);
}

// The dev host's build isn't needed here: an assets folder with the two kit sheets the portal sheet imports, empty.
const assetsDir = mkdtempSync(join(tmpdir(), 'forge-update-steps-'));
mkdirSync(join(assetsDir, 'css'));
writeFileSync(join(assetsDir, 'css', 'tw-animate.css'), '');
writeFileSync(join(assetsDir, 'css', 'shadcn-tailwind.css'), '');

// A fake instance: a session for the dev server, and an /amb long poll that never answers.
let ambSeen = 0;
const instance: Server = createServer((req, res) => {
    const path = String(req.url || '').split('?')[0] ?? '';
    if (path === '/amb') {
        ambSeen++;
        return;
    }
    if (path.startsWith('/api/now/table/sys_user')) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'JSESSIONID=fake; Path=/' });
        return res.end(JSON.stringify({ result: [{ sys_id: 'u1', user_name: 'admin', name: 'Admin' }] }));
    }
    if (path.startsWith('/x/312987/portal/site/')) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end(`<script>var g_ck = '${'a'.repeat(64)}';</script>`);
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":{"message":"not here"}}');
});
await new Promise<void>((r) => instance.listen(0, '127.0.0.1', () => r()));
const instanceUrl = `http://127.0.0.1:${(instance.address() as AddressInfo).port}`;

const TMP = mkdtempSync(join(tmpdir(), 'forge-update-steps-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
mkdirSync(join(PROJ, 'components'), { recursive: true });
writeFileSync(
    join(PROJ, 'portal.mjs'),
    "export default { slug: 'steps-test', name: 'Steps test', pages: [{ route: 'home', name: 'Home', widgets: [] }] };\n"
);

const env: Record<string, string> = {
    RP_INSTANCE: instanceUrl,
    FORGE_AUTH: 'basic',
    RP_USER: 'admin',
    RP_PASSWORD: 'x',
};
const config = buildConfig((name) => env[name] || '');

// rpf's update API, faked: a newer version known, quitAndInstall only records the call.
const st: UpdateState = {
    current: '0.3.6',
    latest: '0.3.7',
    checkedAt: '',
    newer: true,
    installer: 'npm',
    command: 'npm install -g @quixomatic/rpf@latest',
    disabled: '',
};
let quit = 0;
let prepared = 0;
const update: UpdateApi = {
    state: () => ({ ...st }),
    check: async () => ({ ...st }),
    prepare: async () => {
        prepared++;
        await stopEsbuild();
        return [];
    },
    quitAndInstall: async () => {
        quit++;
        return { id: 'job1', target: '0.3.7', log: join(HOME, 'update.log') };
    },
    lastResult: () => null,
    clearResult: () => {},
};

const mem = new Map<string, Record<string, string>>();
const devLog: string[] = [];
const forgeLog: string[] = [];
const core: ForgeCore = {
    version: '0.3.6',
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
    findBrowser: () => browser,
    update,
    startDevServer: (dir, log, extra) =>
        startDevServer({
            dir,
            config,
            client: new ForgeClient(config),
            assetsDir,
            log: (l) => {
                devLog.push(l);
                log(l);
            },
            frameAncestors: extra?.frameAncestors,
        }),
};

const srv = await startForge({ core, appDir: join(TMP, 'noapp'), open: PROJ, log: (l) => forgeLog.push(l) });
const ctx = srv.ctx;
const pid = srv.projectId!;

/**
 * Polls until `cond` holds or `ms` passes.
 * @param cond the condition
 * @param ms the limit
 * @returns whether it held in time
 */
async function until(cond: () => boolean, ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (cond()) return true;
        await new Promise((r) => setTimeout(r, 100));
    }
    return cond();
}

/**
 * Starts the preview and opens it in Forge's agent browser (a new DevTools target); once the page has loaded, it
 * starts a long poll on /amb the way the dev host's record watch does (a portal with live components does it
 * itself), which the dev server proxies to the instance, where it stays open.
 * @returns whether the long poll reached the instance
 */
async function openPreview(): Promise<boolean> {
    ctx.dev.ensure(pid);
    const running = await until(() => ctx.dev.status(pid).state === 'running', 60_000);
    ok('preview: the dev server runs', running, JSON.stringify(ctx.dev.status(pid)));
    const endpoint = await ctx.browsers.endpoint(pid);
    const enter = ctx.dev.status(pid).enterUrl!;
    const r = await fetch(`${endpoint}/json/new?${enter}`, { method: 'PUT' });
    const target = (await r.json()) as { id: string; webSocketDebuggerUrl: string };
    ok('preview: opened in the agent browser', r.ok, String(r.status));
    let loaded = false;
    for (const end = Date.now() + 20_000; !loaded && Date.now() < end; ) {
        const list = (await (await fetch(`${endpoint}/json/list`)).json()) as { id: string; url: string }[];
        loaded = list.some((t) => t.id === target.id && t.url.includes('/x/312987/portal/site/'));
        if (!loaded) await new Promise((res) => setTimeout(res, 200));
    }
    ok('preview: the portal page loaded', loaded);
    const before = ambSeen;
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise<void>((res, rej) => {
        ws.onopen = () => res();
        ws.onerror = () => rej(new Error('DevTools socket failed'));
    });
    ws.send(
        JSON.stringify({
            id: 1,
            method: 'Runtime.evaluate',
            params: { expression: "void fetch('/amb?connectionType=long-polling')" },
        })
    );
    const polled = await until(() => ambSeen > before, 10_000);
    ws.close();
    return polled;
}

/* ---------------- Stopping the preview with the agent browser on it ---------------- */
{
    ok("preview: the page's long poll is waiting on the instance", await openPreview());
    const t0 = Date.now();
    const done = await Promise.race([
        ctx.dev.stopAll().then(() => true),
        new Promise<false>((r) => setTimeout(() => r(false), 5000)),
    ]);
    ok(`stop: preview servers stop with the agent browser connected (${Date.now() - t0} ms)`, done);
}

/* ---------------- The whole update up to the hand-off ---------------- */
{
    ok("preview again: the page's long poll is waiting on the instance", await openPreview());
    const t0 = Date.now();
    const r = await Promise.race([
        ctx.updater.install(),
        new Promise<null>((res) => setTimeout(() => res(null), HANDOFF_DEADLINE_MS + 5000)),
    ]);
    const ms = Date.now() - t0;
    ok(`update: handed off (${ms} ms)`, !!r?.job && quit === 1 && prepared === 1, JSON.stringify(r?.message));
    ok('update: well within the step deadlines (no step had to be forced)', ms < 6000, String(ms));
    const log = ctx.updater.state().log;
    for (const step of [
        'Closing the agent browser',
        'Stopping preview servers',
        'Closing MCP servers',
        'Closing idle Claude sessions',
        'Stopping the compiler',
    ])
        ok(
            `update: "${step}" started and finished in the progress`,
            log.includes(`${step}…`) && log.some((l) => l.startsWith(`${step}: done`)),
            log.join(' | ')
        );
    ok('update: the last line is the hand-off', log.at(-1) === 'Handing off to the installer…', log.join(' | '));
    ok(
        'update: progress in the server log',
        forgeLog.some((l) => l === 'update: Stopping preview servers…')
    );
    ok('update: the agent browser is gone', !(await ctx.browsers.info(pid)).running);
}

const t0 = Date.now();
await srv.close();
ok(`close: Forge closes promptly (${Date.now() - t0} ms)`, Date.now() - t0 < 10_000);
instance.closeAllConnections?.();
await new Promise<void>((r) => instance.close(() => r()));
await stopEsbuild();
try {
    rmSync(TMP, { recursive: true, force: true });
} catch {
    // Chrome may still release its profile a moment later; the temp folder goes with the OS's cleanup.
}
console.log(failed ? `${failed} failed` : 'all ok');
process.exit(failed ? 1 : 0);
