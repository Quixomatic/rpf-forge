/**
 * The in-app updater without the network or a real install (design §29): the schedule on a fake clock (first check
 * after 15 s, then every 4 h, cache answers allowed for scheduled checks only), the opt-outs (off at start, turned
 * on and off while running), the state transitions (checking, up to date, available, updating), the out-of-process
 * update (quit and install: the hand-off, a hand-off that can't start, the relaunched Forge's outcome, success,
 * failure and "npm said yes but the old version came back"), error handling (a failed check, no backoff), the
 * sidebar button's presentation table, the outcome toast and the page's reconnect rule.
 *
 *   bun run test/updater.ts
 */
import {
    POLL_INTERVAL_MS,
    RESULT_RECHECK_MS,
    STARTUP_DELAY_MS,
    Updater,
    judgeOutcome,
    type UpdaterTimers,
} from '../src/server/updater.ts';
import type { UpdateApi, UpdateOutcome, UpdateState, UpdaterState } from '../src/server/core.ts';
import type { ForgeEvent } from '../src/server/events.ts';
import {
    continueCheckSpin,
    outcomeToast,
    reconnectStep,
    updatePresentation,
} from '../src/client/lib/update-presentation.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};

/** A fake clock: timers fire only when the test advances time. */
function fakeClock() {
    let now = 0;
    let seq = 0;
    const pending = new Map<number, { at: number; fn: () => void }>();
    const timers: UpdaterTimers = {
        setTimeout: (fn, ms) => {
            const id = ++seq;
            pending.set(id, { at: now + ms, fn });
            return id;
        },
        clearTimeout: (h) => void pending.delete(h as number),
    };
    /** Advances time, firing due timers in order and letting their promises settle. */
    const advance = async (ms: number) => {
        const end = now + ms;
        for (;;) {
            const due = [...pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!due) break;
            pending.delete(due[0]);
            now = due[1].at;
            due[1].fn();
            await settle();
        }
        now = end;
        await settle();
    };
    return { timers, advance, pending, now: () => now };
}

/** Lets queued promise callbacks run. */
const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** A helper outcome as the relaunched Forge reads it. */
function outcome(patch: Partial<UpdateOutcome> = {}): UpdateOutcome {
    return {
        id: 'job1',
        phase: 'done',
        ok: true,
        from: '0.3.2',
        target: '0.3.3',
        error: '',
        npmLog: '',
        others: [],
        tail: [],
        logFile: '/home/.rpforge/update/update.log',
        finishedAt: new Date().toISOString(),
        ...patch,
    };
}

/** A fake of rpf's update API (rpforge's makeUpdate), recording calls; nothing is installed and nothing exits. */
function fakeApi(o: { latest?: string; newer?: boolean; installer?: string; current?: string } = {}) {
    const st: UpdateState = {
        current: o.current ?? '0.3.2',
        latest: o.latest ?? null,
        checkedAt: '',
        newer: !!o.newer,
        installer: o.installer ?? 'npm',
        command: o.installer === 'unknown' ? '' : 'npm install -g @quixomatic/rpf@latest',
        disabled: '',
    };
    const calls = { check: [] as { maxAgeMs?: number }[], prepare: 0, quit: 0, cleared: [] as string[] };
    const api: UpdateApi & {
        st: UpdateState;
        calls: typeof calls;
        next: { latest: string | null; fail?: string; gate?: Promise<void>; quitFail?: string };
        result: UpdateOutcome | null;
    } = {
        st,
        calls,
        next: { latest: '0.3.2' },
        result: null,
        state: () => ({ ...st }),
        check: async (opts = {}) => {
            calls.check.push(opts);
            if (api.next.gate) await api.next.gate;
            if (api.next.fail) throw new Error(api.next.fail);
            st.latest = api.next.latest;
            st.newer = !!api.next.latest && api.next.latest !== st.current;
            st.checkedAt = new Date().toISOString();
            return { ...st };
        },
        prepare: async () => {
            calls.prepare++;
            return ['Still running from this install: rpf dev (pid 42).'];
        },
        quitAndInstall: async () => {
            calls.quit++;
            if (api.next.quitFail) throw new Error(api.next.quitFail);
            return { id: 'job1', target: st.latest as string, log: '/home/.rpforge/update/update.log' };
        },
        lastResult: () => api.result,
        clearResult: (id) => {
            calls.cleared.push(id);
            api.result = null;
        },
    };
    return api;
}

