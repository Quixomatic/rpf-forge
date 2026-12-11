/**
 * Launching the agent's browser, with a stand-in for Chrome (a small Node script that writes the port file Chrome
 * writes, when and if it is told to): a slow start is waited for, a browser that exits is started again for a while,
 * a hung one ends with its reason, stopping ends a launch at once, and an MCP child that had to start without the
 * browser gets it on a later run.
 *
 *   bun run test/agent-browser.ts
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserManager, type BrowserLaunchLimits } from '#src/server/agent/browser.ts';
import { startForge, type ForgeCore } from '#src/server/index.ts';
import { pidAlive } from '#src/server/shutdown.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${!cond && extra !== '' ? `  (${JSON.stringify(extra)})` : ''}`);
};

const TMP = mkdtempSync(join(tmpdir(), 'forge-agent-browser-'));
const PROJ = join(TMP, 'proj');
mkdirSync(PROJ, { recursive: true });
process.env.RP_INSTANCE = 'https://forge-agent-browser.invalid';

const CHROME = join(TMP, 'chrome.cjs');
writeFileSync(
    CHROME,
    `const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const [does, ms, ...args] = process.argv.slice(2);
const dir = args.find((a) => a.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
if (does === 'exit') setTimeout(() => process.exit(21), Number(ms));
if (does === 'answer') setTimeout(() => writeFileSync(join(dir, 'DevToolsActivePort'), '4567\\n/devtools'), Number(ms));
setInterval(() => {}, 1000);
`
);
/** An MCP server with one tool, `browser`: the browser it was started with. */
const MCP = join(TMP, 'mcp.cjs');
writeFileSync(
    MCP,
    `const tools = [{ name: 'browser', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }];
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }
        : method === 'tools/list' ? { tools }
        : { content: [{ type: 'text', text: JSON.stringify({ attach: process.env.FORGE_DEV_ATTACH || '', pid: process.pid }) }] };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
}).on('close', () => process.exit(0));
`
);

const NODE = process.platform === 'win32' ? 'node.exe' : 'node';
const core: ForgeCore = {
    version: '0.0.0-test',
    home: join(TMP, 'home'),
    secrets: null,
    findWorkspace: () => '',
    workspaceFacts: () => null,
    mcpCommand: () => ({ command: NODE, args: [MCP] }),
    agentGuide: () => '',
    findBrowser: () => NODE,
    profileFor: () => '',
};
const srv = await startForge({ core, appDir: join(TMP, 'noapp'), open: PROJ });
const { ctx } = srv;
const pid = srv.projectId!;

/** The launches so far: what each stand-in does, and its process id. */
const starts: number[] = [];
/**
 * Replaces the project's browser manager.
 * @param does what each launch does in turn (`answer 300`, `exit 50`, `hang 0`), the last one repeating
 * @param limits the launch limits
 */
const browsers = (does: string[], limits: BrowserLaunchLimits): BrowserManager => {
    starts.length = 0;
    ctx.browsers = new BrowserManager(ctx, {
        ...limits,
        spawn: (exe, args, options) => {
            const script = does[Math.min(starts.length, does.length - 1)]!.split(' ');
            const child = spawn(exe, [CHROME, ...script, ...args], { ...options, windowsHide: true });
            starts.push(child.pid!);
            return child;
        },
    });
    return ctx.browsers;
};
/**
 * The error a promise rejects with ('' when it doesn't).
 * @param p the promise
 */
const rejection = (p: Promise<unknown>): Promise<string> =>
    p.then(
        () => '',
        (e: Error) => e.message
    );

