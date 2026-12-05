import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ForgeContext } from './context.ts';
import type { DevServerHandle } from './core.ts';
import type { DevPhase } from '@quixomatic/rpf-core/dev/phase.ts';

/**
 * Each open project's dev server (design §8): the project's `rpf dev`, run in Forge's process through forge-core, so
 * the Preview tab shows the portal live. One per project, started when the project opens, stopped after 15 minutes
 * with no open tab (the browser sends a heartbeat while the project is on screen), and attached instead of started
 * when an `rpf dev` of the user's is already serving the folder (its `.forge/dev/session.json`, pid alive).
 */

export type DevState = 'idle' | 'starting' | 'running' | 'attached' | 'failed' | 'stopped';

export interface DevStatus {
    state: DevState;
    url?: string;
    /** The dev server's enter link (sets its run cookie); the Preview iframe loads it with `&to=<route>`. */
    enterUrl?: string;
    error?: string;
    /** A machine code for the UI's fix: no_profile, no_portal, failed. */
    code?: string;
    /** The last log lines (startup progress, rebuilds). */
    log: string[];
    startedAt?: string;
    /** While starting: what the boot is doing (the Preview's loader shows it). */
    phase?: DevPhase;
}

interface Entry extends DevStatus {
    handle?: DevServerHandle;
    lastSeen: number;
    starting?: Promise<void>;
    /** A pending phase notice (phases arrive per compiled component; the browser hears at most one per PHASE_MS). */
    phaseTimer?: NodeJS.Timeout;
}

/** The shortest gap between two phase notices to the browser. */
const PHASE_MS = 200;

/** Idle time before a project's dev server stops (no heartbeat from an open tab). */
export const IDLE_MS = 15 * 60_000;
const LOG_LINES = 200;

