import type { ReleaseNotes } from '@quixomatic/rpf-core/update/release-notes.ts';
import type { UpdateApi, UpdateOutcome, UpdateState, UpdaterState } from './core.ts';
import type { ForgeEvent } from './events.ts';
import { withDeadline } from './shutdown.ts';

/**
 * The in-app updater behind the sidebar's update button and Settings › About (design §29, after the reference app's
 * desktop updater): a first check shortly after start, then one every few hours; idle → checking → up to date or
 * available → updating, with each change pushed to every tab as an `update` event.
 *
 * Updating works like the reference app's `quitAndInstall({ isSilent: true, isForceRunAfter: true })`: Forge hands
 * the install to a detached helper and exits; the helper installs once Forge is gone (Windows keeps a running
 * process's native modules open, so an install from inside Forge fails with EBUSY) and starts Forge again on the
 * same port. The relaunched Forge reads the helper's result and shows it (`lastUpdate`).
 *
 * The checks go through rpf's own update API (rpforge/src/commands/update.ts), so they share the CLI's cache
 * (~/.rpforge/update-check.json) and opt-outs (RPF_NO_UPDATE_CHECK, NO_UPDATE_NOTIFIER, `defaults.updateCheck`).
 * A scheduled check reuses a cache answer younger than the poll interval; only Check for updates always asks.
 */

/** The first check waits this long after start, so it never competes with the app loading. */
export const STARTUP_DELAY_MS = 15_000;
/** Then one check every this long. A fixed interval, no backoff: a failed check just waits for the next one. */
export const POLL_INTERVAL_MS = 4 * 60 * 60 * 1000;

/**
 * The helper starts the new Forge before it records `done` (it waits for the port first), so a relaunched Forge may
 * find the result still `relaunching`: it looks again this often, this many times.
 */
export const RESULT_RECHECK_MS = 1000;
const RESULT_RECHECKS = 120;

/**
 * Each step before the hand-off (stopping preview servers, MCP children, the agent browser, …) gets this long; one
 * that misses it is forced (its `force`) and the update goes on: the helper waits for Forge's pid to exit anyway and
 * names any other rpf process if npm then fails. A preview's open connections once held a step forever.
 */
export const STEP_DEADLINE_MS = 6000;
/** A step's `force` gets this long; then the update goes on regardless. */
export const FORCE_DEADLINE_MS = 2000;
/**
 * No hand-off this long after Update was clicked: the update is called off (nothing was installed, Forge keeps
 * running), the offer comes back with the step it was stuck at, and a click retries.
 */
export const HANDOFF_DEADLINE_MS = 60_000;
/** The progress lines kept in the state (the page shows the last; a failed update shows them all). */
const PROGRESS_LINES = 40;

/** One thing Forge stops before the hand-off, so the install folder's files are free. */
export interface InstallStep {
    /** What it does, as the page shows it while it runs ("Stopping preview servers"). */
    label: string;
    /** Stops it; may return notes for the log. */
    run: () => Promise<string[] | void> | string[] | void;
    /** Ends it by force after it missed STEP_DEADLINE_MS (kills its processes). Best effort. */
    force?: () => Promise<void> | void;
}

/** One update attempt's progress: the step it is at, and whether the watchdog has called it off. */
interface Attempt {
    step: string;
    over: boolean;
}

/** Why a check ran: the start timer, the poll timer, or the user's click. */
export type CheckReason = 'startup' | 'poll' | 'manual';

