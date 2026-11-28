import type { UpdateApi, UpdateState, UpdaterState } from './core.ts';
import type { ForgeEvent } from './events.ts';

/**
 * The in-app updater behind the sidebar's update button and Settings › About (design §29, after the reference app's
 * desktop updater): a first check shortly after start, then one every few hours; idle → checking → up to date or
 * available → installing → installed → restarting, with each change pushed to every tab as an `update` event.
 *
 * The checks go through rpf's own update API (rpforge/src/commands/update.ts), so they share the CLI's cache
 * (~/.rpforge/update-check.json) and opt-outs (RPF_NO_UPDATE_CHECK, NO_UPDATE_NOTIFIER, `defaults.updateCheck`).
 * A scheduled check reuses a cache answer younger than the poll interval; only Check for updates always asks.
 */

/** The first check waits this long after start, so it never competes with the app loading. */
export const STARTUP_DELAY_MS = 15_000;
/** Then one check every this long. A fixed interval, no backoff: a failed check just waits for the next one. */
export const POLL_INTERVAL_MS = 4 * 60 * 60 * 1000;
/** The restart waits this long, so the request that asked for it gets its answer first. */
export const RESTART_DELAY_MS = 300;
/** How many installer output lines the state keeps (Settings shows them after a tab reopens). */
const LOG_LINES = 200;

/** Why a check ran: the start timer, the poll timer, or the user's click. */
export type CheckReason = 'startup' | 'poll' | 'manual';

/** What the updater needs besides rpf's API (all optional; tests inject a fake clock). */
export interface UpdaterOptions {
    timers?: UpdaterTimers;
    /** The server log (check failures go there, not to a toast). */
    log?: (line: string) => void;
    /**
     * Before installing: stops what Forge started that runs binaries from the install folder (preview servers, the
     * projects' `rpf mcp` children, idle Claude sessions), so npm can replace them. Returns notes for the install log.
     */
    beforeInstall?: () => Promise<string[]>;
}

/** The timer functions the schedule uses (injected in tests). */
export interface UpdaterTimers {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}

