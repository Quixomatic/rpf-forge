import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ForgeContext } from '#src/server/context.ts';
import { killTree, stopProcess } from '#src/server/shutdown.ts';

/**
 * The agent's browser per project (decision 8): the machine's Chrome / Edge, headless by default, with the profile
 * rpf's dev tools use (`.forge/dev/agent-browser`), started by Forge so the Agent tab can show a live view of it. The
 * project's `rpf mcp` child attaches to it (FORGE_DEV_ATTACH) and drives it with the `dev_*` tools, entering the dev
 * server read-only. "Open window" restarts it visible with the same profile.
 *
 * The live view is the DevTools screencast of the page the agent works in, as JPEG frames to every subscriber.
 */

export interface Frame {
    /** base64 JPEG */
    data: string;
    width: number;
    height: number;
    url: string;
}

/**
 * Where the agent's pointer went in its page (the Agent tab draws its cursor there). Coordinates are CSS pixels of
 * the viewport, the same space as a frame's width / height; `sequence` grows with every event so the client can
 * restart the fade and the click ripple.
 */
export interface Pointer {
    x: number;
    y: number;
    phase: 'move' | 'click';
    sequence: number;
}

/** A live-view message: a new frame, or where the agent's pointer went. */
export type LiveEvent = Frame | { pointer: Pointer };

/**
 * The blank page rpf's MCP child opens in this browser to re-encode images for the model (forge-core dev/agent.ts
 * IMAGE_ENCODER_URL): never the agent's page, so the live view doesn't follow it.
 */
const IMAGE_ENCODER_URL = 'about:blank#forge-image-encoder';

/** The page binding the pointer script reports through (present only while Forge's screencast is attached). */
const POINTER_BINDING = '__forgeAgentPointer';

/**
 * Runs in the agent's page: reports pointer moves and presses to Forge. rpf's dev tools drive the page with real
 * DevTools input (Input.dispatchMouseEvent), so these DOM events carry the coordinates the agent aimed at. Listeners
 * sit in the capture phase on window so the page can't stop them; the binding is looked up per event because it
 * disappears when Forge detaches.
 */
const POINTER_SCRIPT = `(() => {
    if (window.__forgeAgentPointerOn) return;
    Object.defineProperty(window, '__forgeAgentPointerOn', { value: true });
    let lastX = -1, lastY = -1;
    const send = (phase, e) => {
        // Chrome repeats a mousemove where the pointer already is after a click changes the layout (hover update):
        // not a move, and it would replace the click's ripple at once.
        if (phase === 'move' && e.clientX === lastX && e.clientY === lastY) return;
        lastX = e.clientX; lastY = e.clientY;
        const b = window['${POINTER_BINDING}'];
        if (typeof b === 'function') {
            try { b(JSON.stringify({ x: e.clientX, y: e.clientY, phase })); } catch (_) {}
        }
    };
    window.addEventListener('mousemove', (e) => send('move', e), { capture: true, passive: true });
    window.addEventListener('mousedown', (e) => send('click', e), { capture: true, passive: true });
})();`;

interface Running {
    proc: ChildProcess;
    endpoint: string;
    headless: boolean;
    cast?: Screencast;
}

/**
 * The URL of the browser's page (DevTools' target list, most recently active first), or undefined when it shows
 * nothing yet.
 * @param endpoint the DevTools HTTP endpoint
 */
async function pageUrl(endpoint: string): Promise<string | undefined> {
    try {
        const r = await fetch(`${endpoint}/json/list`, { signal: AbortSignal.timeout(1500) });
        const list = (await r.json()) as { type: string; url: string }[];
        return list.find((t) => t.type === 'page' && /^https?:/.test(t.url))?.url;
    } catch {
        return undefined;
    }
}