/** What the updater needs besides rpf's API (all optional; tests inject a fake clock). */
export interface UpdaterOptions {
    timers?: UpdaterTimers;
    /** The server log (check failures go there, not to a toast). */
    log?: (line: string) => void;
    /**
     * Before handing off: what Forge stops that runs binaries from, or holds files in, the install folder (the agent
     * browser, preview servers, the projects' `rpf mcp` children, idle Claude sessions), as steps run in order, each
     * under STEP_DEADLINE_MS. rpf's own `prepare` runs after them. Forge's close() stops the rest.
     */
    installSteps?: () => InstallStep[];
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
 * Whether a helper result says the update worked, checked against the version this process runs: npm can exit 0
 * and still leave the old copy (a file it couldn't replace), and then the relaunched Forge is the old one.
 * @param r the helper's result
 * @param current the version this Forge runs
 * @returns the outcome, with `ok` and `error` corrected
 */
export function judgeOutcome(r: UpdateOutcome, current: string): UpdateOutcome {
    if (r.ok && current && r.target && current !== r.target) {
        const others = r.others.length ? ` Still running from this install: ${r.others.join(', ')}.` : '';
        return {
            ...r,
            ok: false,
            error: `The installer finished, but Forge still runs rpf ${current} instead of ${r.target}.${others}`,
        };
    }
    return r;
}

export class Updater {
    private st: UpdaterState;
    /** The one action in flight; checks and the update never overlap. */
    private busy: 'check' | 'install' | null = null;
    private handles = new Set<unknown>();
    private loadingNotes = false;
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
        this.st = this.fromCache(api ? api.state() : null, null);
        if (!this.applyLastResult()) this.watchResult(0);
    }

    /**
     * Looks for the helper's `done` again until it appears (or RESULT_RECHECKS run out), then pushes the outcome to
     * every tab.
     * @param tries how many looks so far
     */
    private watchResult(tries: number): void {
        if (tries >= RESULT_RECHECKS) return;
        this.after(RESULT_RECHECK_MS, () => {
            if (this.applyLastResult()) this.publish({ type: 'update', state: this.state() });
            else this.watchResult(tries + 1);
        });
    }

    /**
     * A state from rpf's cache, with no action in flight: disabled, available (a newer version is already known, so
     * the button offers it without waiting for the first check) or idle.
     * @param s rpf's cached state (null without an update API)
     * @param lastUpdate the last update's outcome to keep
     */
    private fromCache(s: UpdateState | null, lastUpdate: UpdateOutcome | null): UpdaterState {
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
            log: [],
            lastUpdate,
            releaseNotes: [],
        };
    }

    /**
     * After a relaunch: the helper's result becomes `lastUpdate`, and a failed update keeps its reason and output on
     * the offer (status `available`, errorContext `install`), so the button says the install failed and a click
     * retries. A result whose helper is still running is left for later.
     * @returns false while the helper is still finishing (look again), true otherwise
     */
    private applyLastResult(): boolean {
        let raw: UpdateOutcome | null = null;
        try {
            raw = this.api?.lastResult?.() ?? null;
        } catch {
            raw = null;
        }
        if (!raw) return true;
        if (raw.phase !== 'done') return false;
        const r = judgeOutcome(raw, this.st.current);
        this.st = { ...this.st, lastUpdate: r };
        // A check or an update already running owns the status; the outcome still shows.
        if (!r.ok && this.st.enabled && this.st.newer && !this.busy && this.st.status !== 'updating')
            this.st = {
                ...this.st,
                status: 'available',
                errorContext: 'install',
                message: r.npmLog ? `${r.error} npm's log: ${r.npmLog}` : r.error,
                log: r.tail,
            };
        return true;
    }

    /** Replaces the state and pushes it to every tab. */
    private set(patch: Partial<UpdaterState>): UpdaterState {
        this.st = { ...this.st, ...patch };
        this.publish({ type: 'update', state: this.state() });
        return this.st;
    }