/** An updater on a fake clock, collecting its events. */
function make(api: ReturnType<typeof fakeApi> | undefined, extra: { beforeInstall?: () => Promise<string[]> } = {}) {
    const clock = fakeClock();
    const events: ForgeEvent[] = [];
    const logs: string[] = [];
    const u = new Updater(api, (e) => events.push(e), {
        timers: clock.timers,
        log: (l) => logs.push(l),
        ...extra,
    });
    const statuses = () =>
        events.filter((e) => e.type === 'update' && e.state).map((e) => (e as { state: UpdaterState }).state.status);
    return { u, clock, events, logs, statuses };
}

/* ---------------- Schedule ---------------- */
{
    const api = fakeApi();
    const { u, clock, statuses } = make(api);
    ok('start: idle with nothing known', u.state().status === 'idle' && u.state().enabled);
    u.start();
    await clock.advance(STARTUP_DELAY_MS - 1);
    ok('schedule: no check before 15 s', api.calls.check.length === 0);
    await clock.advance(1);
    ok('schedule: first check at 15 s', api.calls.check.length === 1);
    ok(
        'schedule: a scheduled check may answer from the cache (max age = the poll interval)',
        api.calls.check[0]?.maxAgeMs === POLL_INTERVAL_MS
    );
    ok('states: checking, then up to date', statuses().join() === 'checking,up-to-date', statuses().join());
    await clock.advance(POLL_INTERVAL_MS - STARTUP_DELAY_MS - 1);
    ok('schedule: nothing more before 4 h', api.calls.check.length === 1);
    await clock.advance(STARTUP_DELAY_MS + 1);
    ok('schedule: the poll at 4 h', api.calls.check.length === 2);
    await clock.advance(POLL_INTERVAL_MS);
    ok('schedule: and every 4 h after', api.calls.check.length === 3);
    await u.check('manual');
    ok('manual check: always asks the registry (no max age)', api.calls.check[3]?.maxAgeMs === undefined);
    u.stop();
    await clock.advance(POLL_INTERVAL_MS * 3);
    ok('stop: no checks after Forge closes', api.calls.check.length === 4 && clock.pending.size === 0);
}

/* ---------------- Opt-outs ---------------- */
{
    const api = fakeApi();
    api.st.disabled = 'RPF_NO_UPDATE_CHECK is set';
    const { u, clock } = make(api);
    const s = u.state();
    ok(
        'opt-out: disabled with the reason',
        s.status === 'disabled' && !s.enabled && s.message === 'Update checks are off: RPF_NO_UPDATE_CHECK is set.'
    );
    u.start();
    await clock.advance(POLL_INTERVAL_MS * 2);
    ok('opt-out: the schedule never asks', api.calls.check.length === 0);
    const r = await u.check('manual');
    ok('opt-out: a click is refused (checked: false)', !r.checked && api.calls.check.length === 0);
    api.st.disabled = '';
    ok('opt-out turned off while running: idle again', u.state().status === 'idle');
    await clock.advance(POLL_INTERVAL_MS);
    ok('opt-out turned off: the next poll checks', api.calls.check.length === 1);
    api.st.disabled = 'updateCheck is off in the rpf config';
    ok('opt-out turned on while running: disabled', u.state().status === 'disabled');
    u.stop();
}
{
    const api = fakeApi({ installer: 'unknown' });
    const { u } = make(api);
    ok(
        'source checkout (unknown installer): disabled, says to update in a terminal',
        u.state().status === 'disabled' && /terminal/.test(u.state().message)
    );
    const none = make(undefined);
    ok('no update API: disabled, never checks', none.u.state().status === 'disabled' && !none.u.state().enabled);
}