/** A minimal DevTools connection over Node's WebSocket (request / response by id, events by method). */
class Cdp {
    private id = 0;
    private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    readonly events = new EventEmitter();
    private constructor(private ws: WebSocket) {
        ws.addEventListener('message', (ev) => {
            const m = JSON.parse(String(ev.data));
            if (m.id && this.pending.has(m.id)) {
                const p = this.pending.get(m.id)!;
                this.pending.delete(m.id);
                if (m.error) p.reject(new Error(m.error.message));
                else p.resolve(m.result);
            } else if (m.method) this.events.emit(m.method, m.params, m.sessionId);
        });
        ws.addEventListener('close', () => this.events.emit('close'));
    }
    static async connect(url: string): Promise<Cdp> {
        const ws = new WebSocket(url);
        await new Promise<void>((res, rej) => {
            ws.addEventListener('open', () => res(), { once: true });
            ws.addEventListener('error', () => rej(new Error('could not connect to the agent browser')), {
                once: true,
            });
        });
        return new Cdp(ws);
    }
    send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
        const id = ++this.id;
        this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    }
    close() {
        try {
            this.ws.close();
        } catch {
            // already closed
        }
    }
}

/**
 * The screencast of the page the agent works in. rpf's dev tools open several pages in this browser (one per page
 * key: the agent's main page, `compare` for ref_compare, one per sub-agent), so every page is instrumented with the
 * pointer script and the live view follows activity: a new page, a page that navigates its main frame, or a page whose
 * pointer moves. Following only the newest page left the view (and the cursor) on ref_compare's page while the agent
 * clicked in its main page (B9 hr2: no cursor on the Agent tab).
 */
class Screencast {
    readonly frames = new EventEmitter();
    last: Frame | null = null;
    private sequence = 0;
    private cdp: Cdp | null = null;
    /** The followed page's session (frames come from it) and target. */
    private session = '';
    private target = '';
    private url = '';
    /** Every instrumented page: its DevTools session by target id, and back. */
    private sessions = new Map<string, string>();
    private targets = new Map<string, string>();
    private stopped = false;

    constructor(private endpoint: string) {
        this.frames.setMaxListeners(50);
    }

