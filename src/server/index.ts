import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { createApp } from './app.ts';
import type { ForgeCore } from './core.ts';
import type { ForgeContext } from './context.ts';
import { EventBus } from './events.ts';
import { DevManager } from './dev.ts';
import { BrowserManager } from './agent/browser.ts';
import { McpManager } from './agent/mcp.ts';
import { WriteGate } from './agent/write-gate.ts';
import { PtyManager } from './pty.ts';
import { Ledger } from './ledger.ts';
import { FileWatchers } from './diffs.ts';
import { PushManager } from './push.ts';
import { SyncManager } from './sync.ts';
import { mockWorkspaceEngine } from './mock-engine.ts';
import { mockCreateEngine } from './mock-create.ts';
import { CreateManager } from './create.ts';
import { WebSocketServer } from 'ws';
import { CSRF_COOKIE, RUN_COOKIE, cookie, safeEqual } from './security.ts';
import { newKeys, type Keys } from './security.ts';
import { readJson, writeJson } from './paths.ts';
import { SettingsStore } from './settings.ts';
import { Store } from './store.ts';
import { ClaudeProvider } from './claude/provider.ts';
import { loadApprovalSecret } from './approvals.ts';
import { Updater } from './updater.ts';
import { reapTree, snapshotTree, withDeadline } from './shutdown.ts';
import { BROWSER_HOST, type ForgeHost } from './host.ts';
import { closeSpeech, handleVoiceSocket } from './speech/index.ts';
import { SPEECH_STREAM_PATH } from '#src/shared/speech.ts';
import { stopPsParser } from './agent/ps-parser.ts';

/**
 * The Forge server entry: `rpf forge` imports this file (assets/forge-app/server.mjs) and calls startForge.
 */

export type { ForgeCore } from './core.ts';
export type { ForgeHost, ForgeHostKind, HandoffRequest, HandoffResult } from './host.ts';

export interface ForgeOptions {
    core: ForgeCore;
    /** The built client folder (index.html + assets/). */
    appDir: string;
    /** A folder to open on start (a project; registered if new). */
    open?: string;
    /** Fixed port (default: a random free one). */
    port?: number;
    /** Rotate the persisted run key (browsers that entered before must use the new link). */
    newKey?: boolean;
    /** Offer the replay model (development and tests). */
    devMock?: boolean;
    log?: (line: string) => void;
    /** Where Forge runs (host.ts); default: a browser tab started by `rpf forge`. */
    host?: ForgeHost;
}

/** How long close() waits for each kind of child (MCP, agent browsers, preview servers) before forcing it. */
const CLOSE_STEP_MS = 5000;

/** After the ordered closes, how long the processes Forge started get to exit by themselves before they are killed. */
const CLOSE_REAP_GRACE_MS = 2000;

export interface ForgeServer {
    url: string;
    /** The launch link (carries the run key): never log it anywhere but the user's own terminal. */
    enterUrl: string;
    /** The run key and CSRF token, for a host that sets the cookies itself (the desktop window): never logged. */
    keys: Keys;
    /** The project opened on start, if any. */
    projectId?: string;
    /** The server context, for in-process tests and tooling (the context budget replay); never sent anywhere. */
    ctx: ForgeContext;
    /**
     * Stops everything: runs, sessions, children, the listener, then every process this one started that still runs
     * (shutdown.ts snapshotTree / reapTree), so nothing Forge started outlives it.
     */
    close(): Promise<void>;
    /**
     * Leaves a process (and what it starts) running when Forge closes: the detached update helper, which outlives
     * Forge on purpose to install and relaunch it.
     * @param pid the process id
     */
    spare(pid: number): void;
}

/**
 * Starts Forge on 127.0.0.1.
 * @returns the URLs and a close function (stops runs, then the listener)
 */