/* ---------------- Available, then the out-of-process update ---------------- */
{
    const api = fakeApi({ latest: '0.3.3', newer: true });
    let stopped = 0;
    const { u, logs, statuses } = make(api, {
        beforeInstall: async () => {
            stopped++;
            return ['Stopped the preview servers for the update.'];
        },
    });
    ok('a newer version in the cache is offered at once', u.state().status === 'available');
    api.next = { latest: '0.3.3' };
    await u.check('poll');
    ok('re-check while offered: no spinner (no checking state)', !statuses().includes('checking'));
    ok('re-check while offered: still available', u.state().status === 'available');

    const r = await u.install();
    ok('update: accepted, the job comes back', r.accepted && r.job?.id === 'job1' && r.job.target === '0.3.3');
    ok('update: the state is updating (every tab hears it)', statuses().at(-1) === 'updating', statuses().join());
    ok('update: stops what holds the install, then hands off', stopped === 1 && api.calls.prepare === 1);
    ok('update: quitAndInstall called once', api.calls.quit === 1);
    ok(
        'update: notes go to the server log',
        logs.some((l) => /Stopped the preview servers/.test(l)) && logs.some((l) => /rpf dev \(pid 42\)/.test(l))
    );
    const again = await u.install();
    ok('update twice: refused while handing off', !again.accepted && api.calls.quit === 1);
    const checked = await u.check('manual');
    ok('updating: no checks', !checked.checked && u.state().status === 'updating');
    api.st.disabled = 'RPF_NO_UPDATE_CHECK is set';
    ok('updating: an opt-out flip does not interrupt it', u.state().status === 'updating');
}
{
    // The cache learned of a newer version after the last check (a terminal `rpf update` asked the registry).
    const api = fakeApi({ latest: null, newer: false });
    const { u } = make(api);
    ok('nothing offered yet', u.state().status === 'idle');
    api.st.latest = '0.3.3';
    api.st.newer = true;
    const r = await u.install();
    ok('update: a fresh cache read decides (rpf update from a terminal)', r.accepted && !!r.job);
}
{
    const api = fakeApi({ latest: '0.3.2', newer: false });
    const { u } = make(api);
    const r = await u.install();
    ok('update with nothing newer: refused, nothing handed off', !r.accepted && api.calls.quit === 0);
}
{
    const api = fakeApi({ latest: '0.3.3', newer: true });
    delete api.quitAndInstall;
    const { u } = make(api);
    const r = await u.install();
    ok(
        'no quitAndInstall (not started by rpf forge): refused, says to update in a terminal',
        !r.accepted && /terminal: npm install -g/.test(r.message) && u.state().status === 'available'
    );
}
{
    const api = fakeApi({ latest: '0.3.3', newer: true });
    api.next = { latest: '0.3.3', quitFail: 'An update to rpf 0.3.3 is already running (helper pid 7).' };
    const { u, logs } = make(api);
    const r = await u.install();
    ok('hand-off failure: accepted but no job', r.accepted && r.job === null);
    ok(
        'hand-off failure: back to available with the reason (Forge keeps running)',
        u.state().status === 'available' &&
            u.state().errorContext === 'install' &&
            /already running/.test(u.state().message)
    );
    ok(
        'hand-off failure: logged',
        logs.some((l) => /failed to start/.test(l))
    );
    api.next = { latest: '0.3.3' };
    ok('hand-off failure: a retry works', !!(await u.install()).job);
}