    async start(): Promise<void> {
        const v: any = await (await fetch(`${this.endpoint}/json/version`)).json();
        this.cdp = await Cdp.connect(v.webSocketDebuggerUrl);
        const cdp = this.cdp;
        cdp.events.on('Page.screencastFrame', (p: any, sessionId: string) => {
            void cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }, sessionId).catch(() => {});
            if (sessionId !== this.session) return;
            this.last = { data: p.data, width: p.metadata.deviceWidth, height: p.metadata.deviceHeight, url: this.url };
            this.frames.emit('frame', this.last);
        });
        cdp.events.on('Runtime.bindingCalled', (p: any, sessionId: string) => {
            if (p.name !== POINTER_BINDING || !this.targets.has(sessionId)) return;
            try {
                const m = JSON.parse(p.payload);
                if (typeof m.x !== 'number' || typeof m.y !== 'number') return;
                // The agent acts in another page: show that page (its coordinates belong to it).
                if (sessionId !== this.session) void this.show(sessionId);
                const pointer: Pointer = {
                    x: m.x,
                    y: m.y,
                    phase: m.phase === 'click' ? 'click' : 'move',
                    sequence: ++this.sequence,
                };
                this.frames.emit('pointer', pointer);
            } catch {
                // a malformed payload: ignore it
            }
        });
        // A page that loads a new document in its main frame is where the agent went (dev_open).
        cdp.events.on('Page.frameNavigated', (p: any, sessionId: string) => {
            if (!p.frame?.parentId && sessionId !== this.session && this.targets.has(sessionId))
                void this.show(sessionId);
        });
        cdp.events.on('Target.targetCreated', (p: any) => {
            if (p.targetInfo.type === 'page' && p.targetInfo.url !== IMAGE_ENCODER_URL)
                void this.instrument(p.targetInfo.targetId, p.targetInfo.url).then((s) => s && this.show(s));
        });
        cdp.events.on('Target.targetInfoChanged', (p: any) => {
            if (p.targetInfo.type === 'page' && p.targetInfo.targetId === this.target) this.url = p.targetInfo.url;
        });
        cdp.events.on('Target.targetDestroyed', (p: any) => {
            const s = this.sessions.get(p.targetId);
            if (!s) return;
            this.sessions.delete(p.targetId);
            this.targets.delete(s);
            // The followed page closed (a sub-agent finished): show the newest page left.
            if (s === this.session) {
                this.session = '';
                const rest = [...this.targets.keys()];
                if (rest.length) void this.show(rest[rest.length - 1]!);
            }
        });
        await cdp.send('Target.setDiscoverTargets', { discover: true });
        const { targetInfos } = await cdp.send('Target.getTargets');
        const pages = (targetInfos as any[]).filter((t) => t.type === 'page' && t.url !== IMAGE_ENCODER_URL);
        for (const t of pages) await this.instrument(t.targetId, t.url);
        const pick = pages.find((t) => !t.url.startsWith('about:')) || pages[pages.length - 1];
        const s = pick && this.sessions.get(pick.targetId);
        if (s) await this.show(s);
    }

    /**
     * Attaches to a page and installs the agent cursor: a binding plus a script on every document (and the current
     * one) reporting its input. Once per page.
     * @param targetId the page target
     * @param url its URL now
     * @returns the page's session, or '' when it couldn't be attached
     */
    private async instrument(targetId: string, url: string): Promise<string> {
        if (!this.cdp || this.stopped) return '';
        const known = this.sessions.get(targetId);
        if (known) return known;
        let sessionId = '';
        try {
            sessionId = (await this.cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
        } catch {
            return '';
        }
        this.sessions.set(targetId, sessionId);
        this.targets.set(sessionId, targetId);
        if (!this.session) this.url = url;
        await this.cdp.send('Page.enable', {}, sessionId).catch(() => {});
        await this.cdp.send('Runtime.enable', {}, sessionId).catch(() => {});
        await this.cdp.send('Runtime.addBinding', { name: POINTER_BINDING }, sessionId).catch(() => {});
        await this.cdp
            .send('Page.addScriptToEvaluateOnNewDocument', { source: POINTER_SCRIPT }, sessionId)
            .catch(() => {});
        await this.cdp.send('Runtime.evaluate', { expression: POINTER_SCRIPT }, sessionId).catch(() => {});
        return sessionId;
    }

    /**
     * Switches the screencast to an instrumented page.
     * @param sessionId the page's session
     */
    private async show(sessionId: string): Promise<void> {
        if (!this.cdp || this.stopped || sessionId === this.session) return;
        const before = this.session;
        this.session = sessionId;
        this.target = this.targets.get(sessionId) || '';
        if (before) await this.cdp.send('Page.stopScreencast', {}, before).catch(() => {});
        try {
            const info = await this.cdp.send('Target.getTargetInfo', { targetId: this.target });
            if (this.session === sessionId) this.url = info.targetInfo?.url || this.url;
        } catch {
            // the page went away meanwhile: targetDestroyed moves on
        }
        await this.cdp
            .send(
                'Page.startScreencast',
                { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 1600, everyNthFrame: 1 },
                sessionId
            )
            .catch(() => {});
    }

    stop(): void {
        this.stopped = true;
        this.cdp?.close();
        this.cdp = null;
    }
}

/** How long a browser may take until it answers: a first start on a slow or busy machine can need half a minute. */
export const BROWSER_START_MS = 60_000;

/** The limits of a browser launch (tests shorten them). */
export interface BrowserLaunchLimits {
    /** A browser that still runs but hasn't answered after this long counts as hung. */
    startMs: number;
    /** A browser that exits while starting is started again during this long. */
    retryMs: number;
    /** Starts the process (tests use a stand-in for Chrome). */
    spawn?: (exe: string, args: string[], options: SpawnOptions) => ChildProcess;
}

/** What the client knows about a project's browser. */
export interface BrowserInfo {
    running: boolean;
    headless?: boolean;
    /** The page it shows. */
    url?: string;
    /** It is being launched. */
    starting?: boolean;
    /** Why the last launch failed (gone with the next launch). */
    error?: string;
}

export class BrowserManager {
    private running = new Map<string, Promise<Running>>();
    /** The launches under way: aborting one ends it at once. */
    private launching = new Map<string, AbortController>();
    /** Why each project's last launch failed. */
    private failures = new Map<string, string>();
    /** Every browser process started and not yet exited, launching ones included (killAll reaches them too). */
    private procs = new Set<ChildProcess>();
    /**
     * @param ctx the server context
     * @param limits how long a launch may take
     */
    constructor(
        private readonly ctx: ForgeContext,
        private readonly limits: BrowserLaunchLimits = { startMs: BROWSER_START_MS, retryMs: 20_000 }
    ) {}