export async function startForge(o: ForgeOptions): Promise<ForgeServer> {
    // Like `rpf dev`, the run key and port persist (~/.rpforge/forge-server.json), so a browser that entered once
    // keeps working across restarts; --new-key rotates them.
    const stateFile = join(o.core.home, 'forge-server.json');
    const saved = o.newKey ? null : readJson<(Keys & { port?: number }) | null>(stateFile, null);
    const keys: Keys = saved && /^[0-9a-f]{64}$/.test(saved.run) && saved.csrf ? saved : newKeys();
    let bound = 0;
    const ctx: ForgeContext = {
        core: o.core,
        store: new Store(o.core.home),
        settings: new SettingsStore(o.core.home, o.core.secrets),
        bus: new EventBus(),
        runs: new Map(),
        // Persisted (owner-only), so approvals pending at a restart still verify after it.
        approvalSecret: loadApprovalSecret(o.core.home),
        devMock: !!o.devMock,
        dev: null as unknown as DevManager,
        browsers: null as unknown as BrowserManager,
        mcp: null as unknown as McpManager,
        writes: null as unknown as WriteGate,
        ptys: null as unknown as PtyManager,
        ledger: new Ledger(o.core.home),
        watch: null as unknown as FileWatchers,
        push: null as unknown as PushManager,
        sync: null as unknown as SyncManager,
        logins: new Map(),
        claude: null as unknown as ClaudeProvider,
        origin: () => `http://127.0.0.1:${bound}`,
        appDir: o.appDir,
        create: null as unknown as CreateManager,
        updater: null as unknown as Updater,
        host: o.host ?? BROWSER_HOST,
    };
    ctx.dev = new DevManager(ctx);
    ctx.browsers = new BrowserManager(ctx);
    ctx.mcp = new McpManager(ctx);
    ctx.writes = new WriteGate(ctx);
    ctx.ptys = new PtyManager(ctx);
    ctx.watch = new FileWatchers(ctx);
    ctx.push = new PushManager(ctx);
    ctx.sync = new SyncManager(ctx);
    ctx.claude = new ClaudeProvider(ctx);
    ctx.create = new CreateManager(ctx);
    ctx.updater = new Updater(o.core.update, (e) => ctx.bus.emit(e), {
        log: o.log,
        // What Forge started from the install folder: npm can't replace those files while they run (Windows). Each
        // step has a deadline (updater.ts); a late one is forced and the update goes on.
        installSteps: () => [
            {
                // First: its Chrome holds connections to the preview servers (and files in its profile).
                label: 'Closing the agent browser',
                run: () => ctx.browsers.closeAll(),
                force: () => ctx.browsers.killAll(),
            },
            {
                label: 'Stopping preview servers',
                run: async () => {
                    const n = await ctx.dev.stopAll();
                    return n ? [`Stopped ${n} preview server${n === 1 ? '' : 's'}.`] : [];
                },
                force: () => ctx.dev.abandonAll(),
            },
            {
                label: 'Closing MCP servers',
                run: () => ctx.mcp.closeAll(true),
                force: () => ctx.mcp.killAll(),
            },
            {
                label: 'Closing idle Claude sessions',
                run: () => {
                    // Idle sessions resume by session id on the next turn; a chat mid-turn keeps its session.
                    for (const id of [...ctx.claude.sessions.keys()])
                        if (!ctx.runs.has(id)) ctx.claude.closeSession(id);
                },
            },
        ],
    });
    // The replay workspace engine (development only): the push UI without an instance.
    if (o.devMock && process.env.FORGE_DEV_MOCK_PUSH === '1')
        ctx.core = { ...ctx.core, workspace: mockWorkspaceEngine() };
    // The scripted new-project engine (development only): the wizard without instance writes.
    if (o.devMock && process.env.FORGE_DEV_MOCK_CREATE === '1') ctx.core = { ...ctx.core, create: mockCreateEngine() };
    let projectId: string | undefined;
    if (o.open) projectId = ctx.store.openProject(o.open).id;

    const app = createApp(ctx, keys, o.appDir, () => bound);
    /** Listens on a port (0 = any free one). */
    const listen = (port: number) =>
        new Promise<ServerType>((resolve, reject) => {
            const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port }, (info) => {
                bound = (info as AddressInfo).port;
                resolve(s);
            });
            s.once('error', reject);
        });
    let server: ServerType;
    try {
        server = await listen(o.port ?? saved?.port ?? 0);
    } catch (e) {
        // The remembered port is taken (another program): take a free one. An explicit --port is the user's call.
        if (o.port || !saved?.port) throw e;
        server = await listen(0);
    }
    writeJson(stateFile, { run: keys.run, csrf: keys.csrf, port: bound });

    // Terminal I/O (design §1b): a WebSocket per session at /api/pty/<id>, under the same guard as HTTP: the Host,
    // the run cookie, and (WebSockets aren't covered by CORS) an Origin that must be Forge's own.
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
        const hosts = new Set([`127.0.0.1:${bound}`, `localhost:${bound}`]);
        const path = String(req.url || '').split('?')[0]!;
        const m = /^\/api\/pty\/([0-9a-f-]{36})$/.exec(path);
        // Voice input's live transcription (speech/stream.ts), under the same guard.
        const voice = path === SPEECH_STREAM_PATH;
        const origin = String(req.headers.origin || '').replace(/^https?:\/\//, '');
        const ok =
            (!!m || voice) &&
            hosts.has(String(req.headers.host || '')) &&
            hosts.has(origin) &&
            safeEqual(cookie(req.headers.cookie, RUN_COOKIE), keys.run) &&
            !!cookie(req.headers.cookie, CSRF_COOKIE);
        if (!ok) {
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
            if (voice) void handleVoiceSocket(ctx, ws);
            else if (!ctx.ptys.attach(ws, m![1]!)) ws.close(4404, 'unknown session');
        });
    });
    // The periodic update checks start once Forge is listening.
    ctx.updater.start();
    const url = `http://127.0.0.1:${bound}`;
    const to = projectId ? `/p/${projectId}` : '/';
    /** Processes close() leaves running (spare()). */
    const spared = new Set<number>();
    return {
        url,
        enterUrl: `${url}/__forge/enter?k=${keys.run}&to=${encodeURIComponent(to)}`,
        keys,
        projectId,
        ctx,
        spare(pid: number) {
            spared.add(pid);
        },
        async close() {
            // The process table first, while every parent is still alive: Claude Code's tool shells, its MCP servers
            // and anything a terminal detached are found through parents that the closes below end.
            const tree = await withDeadline(snapshotTree(process.pid, spared), CLOSE_STEP_MS);
            ctx.updater.stop();
            for (const a of ctx.runs.values()) a.abort();
            ctx.claude.closeAll();
            ctx.writes.closeAll();
            ctx.ptys.closeAll();
            ctx.watch.closeAll();
            // The shell rules' PowerShell parser (agent/ps-parser.ts), if a command was ever judged.
            stopPsParser();
            wss.close();
            // Each bounded: one stuck close would keep this process alive, and an update's helper waits for it to exit.
            if (!(await withDeadline(ctx.mcp.closeAll(true), CLOSE_STEP_MS)).done) ctx.mcp.killAll();
            // Voice input's worker, if it ever started, holds the model in memory.
            await withDeadline(closeSpeech(ctx), CLOSE_STEP_MS);
            if (!(await withDeadline(ctx.browsers.closeAll(), CLOSE_STEP_MS)).done) ctx.browsers.killAll();
            if (!(await withDeadline(ctx.dev.closeAll(), CLOSE_STEP_MS)).done) ctx.dev.abandonAll();
            await new Promise<void>((r) => {
                server.close(() => r());
                // Open event streams (one per tab) would hold close() forever; a restart needs the port back now.
                (server as { closeAllConnections?: () => void }).closeAllConnections?.();
            });
            // What the ordered closes didn't end (Claude Code finishing up after its stdin closed, a shell's detached
            // child): a moment to exit, then killed, so no Forge child keeps a port or the install's files.
            const killed = tree.done && tree.value ? await reapTree(tree.value, CLOSE_REAP_GRACE_MS) : [];
            if (killed.length)
                o.log?.(
                    `stopped ${killed.length} leftover process${killed.length === 1 ? '' : 'es'}: ${killed.join(', ')}`
                );
        },
    };
}