const realTimers: UpdaterTimers = {
    setTimeout: (fn, ms) => {
        const h = setTimeout(fn, ms);
        // Never keep the process alive (tests, and a Forge that is closing) just for the next check.
        (h as { unref?: () => void }).unref?.();
        return h;
    },
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * Why checks are off, from rpf's state: its opt-outs, or an install Forge can't update (a source checkout).
 * @param s rpf's cached update state
 * @returns the reason as a sentence, '' when updates are on
 */
export function disabledMessage(s: UpdateState): string {
    if (s.disabled) return `Update checks are off: ${s.disabled}.`;
    // Like the reference app's unpackaged builds: no checks when there is nothing Forge could install.
    if (!s.command) return "Couldn't tell how rpf was installed, so Forge can't update it. Update it in a terminal.";
    return '';
}

/**
 * How to restart by hand, when Forge can't restart itself (or the restart failed).
 * @param version the installed version
 */
export function restartHint(version: string | null): string {
    return `Restart Forge to run rpf${version ? ` ${version}` : ''}: press Ctrl+C in the terminal running rpf forge, then run rpf forge again.`;
}

export class Updater {
    private st: UpdaterState;
    /** The one action in flight; checks, installs and restarts never overlap. */
    private busy: 'check' | 'install' | 'restart' | null = null;
    private handles = new Set<unknown>();
    private stopped = false;
    private timers: UpdaterTimers;
    private log: (line: string) => void;

    /**
     * @param api rpf's update API (absent when Forge runs without the CLI: then nothing is ever checked)
     * @param publish sends an event to every tab (the event bus)
     * @param opts timers, log and the before-install hook
     */
    constructor(
        private api: UpdateApi | undefined,
        private publish: (e: ForgeEvent) => void,
        private opts: UpdaterOptions = {}
    ) {
        this.timers = opts.timers ?? realTimers;
        this.log = opts.log ?? (() => {});
        this.st = this.fromCache(api ? api.state() : null);
    }

    /**
     * A state from rpf's cache, with no action in flight: disabled, available (a newer version is already known, so
     * the button offers it without waiting for the first check) or idle.
     * @param s rpf's cached state (null without an update API)
     */
    private fromCache(s: UpdateState | null): UpdaterState {
        const base: UpdateState = s ?? {
            current: '',
            latest: null,
            checkedAt: '',
            newer: false,
            installer: 'unknown',
            command: '',
            disabled: 'rpf is not available',
        };
        const off = disabledMessage(base);
        return {
            ...base,
            status: off ? 'disabled' : base.newer ? 'available' : 'idle',
            enabled: !off,
            message: off,
            errorContext: null,
            installedVersion: null,
            canRestart: !!this.api?.relaunch,
            log: [],
        };
    }

    /** Replaces the state and pushes it to every tab. */
    private set(patch: Partial<UpdaterState>): UpdaterState {
        this.st = { ...this.st, ...patch };
        this.publish({ type: 'update', state: { ...this.st, log: [...this.st.log] } });
        return this.st;
    }

    /**
     * Follows an opt-out turned on or off while Forge runs (the config file, read on every call). Never interrupts an
     * action in flight or an install already on disk.
     * @returns whether updates are on now
     */
    private syncEnabled(): boolean {
        if (!this.api || this.busy || this.st.status === 'installed' || this.st.status === 'restarting')
            return this.st.enabled;
        const fresh = this.fromCache(this.api.state());
        if (fresh.enabled !== this.st.enabled) this.set(fresh);
        return fresh.enabled;
    }

    /** The current state (a copy; the log is copied too). */
    state(): UpdaterState {
        this.syncEnabled();
        return { ...this.st, log: [...this.st.log] };
    }

    /**
     * Starts the schedule: one check after STARTUP_DELAY_MS, and independently one every POLL_INTERVAL_MS. Both keep
     * running while updates are off, so turning the opt-out off later resumes checking; a check itself does nothing
     * while they're off.
     */
    start(): void {
        if (!this.api || this.stopped) return;
        this.after(STARTUP_DELAY_MS, () => void this.check('startup'));
        const poll = () =>
            this.after(POLL_INTERVAL_MS, () => {
                void this.check('poll').finally(() => {
                    if (!this.stopped) poll();
                });
            });
        poll();
    }

    /** Stops the schedule (Forge is closing). */
    stop(): void {
        this.stopped = true;
        for (const h of this.handles) this.timers.clearTimeout(h);
        this.handles.clear();
    }

    /** Runs `fn` once after `ms`, tracked so stop() can cancel it. */
    private after(ms: number, fn: () => void): void {
        const h = this.timers.setTimeout(() => {
            this.handles.delete(h);
            if (!this.stopped) fn();
        }, ms);
        this.handles.add(h);
    }

    /**
     * Checks for a newer rpf. Skipped (checked: false) while updates are off, while another action runs, and once an
     * update is installed. An offer already showing stays on screen while it is re-checked (no spinner); otherwise
     * the state goes to `checking` first. A failure becomes the `error` state with the reason, logged; it is not
     * retried early.
     * @param reason why the check runs; scheduled ones may answer from rpf's cache, a click always asks the registry
     * @returns whether a check ran, and the state after it
     */
    async check(reason: CheckReason): Promise<{ checked: boolean; state: UpdaterState }> {
        if (!this.api || this.stopped || !this.syncEnabled()) return { checked: false, state: this.state() };
        if (this.busy || ['installing', 'installed', 'restarting'].includes(this.st.status))
            return { checked: false, state: this.state() };
        this.busy = 'check';
        if (this.st.status !== 'available') this.set({ status: 'checking', message: '', errorContext: null });
        try {
            const s = await this.api.check(reason === 'manual' ? {} : { maxAgeMs: POLL_INTERVAL_MS });
            this.busy = null;
            this.set({ ...s, status: s.newer ? 'available' : 'up-to-date', message: '', errorContext: null });
        } catch (e) {
            this.busy = null;
            const message = (e as Error)?.message || 'Update check failed.';
            this.log(`update check (${reason}) failed: ${message}`);
            this.set({ status: 'error', message, errorContext: 'check' });
        }
        return { checked: true, state: this.state() };
    }

    /** Adds a line to the install log and sends it to every tab. */
    private line(line: string): void {
        this.st.log.push(line);
        if (this.st.log.length > LOG_LINES) this.st.log.splice(0, this.st.log.length - LOG_LINES);
        this.publish({ type: 'update', line });
    }

    /**
     * Installs the offered version with rpf's installer (the same command as `rpf update`), streaming its output as
     * `update` events. First it stops what holds binaries in the install folder (the reference app installs only
     * after quitting; on Windows a running esbuild.exe or `rpf mcp` makes npm leave its old copy behind), and after a
     * success it removes such leftovers. Success leaves the state `installed`, waiting for a restart; a failure goes
     * back to `available` with the reason, so a click retries.
     * @returns accepted: false when there is nothing to install or another action runs; else the exit code
     */
    async install(): Promise<{ accepted: boolean; code: number; state: UpdaterState }> {
        if (!this.api || this.busy || this.st.status !== 'available' || !this.st.command)
            return { accepted: false, code: 1, state: this.state() };
        this.busy = 'install';
        this.set({ status: 'installing', message: '', errorContext: null, log: [] });
        let r: { code: number };
        try {
            // Releasing files is best effort: a failure here must not block the install itself.
            const notes = [
                ...((await this.opts.beforeInstall?.().catch(() => [])) ?? []),
                ...((await this.api.prepare?.().catch(() => [])) ?? []),
            ];
            for (const n of notes) this.line(n);
            r = await this.api.run((line) => this.line(line));
        } catch (e) {
            this.line((e as Error)?.message || String(e));
            r = { code: 1 };
        }
        if (r.code === 0) {
            try {
                const swept = this.api.cleanup?.();
                if (swept?.removed.length) this.line(`Removed ${swept.removed.length} leftover old copy folder(s).`);
                if (swept?.kept.length)
                    this.line(
                        `${swept.kept.length} old copy folder(s) are still in use; a later rpf update or rpf forge start removes them.`
                    );
            } catch {
                // Leftovers are only disk space.
            }
        }
        this.publish({ type: 'update', done: r });
        this.busy = null;
        if (r.code === 0) {
            this.set({
                status: 'installed',
                installedVersion: this.st.latest,
                canRestart: !!this.api.relaunch,
                message: '',
            });
        } else {
            const last = [...this.st.log].reverse().find((l) => l.trim() && !l.startsWith('$ '));
            this.set({
                status: 'available',
                errorContext: 'install',
                message: `The update failed (exit ${r.code})${last ? `: ${last.trim()}` : '.'}`,
            });
        }
        return { accepted: true, code: r.code, state: this.state() };
    }

    /**
     * Restarts Forge into the installed version. When the process can't restart itself, nothing happens and the
     * answer says how to restart by hand. The restart runs after RESTART_DELAY_MS so this call's answer goes out
     * first; if it fails, the state returns to `installed` with the reason and the manual steps.
     * @returns restarted: true when the restart was started
     */
    async restart(): Promise<{ restarted: boolean; message: string; state: UpdaterState }> {
        if (!this.api || this.busy || this.st.status !== 'installed')
            return { restarted: false, message: '', state: this.state() };
        const hint = restartHint(this.st.installedVersion);
        const relaunch = this.api.relaunch?.bind(this.api);
        if (!relaunch) return { restarted: false, message: hint, state: this.state() };
        this.busy = 'restart';
        this.set({ status: 'restarting', message: '', errorContext: null });
        // Not tracked by stop(): the restart itself stops Forge, which calls stop().
        this.timers.setTimeout(() => {
            relaunch().catch((e) => {
                this.busy = null;
                const why = (e as Error)?.message || 'Forge could not restart.';
                this.log(`restart failed: ${why}`);
                this.set({ status: 'installed', errorContext: 'restart', message: `${why} ${hint}` });
            });
        }, RESTART_DELAY_MS);
        return { restarted: true, message: '', state: this.state() };
    }
}