    /** The agent profile folder of a project (the same folder rpf's dev tools use). */
    private profileDir(projectId: string): string {
        const p = this.ctx.store.project(projectId);
        if (!p) throw new Error('Unknown project');
        return join(p.path, '.forge', 'dev', 'agent-browser');
    }

    /** Whether this machine has a browser Forge can launch. */
    available(): boolean {
        try {
            return !!this.ctx.core.findBrowser?.();
        } catch {
            return false;
        }
    }

    /**
     * Launches (once) the project's browser; returns its DevTools HTTP endpoint (for FORGE_DEV_ATTACH). A failed
     * launch isn't kept: the next call launches again.
     * @param projectId the project
     * @param headless without a window
     * @throws why it didn't start
     */
    async endpoint(projectId: string, headless = true): Promise<string> {
        let r = this.running.get(projectId);
        if (!r) {
            const abort = new AbortController();
            this.launching.set(projectId, abort);
            this.failures.delete(projectId);
            const own = this.launch(projectId, headless, abort.signal).finally(() => {
                if (this.launching.get(projectId) === abort) this.launching.delete(projectId);
            });
            r = own;
            this.running.set(projectId, own);
            own.catch((e: Error) => {
                // Stopped meanwhile: not a failure, and the entry may already be the next launch's.
                if (this.running.get(projectId) !== own) return;
                this.running.delete(projectId);
                this.failures.set(projectId, e.message);
                this.ctx.bus.emit({ type: 'agent', projectId, running: false });
            });
        }
        return (await r).endpoint;
    }

    /**
     * Starts the browser and waits until it answers.
     * @param projectId the project
     * @param headless without a window
     * @param signal ends the launch (the browser is stopped)
     */
    private async launch(projectId: string, headless: boolean, signal: AbortSignal): Promise<Running> {
        if (!this.ctx.core.findBrowser) throw new Error('No browser launcher in this run');
        const exe = this.ctx.core.findBrowser();
        const dir = this.profileDir(projectId);
        mkdirSync(dir, { recursive: true });
        const portFile = join(dir, 'DevToolsActivePort');
        const args = [
            '--remote-debugging-port=0',
            `--user-data-dir=${dir}`,
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-extensions',
            '--window-size=1280,900',
            'about:blank',
        ];
        if (headless) args.unshift('--headless=new', '--hide-scrollbars');
        // A Chrome that exits at once usually found the profile still locked by the previous one (closing, or killed
        // a moment ago): it hands over and quits. Wait and launch again, but only for a while: the profile's owner may
        // stay. A Chrome that keeps running is only slow, and gets longer.
        const start = Date.now();
        let port = '';
        let proc!: ChildProcess;
        let failure = '';
        while (!port && !signal.aborted && Date.now() - start < this.limits.retryMs) {
            rmSync(portFile, { force: true });
            // Only the headless browser: hiding the visible one would start it without its window.
            const p = (this.limits.spawn ?? spawn)(exe, args, { stdio: 'ignore', windowsHide: headless });
            proc = p;
            this.procs.add(p);
            p.once('exit', () => this.procs.delete(p));
            p.once('error', (e) => {
                this.procs.delete(p);
                failure = `The agent browser could not be started: ${e.message}`;
            });
            while (!port && !failure && !signal.aborted && Date.now() - start < this.limits.startMs) {
                await new Promise((r) => setTimeout(r, 100));
                try {
                    if (existsSync(portFile)) port = readFileSync(portFile, 'utf8').split(/\r?\n/)[0]!.trim();
                } catch {
                    // Windows: Chrome still holds the file it is writing (EBUSY); read it on the next round.
                }
                if (p.exitCode !== null || p.signalCode !== null) break;
            }
            if (port || failure || (p.exitCode === null && p.signalCode === null)) break;
            await new Promise((r) => setTimeout(r, 500));
        }
        if (!port || signal.aborted) {
            const exit = proc?.exitCode ?? proc?.signalCode;
            if (proc?.pid) await stopProcess(proc);
            if (signal.aborted) throw new Error('The agent browser was stopped while it started');
            const seconds = Math.round((Date.now() - start) / 1000);
            throw new Error(
                failure ||
                    (exit != null
                        ? `The agent browser closed each time it was started (exit code ${exit}). Another browser may still be using its profile.`
                        : `The agent browser did not answer within ${seconds} seconds (no DevTools port)`)
            );
        }
        this.ctx.bus.emit({ type: 'agent', projectId, running: true, headless });
        proc.once('exit', () => this.ctx.bus.emit({ type: 'agent', projectId, running: false }));
        return { proc, endpoint: `http://127.0.0.1:${port}`, headless };
    }