    /**
     * Follows an opt-out turned on or off while Forge runs (the config file, read on every call). Never interrupts an
     * action in flight or an update being handed off.
     * @returns whether updates are on now
     */
    private syncEnabled(): boolean {
        if (!this.api || this.busy || this.st.status === 'updating') return this.st.enabled;
        const fresh = this.fromCache(this.api.state(), this.st.lastUpdate);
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
     * Checks for a newer rpf. Skipped (checked: false) while updates are off, while another action runs, and while
     * the update is handed off. An offer already showing stays on screen while it is re-checked (no spinner);
     * otherwise the state goes to `checking` first. A failure becomes the `error` state with the reason, logged; it is
     * not retried early.
     * @param reason why the check runs; scheduled ones may answer from rpf's cache, a click always asks the registry
     * @returns whether a check ran, and the state after it
     */
    async check(reason: CheckReason): Promise<{ checked: boolean; state: UpdaterState }> {
        if (!this.api || this.stopped || !this.syncEnabled()) return { checked: false, state: this.state() };
        if (this.busy || this.st.status === 'updating') return { checked: false, state: this.state() };
        this.busy = 'check';
        if (this.st.status !== 'available') this.set({ status: 'checking', message: '', errorContext: null });
        try {
            const s = await this.api.check(reason === 'manual' ? {} : { maxAgeMs: POLL_INTERVAL_MS });
            this.busy = null;
            // A failed update's reason stays on the offer through scheduled re-checks; a click starts over.
            const keep = reason !== 'manual' && s.newer && this.st.errorContext === 'install';
            this.set({
                ...s,
                releaseNotes: s.newer && s.latest === this.st.latest ? this.st.releaseNotes : [],
                status: s.newer ? 'available' : 'up-to-date',
                ...(keep ? {} : { message: '', errorContext: null, log: [] }),
            });
            void this.loadNotes();
        } catch (e) {
            this.busy = null;
            const message = (e as Error)?.message || 'Update check failed.';
            this.log(`update check (${reason}) failed: ${message}`);
            this.set({ status: 'error', message, errorContext: 'check' });
        }
        return { checked: true, state: this.state() };
    }

    /**
     * Reads the offer's release notes and adds them to the state. Runs beside everything else: the offer is already
     * shown and can be taken before the notes arrive, and without them it stays as it is (the next check tries again).
     */
    private async loadNotes(): Promise<void> {
        const version = this.st.newer ? this.st.latest : null;
        if (!version || !this.api?.releaseNotes || this.st.releaseNotes.length || this.loadingNotes) return;
        this.loadingNotes = true;
        let notes: ReleaseNotes[] = [];
        try {
            notes = await this.api.releaseNotes(version);
        } catch (e) {
            this.log(`release notes for rpf ${version}: ${(e as Error)?.message || e}`);
        } finally {
            this.loadingNotes = false;
        }
        // The offer may have changed meanwhile.
        if (notes.length && !this.stopped && this.st.newer && this.st.latest === version)
            this.set({ releaseNotes: notes });
    }

    /**
     * Updates to the newest known version, out of process: stops what Forge started from the install folder (one step
     * at a time, each under a deadline, each shown in the state's `log` as it starts and ends), then rpf's
     * quitAndInstall writes the job, starts the helper and makes Forge exit. The state goes to `updating` and stays
     * there until this process is gone; the page waits for the relaunched Forge. When the hand-off can't start (no
     * helper, an update already running) or hasn't happened within HANDOFF_DEADLINE_MS, nothing exits and the offer
     * comes back with the reason.
     * @returns accepted: false when there is nothing to install, another action runs, or this process can't update
     *   itself (message says what to do instead); else the job, or null with the reason in message and state
     */
    async install(): Promise<{
        accepted: boolean;
        job: { id: string; target: string; log: string } | null;
        message: string;
        state: UpdaterState;
    }> {
        const no = (message = '') => ({ accepted: false, job: null, message, state: this.state() });
        if (!this.api || this.busy || this.stopped) return no();
        // The cache may know more than this state (a terminal `rpf update` checked since): a fresh read decides.
        const fresh = this.api.state();
        if (!fresh.newer || !fresh.latest || disabledMessage(fresh)) return no();
        if (!this.api.quitAndInstall)
            return no(`Forge can't update itself here. Update in a terminal: ${fresh.command}`);
        this.busy = 'install';
        this.set({ ...fresh, status: 'updating', message: '', errorContext: null, log: [], lastUpdate: null });
        const attempt: Attempt = { step: 'Starting the update', over: false };
        let watchdog: unknown;
        const stuck = new Promise<'stuck'>((r) => {
            watchdog = this.timers.setTimeout(() => r('stuck'), HANDOFF_DEADLINE_MS);
        });
        const handOff = this.handOff(attempt);
        // Once the watchdog has answered, a late failure of the abandoned attempt has nobody to tell.
        handOff.catch(() => {});
        try {
            const job = await Promise.race([handOff, stuck]);
            if (job === 'stuck') {
                attempt.over = true;
                this.busy = null;
                const secs = Math.round(HANDOFF_DEADLINE_MS / 1000);
                const message = `The update got stuck at "${attempt.step}" (no hand-off after ${secs} s), so it was called off. Nothing was installed and Forge keeps running.`;
                this.log(`update: ${message}`);
                this.set({ status: 'available', errorContext: 'install', message });
                return { accepted: true, job: null, message, state: this.state() };
            }
            this.log(`update: handed off to the helper (job ${job.id}, rpf ${job.target}); Forge exits now`);
            return { accepted: true, job, message: '', state: this.state() };
        } catch (e) {
            attempt.over = true;
            this.busy = null;
            const message = (e as Error)?.message || 'The update could not start.';
            this.log(`update failed to start: ${message}`);
            this.set({ status: 'available', errorContext: 'install', message });
            return { accepted: true, job: null, message, state: this.state() };
        } finally {
            this.timers.clearTimeout(watchdog);
        }
    }

    /**
     * The update's steps up to the hand-off: Forge's install steps, rpf's prepare, then quitAndInstall. Stops before
     * the hand-off when the watchdog has called the attempt off.
     * @param attempt this attempt's progress (its step names where it got stuck)
     * @returns the job quitAndInstall started
     */
    private async handOff(attempt: Attempt): Promise<{ id: string; target: string; log: string }> {
        const api = this.api!;
        const steps: InstallStep[] = [...(this.opts.installSteps?.() ?? [])];
        if (api.prepare) steps.push({ label: 'Stopping the compiler', run: () => api.prepare!() });
        for (const step of steps) {
            if (attempt.over) throw new Error('The update was called off.');
            await this.runStep(step, attempt);
        }
        if (attempt.over) throw new Error('The update was called off.');
        attempt.step = 'Handing off to the installer';
        this.progress(attempt, 'Handing off to the installer…');
        const job = await api.quitAndInstall!();
        if (attempt.over) this.log(`update: the hand-off went through after all (job ${job.id}); Forge exits now`);
        return job;
    }

    /**
     * Runs one install step under STEP_DEADLINE_MS. A step that fails or misses its deadline doesn't stop the update:
     * a late one is forced (under FORCE_DEADLINE_MS) and the next step runs. Each start, end, note and timeout becomes
     * a progress line.
     * @param step the step
     * @param attempt this attempt's progress
     */
    private async runStep(step: InstallStep, attempt: Attempt): Promise<void> {
        attempt.step = step.label;
        this.progress(attempt, `${step.label}…`);
        const t0 = Date.now();
        const r = await withDeadline(
            Promise.resolve().then(() => step.run()),
            STEP_DEADLINE_MS,
            this.timers
        );
        if (r.done) {
            if (r.error) {
                const why = (r.error as Error)?.message || String(r.error);
                this.progress(attempt, `${step.label}: failed (${why}); going on.`);
                return;
            }
            for (const n of r.value || []) this.progress(attempt, n);
            this.progress(attempt, `${step.label}: done (${((Date.now() - t0) / 1000).toFixed(1)} s).`);
            return;
        }
        const secs = Math.round(STEP_DEADLINE_MS / 1000);
        this.progress(attempt, `${step.label}: no answer after ${secs} s; forcing it and going on.`);
        if (!step.force) return;
        const f = await withDeadline(
            Promise.resolve().then(() => step.force!()),
            FORCE_DEADLINE_MS,
            this.timers
        );
        if (!f.done) this.progress(attempt, `${step.label}: forcing it didn't finish either; going on.`);
    }

    /**
     * One progress line: to the server log and the state's `log` (every tab sees it). Lines of an attempt the
     * watchdog called off are logged only, so they never mix into a retry's.
     * @param attempt the attempt the line belongs to
     * @param line the line
     */
    private progress(attempt: Attempt, line: string): void {
        this.log(`update: ${line}`);
        if (attempt.over) return;
        this.set({ log: [...this.st.log, line].slice(-PROGRESS_LINES) });
    }

    /**
     * Forgets the last update's outcome once the page has shown it (for every tab; the result file goes too). A failed
     * update's reason stays on the offer until the next manual check or update.
     * @returns the state
     */
    dismissUpdate(): UpdaterState {
        const last = this.st.lastUpdate;
        if (!last) return this.state();
        try {
            this.api?.clearResult?.(last.id);
        } catch {
            // Only a stale file: it ages out (RESULT_MAX_AGE_MS).
        }
        this.set({ lastUpdate: null });
        return this.state();
    }
}