/** True when a process with this pid is alive (signal 0 probes without killing). */
function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        // EPERM: it exists but belongs to someone else, which still means "running".
        return (e as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/**
 * An `rpf dev` already serving this folder, from its session file (written by the dev server, removed on a clean
 * exit; a stale file is detected by its pid).
 * @param dir the workspace folder
 */
/**
 * True for a component-only workspace: its manifest says `kind: "component"`. Forge
 * goes by the manifest only (a folder that merely has components/ isn't one), so a half-made portal folder still
 * reports "no portal.mjs".
 * @param dir the project folder
 */
export function isComponentWorkspace(dir: string): boolean {
    try {
        const m = JSON.parse(readFileSync(join(dir, 'forge.workspace.json'), 'utf8'));
        return !!m && m.kind === 'component';
    } catch {
        return false;
    }
}

export function externalSession(dir: string): { url: string; enterUrl: string; pid: number } | null {
    const f = join(dir, '.forge', 'dev', 'session.json');
    if (!existsSync(f)) return null;
    try {
        const s = JSON.parse(readFileSync(f, 'utf8'));
        if (s && s.url && s.enterUrl && typeof s.pid === 'number' && s.pid !== process.pid && alive(s.pid))
            return { url: s.url, enterUrl: s.enterUrl, pid: s.pid };
    } catch {
        // unreadable: treat as absent
    }
    return null;
}

export class DevManager {
    private entries = new Map<string, Entry>();
    private timer: NodeJS.Timeout;

    constructor(private readonly ctx: ForgeContext) {
        this.timer = setInterval(() => this.sweep(), 60_000);
        this.timer.unref();
    }

    /** The current status (without starting anything). */
    status(projectId: string): DevStatus {
        const e = this.entries.get(projectId);
        if (!e) return { state: 'idle', log: [] };
        const { handle: _h, lastSeen: _l, starting: _s, phaseTimer: _t, ...pub } = e;
        return pub;
    }

    /** Marks the project as on screen (heartbeat), keeping its server from the idle stop. */
    touch(projectId: string): void {
        const e = this.entries.get(projectId);
        if (e) e.lastSeen = Date.now();
    }

    /**
     * Starts (or attaches to) the project's dev server unless one is running or starting.
     * @returns the status right after the call (usually `starting`)
     */
    ensure(projectId: string): DevStatus {
        const cur = this.entries.get(projectId);
        if (cur && (cur.state === 'running' || cur.state === 'attached' || cur.state === 'starting')) {
            cur.lastSeen = Date.now();
            return this.status(projectId);
        }
        const project = this.ctx.store.project(projectId);
        if (!project) throw new Error('Unknown project');
        // A project on screen also gets its file watcher (diffs, tree and file tabs refresh on changes).
        this.ctx.watch.ensure(projectId);
        const e: Entry = {
            state: 'starting',
            log: [],
            lastSeen: Date.now(),
            startedAt: new Date().toISOString(),
            phase: { step: 'start' },
        };
        this.entries.set(projectId, e);
        const emit = () =>
            this.ctx.bus.emit({ type: 'dev', projectId, state: e.state as any, url: e.url, error: e.error });
        const log = (line: string) => {
            e.log.push(line);
            if (e.log.length > LOG_LINES) e.log.shift();
        };

        // A component workspace has no portal.mjs: its dev server opens the component stage instead.
        if (!existsSync(join(project.path, 'portal.mjs')) && !isComponentWorkspace(project.path)) {
            Object.assign(e, {
                state: 'failed',
                code: 'no_portal',
                error: 'This folder has no portal.mjs (and no components), so there is nothing to preview',
            });
            emit();
            return this.status(projectId);
        }
        const ext = externalSession(project.path);
        if (ext) {
            Object.assign(e, { state: 'attached', url: ext.url, enterUrl: ext.enterUrl });
            log(`attached to the rpf dev already running for this folder (pid ${ext.pid})`);
            emit();
            return this.status(projectId);
        }
        if (!this.ctx.core.startDevServer) {
            Object.assign(e, {
                state: 'failed',
                code: 'unavailable',
                error: 'Dev servers are not available in this run',
            });
            emit();
            return this.status(projectId);
        }
        emit();
        /** Keeps the phase and tells the browser, throttled (the status query reads the latest). */
        const onPhase = (p: DevPhase) => {
            e.phase = p;
            if (e.phaseTimer || e.state !== 'starting') return;
            e.phaseTimer = setTimeout(() => {
                e.phaseTimer = undefined;
                if (e.state === 'starting' && this.entries.get(projectId) === e)
                    this.ctx.bus.emit({ type: 'dev', projectId, state: 'starting', phase: true });
            }, PHASE_MS);
        };
        const forgeOrigin = this.ctx.origin();
        e.starting = this.ctx.core
            .startDevServer(project.path, log, {
                frameAncestors: [forgeOrigin],
                onBrowserWrite: (w) => this.ctx.writes.decide(projectId, w),
                onPhase,
            })
            .then((h) => {
                if (this.entries.get(projectId) !== e) {
                    // Stopped while starting.
                    void h.close();
                    return;
                }
                Object.assign(e, { handle: h, state: 'running', url: h.url, enterUrl: h.enterUrl, phase: undefined });
                emit();
            })
            .catch((err: any) => {
                const msg = String(err?.message || err);
                Object.assign(e, {
                    state: 'failed',
                    code: err?.code === 'no_profile' || /no profile/i.test(msg) ? 'no_profile' : 'failed',
                    error: msg,
                });
                log(`failed: ${msg}`);
                emit();
            })
            .finally(() => {
                e.starting = undefined;
            });
        return this.status(projectId);
    }

    /** Stops the project's dev server (an attached one is left running: it isn't Forge's). */
    async stop(projectId: string): Promise<void> {
        const e = this.entries.get(projectId);
        if (!e) return;
        this.entries.delete(projectId);
        if (e.starting) await e.starting.catch(() => {});
        if (e.handle) await e.handle.close().catch(() => {});
        this.ctx.bus.emit({ type: 'dev', projectId, state: 'stopped' });
    }

    /** Stops, then starts again (after a profile change, or the user's Restart). */
    async restart(projectId: string): Promise<DevStatus> {
        await this.stop(projectId);
        return this.ensure(projectId);
    }

    /** Stops servers whose project hasn't been on screen for IDLE_MS. */
    private sweep(): void {
        const now = Date.now();
        for (const [id, e] of this.entries)
            if (now - e.lastSeen > IDLE_MS && (e.state === 'running' || e.state === 'attached')) void this.stop(id);
    }

    /**
     * Stops every server Forge runs, keeping the manager usable (an update: npm can't replace the compiler's
     * esbuild.exe while a server runs it). A preview starts again the next time it is opened.
     * @returns how many of them were running in this process (an attached `rpf dev` elsewhere doesn't count)
     */
    async stopAll(): Promise<number> {
        const own = [...this.entries.values()].filter((e) => e.state === 'running' || e.state === 'starting').length;
        await Promise.all([...this.entries.keys()].map((id) => this.stop(id)));
        return own;
    }

    /**
     * Forgets every server at once without waiting for them to close (each close keeps running in the background):
     * the update's fallback when stopAll() didn't finish in time. A preview starts again the next time it is opened.
     */
    abandonAll(): void {
        for (const [id, e] of [...this.entries]) {
            this.entries.delete(id);
            if (e.handle) void e.handle.close().catch(() => {});
            this.ctx.bus.emit({ type: 'dev', projectId: id, state: 'stopped' });
        }
    }

    /** Stops everything (Forge exiting). */
    async closeAll(): Promise<void> {
        clearInterval(this.timer);
        await Promise.all([...this.entries.keys()].map((id) => this.stop(id)));
    }
}