/* ---------------- After the relaunch: the helper's outcome ---------------- */
{
    // Success: this Forge runs the target version.
    const api = fakeApi({ current: '0.3.3', latest: '0.3.3', newer: false });
    api.result = outcome();
    const { u, events } = make(api);
    const s = u.state();
    ok('relaunched after success: lastUpdate ok, idle', s.lastUpdate?.ok === true && s.status === 'idle');
    const d = u.dismissUpdate();
    ok('dismiss: forgotten for every tab, the file cleared', d.lastUpdate === null && api.calls.cleared[0] === 'job1');
    ok(
        'dismiss: pushed as an update event',
        events.some((e) => e.type === 'update' && e.state && e.state.lastUpdate === null)
    );
    ok('dismiss again: nothing to do', u.dismissUpdate().lastUpdate === null && api.calls.cleared.length === 1);
}
{
    // Failure: the helper relaunched the old version and recorded why.
    const api = fakeApi({ current: '0.3.2', latest: '0.3.3', newer: true });
    api.result = outcome({
        ok: false,
        error: "The installer couldn't replace files that other rpf processes still have open: rpf mcp (pid 9).",
        npmLog: 'C:\\npm-cache\\_logs\\x-debug-0.log',
        tail: ['npm error code EBUSY'],
    });
    const { u, clock } = make(api);
    const s = u.state();
    ok(
        'relaunched after failure: available with the reason, npm log and output',
        s.status === 'available' &&
            s.errorContext === 'install' &&
            /rpf mcp \(pid 9\)/.test(s.message) &&
            /npm's log: C:/.test(s.message) &&
            s.log[0] === 'npm error code EBUSY',
        JSON.stringify(s)
    );
    u.dismissUpdate();
    ok('failure dismissed: the reason stays on the offer', u.state().errorContext === 'install');
    api.next = { latest: '0.3.3' };
    u.start();
    await clock.advance(STARTUP_DELAY_MS);
    ok(
        'failure: a scheduled re-check keeps the reason',
        u.state().status === 'available' && u.state().errorContext === 'install'
    );
    await u.check('manual');
    ok('failure: a manual check starts over', u.state().errorContext === null && u.state().log.length === 0);
    u.stop();
}
{
    // npm exited 0 but the old copy came back (a file it couldn't replace): judged against the running version.
    const api = fakeApi({ current: '0.3.2', latest: '0.3.3', newer: true });
    api.result = outcome({ ok: true, others: ['rpf dev (pid 5)'] });
    const { u } = make(api);
    const s = u.state();
    ok(
        'npm said yes but the old version runs: a failure, naming what still ran',
        s.lastUpdate?.ok === false &&
            /still runs rpf 0\.3\.2 instead of 0\.3\.3/.test(s.lastUpdate.error) &&
            /rpf dev \(pid 5\)/.test(s.lastUpdate.error) &&
            s.errorContext === 'install'
    );
    ok('judgeOutcome: a matching version stays ok', judgeOutcome(outcome(), '0.3.3').ok);
}
{
    // The helper starts the new Forge before it records done: the relaunched Forge looks again and then pushes it.
    const api = fakeApi({ current: '0.3.3', latest: '0.3.3', newer: false });
    api.result = outcome({ phase: 'relaunching', ok: true });
    const { u, clock, events } = make(api);
    ok('a result whose helper still runs is not shown yet', u.state().lastUpdate === null);
    await clock.advance(RESULT_RECHECK_MS * 2);
    ok('still relaunching: still nothing', u.state().lastUpdate === null);
    api.result = outcome({ phase: 'done', ok: true });
    await clock.advance(RESULT_RECHECK_MS);
    ok(
        'done appears: applied and pushed to every tab',
        u.state().lastUpdate?.ok === true && events.some((e) => e.type === 'update' && e.state?.lastUpdate?.ok === true)
    );
    const pendingAfter = clock.pending.size;
    await clock.advance(RESULT_RECHECK_MS * 5);
    ok('then it stops looking', pendingAfter === 0);
    u.stop();
    api.result = null;
    api.lastResult = () => {
        throw new Error('unreadable');
    };
    ok('an unreadable result is ignored', make(api).u.state().lastUpdate === null);
}

/* ---------------- Errors ---------------- */
{
    const api = fakeApi();
    api.next = { latest: null, fail: "Couldn't reach the npm registry to check for updates." };
    const { u, clock, logs } = make(api);
    u.start();
    await clock.advance(STARTUP_DELAY_MS);
    const s = u.state();
    ok(
        'check failure: error state with the reason',
        s.status === 'error' && s.errorContext === 'check' && /npm registry/.test(s.message)
    );
    ok(
        'check failure: logged, no toast from the server',
        logs.some((l) => /update check \(startup\) failed/.test(l))
    );
    await clock.advance(POLL_INTERVAL_MS - STARTUP_DELAY_MS - 1);
    ok('check failure: no early retry (no backoff schedule either)', api.calls.check.length === 1);
    api.next = { latest: '0.3.4' };
    await clock.advance(STARTUP_DELAY_MS + 1);
    ok('check failure: the next poll recovers', api.calls.check.length === 2 && u.state().status === 'available');
    u.stop();
}
{
    const api = fakeApi();
    let release!: () => void;
    api.next = { latest: '0.3.2', gate: new Promise<void>((r) => (release = r)) };
    const { u } = make(api);
    const first = u.check('manual');
    const second = await u.check('manual');
    ok('a check while one runs is refused', !second.checked && u.state().status === 'checking');
    release();
    ok('the first finishes', (await first).checked && u.state().status === 'up-to-date');
}