    /**
     * Whether a project's browser runs (or is starting, or why it didn't start), whether it is headless, and the page
     * it shows (the Preview offers to follow the agent there; it never navigates the user's preview on its own).
     * @param projectId the project
     */
    async info(projectId: string): Promise<BrowserInfo> {
        // A launch can take a while: say so rather than holding the answer until it ends.
        if (this.launching.has(projectId)) return { running: false, starting: true };
        const r = this.running.get(projectId);
        const error = this.failures.get(projectId);
        if (!r) return { running: false, ...(error ? { error } : {}) };
        try {
            const x = await r;
            const running = x.proc.exitCode === null;
            return { running, headless: x.headless, ...(running ? { url: await pageUrl(x.endpoint) } : {}) };
        } catch {
            return { running: false };
        }
    }

    /**
     * Live frames of the project's browser (starts the screencast on first subscriber), with the agent's pointer
     * events in between. Yields the last frame first.
     * @param projectId the project whose browser to watch
     * @param signal the subscription's abort signal
     * @returns frames and `{ pointer }` events; only the newest frame when the client falls behind
     */
    async *frames(projectId: string, signal?: AbortSignal): AsyncGenerator<LiveEvent> {
        const r = this.running.get(projectId);
        if (!r) return;
        const run = await r;
        if (!run.cast) {
            run.cast = new Screencast(run.endpoint);
            await run.cast.start();
        }
        const cast = run.cast;
        let frame: Frame | null = cast.last;
        const pointers: Pointer[] = [];
        let wake: (() => void) | null = null;
        const on = (f: Frame) => {
            // Keep only the newest frame: a slow client skips frames instead of falling behind.
            frame = f;
            wake?.();
        };
        const onPointer = (p: Pointer) => {
            // Pointer events are tiny and few (the agent moves once before each click); keep a short tail.
            pointers.push(p);
            if (pointers.length > 8) pointers.shift();
            wake?.();
        };
        cast.frames.on('frame', on);
        cast.frames.on('pointer', onPointer);
        signal?.addEventListener('abort', () => wake?.());
        try {
            while (!signal?.aborted) {
                while (frame || pointers.length) {
                    if (frame) {
                        const f: Frame = frame;
                        frame = null;
                        yield f;
                    } else yield { pointer: pointers.shift()! };
                }
                await new Promise<void>((res) => (wake = res));
                wake = null;
            }
        } finally {
            cast.frames.off('frame', on);
            cast.frames.off('pointer', onPointer);
        }
    }

    /** Restarts the project's browser visible (or headless again); the MCP child re-attaches on its next start. */
    async reopen(projectId: string, headless: boolean): Promise<void> {
        await this.stop(projectId);
        await this.ctx.mcp.stop(projectId);
        await this.endpoint(projectId, headless);
    }

    /**
     * Stops the project's browser with its child processes (Chrome's network process keeps connections to the dev
     * server open, and on Windows a plain kill leaves it running) and waits for it to exit, at most a few seconds.
     * @param projectId the project
     */
    async stop(projectId: string): Promise<void> {
        const r = this.running.get(projectId);
        this.running.delete(projectId);
        this.failures.delete(projectId);
        // One still starting ends now instead of being waited for.
        this.launching.get(projectId)?.abort();
        if (!r) return;
        try {
            const x = await r;
            x.cast?.stop();
            await stopProcess(x.proc);
        } catch {
            // never started, or stopped while it did
        }
    }

    /** Stops every project's browser (Forge exiting, or an update about to hand off). */
    async closeAll(): Promise<void> {
        await Promise.all([...this.running.keys()].map((id) => this.stop(id)));
    }

    /**
     * Kills every browser process at once, launching ones included, without waiting: the update's fallback when
     * closeAll() didn't finish in time.
     */
    killAll(): void {
        this.running.clear();
        // Without this a launch under way would start the killed browser again.
        for (const l of this.launching.values()) l.abort();
        for (const p of this.procs) killTree(p.pid);
    }
}