try {
    {
        const b = browsers(['answer 1500'], { startMs: 20_000, retryMs: 500 });
        const launch = b.endpoint(pid);
        ok('a launch under way says so at once', (await b.info(pid)).starting === true);
        ok('a slow start is waited for, past the time for starting again', (await launch).endsWith(':4567'));
        ok('…with one process', starts.length === 1, starts);
        const info = await b.info(pid);
        ok('…and then it runs, headless', info.running && info.headless === true && !info.starting, info);
        await b.stop(pid);
        ok('stop ends it', !pidAlive(starts[0]!) && !(await b.info(pid)).running);
    }
    {
        const b = browsers(['exit 50', 'answer 50'], { startMs: 20_000, retryMs: 10_000 });
        ok('a browser that exits while starting is started again', (await b.endpoint(pid)).endsWith(':4567'));
        ok('…once', starts.length === 2, starts);
        await b.stop(pid);
    }
    {
        const b = browsers(['exit 50'], { startMs: 60_000, retryMs: 1_500 });
        const t = Date.now();
        const why = await rejection(b.endpoint(pid));
        ok('one that always exits fails with its exit code', /exit code 21/.test(why), why);
        ok('…when the time for starting again is over, not the whole limit', Date.now() - t < 15_000, Date.now() - t);
        const info = await b.info(pid);
        ok('…and the reason is reported', !info.running && info.error === why, info);
    }
    {
        const b = browsers(['hang 0', 'answer 50'], { startMs: 1_000, retryMs: 500 });
        const events: boolean[] = [];
        const off = ctx.bus.on((e) => e.type === 'agent' && events.push(e.running));
        const why = await rejection(b.endpoint(pid));
        ok('one that never answers fails', /did not answer within 1 seconds/.test(why), why);
        ok('…is killed', !pidAlive(starts[0]!));
        ok('…and the client hears about it', events.join() === 'false', events);
        ok('the next call launches again', (await b.endpoint(pid)).endsWith(':4567'));
        ok('…and the old reason is gone', !(await b.info(pid)).error);
        off();
        await b.stop(pid);
    }
    {
        const b = browsers(['hang 0'], { startMs: 60_000, retryMs: 20_000 });
        const why = rejection(b.endpoint(pid));
        while (!starts.length) await new Promise((r) => setTimeout(r, 20));
        const t = Date.now();
        await b.stop(pid);
        ok('stopping ends a launch at once', Date.now() - t < 10_000 && !pidAlive(starts[0]!), Date.now() - t);
        ok('…and is no failure to report', /stopped/.test(await why) && !(await b.info(pid)).error);
        const again = rejection(b.endpoint(pid));
        while (starts.length < 2) await new Promise((r) => setTimeout(r, 20));
        b.killAll();
        await again;
        ok('killAll ends a launch, and nothing starts again', starts.length === 2 && !pidAlive(starts[1]!), starts);
    }
    {
        // The browser is too slow for the first run: rpf's MCP server starts without it.
        browsers(['hang 0', 'answer 50'], { startMs: 800, retryMs: 500 });
        const safety = { remoteWrites: false, browserWrites: false };
        /** One run's view: the browser its MCP server was started with, and the server's process. */
        const run = async (): Promise<{ attach: string; pid: number }> => {
            const { tools, error } = await ctx.mcp.tools(pid, safety, 'chat');
            if (error) throw new Error(error);
            const r: any = await tools.browser!.execute!({}, { toolCallId: 'x', messages: [] } as any);
            return r.result;
        };
        const first = await run();
        ok('a failed launch leaves the MCP server without the browser', first.attach === '', first);
        const second = await run();
        ok('the next run right after keeps that server', second.pid === first.pid, second);
        const now = Date.now;
        Date.now = () => now() + 3 * 60_000;
        try {
            const other = ctx.store.createChat(pid, null);
            ctx.runs.set(other.id, new AbortController());
            const busy = await run();
            ok('…so does one while another chat runs', busy.pid === first.pid, busy);
            ctx.runs.delete(other.id);
            const later = await run();
            ok('a later run gets the browser', later.attach.endsWith(':4567') && later.pid !== first.pid, later);
            ok('…and keeps it', (await run()).pid === later.pid);
        } finally {
            Date.now = now;
        }
    }
} finally {
    await srv.close();
}
ok(
    'nothing started is left',
    starts.every((p) => !pidAlive(p))
);
rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