/* ---------------- The button ---------------- */
{
    const base = (patch: Partial<UpdaterState>): UpdaterState => ({
        current: '0.3.2',
        latest: '0.3.3',
        checkedAt: '',
        newer: true,
        installer: 'npm',
        command: 'npm install -g @quixomatic/rpf@latest',
        disabled: '',
        status: 'idle',
        enabled: true,
        message: '',
        errorContext: null,
        log: [],
        lastUpdate: null,
        ...patch,
    });
    const idle = updatePresentation(base({ status: 'up-to-date' }), false);
    ok(
        'button idle: refresh icon, checks, "Check for updates", not filled',
        idle.icon === 'idle' &&
            idle.action === 'check' &&
            idle.title === 'Check for updates' &&
            !idle.filled &&
            !idle.disabled
    );
    const checking = updatePresentation(base({ status: 'checking' }), true);
    ok(
        'button checking: spinner, disabled and dimmed',
        checking.icon === 'checking' &&
            checking.disabled &&
            checking.dimmed &&
            checking.title === 'Checking for updates…'
    );
    const latched = updatePresentation(base({ status: 'up-to-date' }), true);
    ok('button: the spin finishing its turn still reads as checking', latched.icon === 'checking' && latched.disabled);
    const off = updatePresentation(
        base({ status: 'disabled', enabled: false, message: 'Update checks are off: x.' }),
        false
    );
    ok(
        'button off: "Updates unavailable" with the reason, dimmed',
        off.title === 'Updates unavailable' && off.detail === 'Update checks are off: x.' && off.dimmed && off.disabled
    );
    const avail = updatePresentation(base({ status: 'available' }), false);
    ok(
        'button available: download icon, installs, filled',
        avail.icon === 'available' &&
            avail.action === 'install' &&
            avail.filled &&
            avail.title === 'Update 0.3.3 ready to install'
    );
    const retry = updatePresentation(
        base({ status: 'available', errorContext: 'install', message: 'rpf mcp (pid 9) held files.' }),
        false
    );
    ok(
        'button after a failed update: "Click to retry." with the reason',
        retry.title === 'Update to 0.3.3 failed. Click to retry.' && retry.detail === 'rpf mcp (pid 9) held files.'
    );
    const upd = updatePresentation(base({ status: 'updating' }), false);
    ok(
        'button updating: ring, "Updating to 0.3.3…", disabled but not dimmed',
        upd.icon === 'updating' && upd.title === 'Updating to 0.3.3…' && upd.disabled && !upd.dimmed && upd.filled
    );
    const err = updatePresentation(base({ status: 'error', errorContext: 'check', message: 'offline' }), false);
    ok('button after a failed check: idle again (the reason is in Settings)', err.icon === 'idle' && !err.disabled);
    ok(
        'spin: continues only while checking, never with reduced motion',
        continueCheckSpin(true, false) && !continueCheckSpin(false, false) && !continueCheckSpin(true, true)
    );
}

/* ---------------- The outcome toast and the reconnect rule ---------------- */
{
    const good = outcomeToast(outcome());
    ok('toast after success', good.ok && good.title === 'Updated to rpf 0.3.3' && /was 0\.3\.2/.test(good.description));
    const bad = outcomeToast(outcome({ ok: false, error: 'EBUSY.', npmLog: '/x.log' }));
    ok(
        'toast after failure: reason, npm log, the version Forge is on',
        !bad.ok &&
            bad.title === 'Update to rpf 0.3.3 failed' &&
            /EBUSY\. npm's log: \/x\.log Forge is on 0\.3\.2/.test(bad.description)
    );
    let r = reconnectStep({ before: '0.3.2', wentAway: false }, '0.3.2');
    ok('reconnect: Forge still up on the old version, not gone yet: wait', !r.reload && !r.wentAway);
    r = reconnectStep(r, null);
    ok('reconnect: no answer: it went away', !r.reload && r.wentAway);
    r = reconnectStep(r, null);
    ok('reconnect: still away: wait', !r.reload);
    r = reconnectStep(r, '0.3.2');
    ok('reconnect: back (even on the old version, after a failed install): reload', r.reload);
    ok(
        'reconnect: a new version answering before any miss also reloads',
        reconnectStep({ before: '0.3.2', wentAway: false }, '0.3.3').reload
    );
}

console.log(failed ? `${failed} failed` : 'all ok');
process.exit(failed ? 1 : 0);
