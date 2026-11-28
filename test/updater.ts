/**
 * The in-app updater without the network or a real install (design §29): the schedule on a fake clock (first check
 * after 15 s, then every 4 h, cache answers allowed for scheduled checks only), the opt-outs (off at start, turned
 * on and off while running), the state transitions (checking, up to date, available, installing, installed,
 * restarting), error handling (a failed check, a failed install, a failed restart, no backoff), and the sidebar
 * button's presentation table.
 *
 *   bun run test/updater.ts
 */
import {
    POLL_INTERVAL_MS,
    RESTART_DELAY_MS,
    STARTUP_DELAY_MS,
    Updater,
    type UpdaterTimers,
} from '../src/server/updater.ts';
import type { UpdateApi, UpdateState, UpdaterState } from '../src/server/core.ts';
import type { ForgeEvent } from '../src/server/events.ts';
import { continueCheckSpin, updatePresentation } from '../src/client/lib/update-presentation.ts';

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

/** A fake of rpf's update API (rpforge's makeUpdate), recording calls; the installer is never really run. */
function fakeApi(o: { latest?: string; newer?: boolean; installer?: string } = {}) {
    const st: UpdateState = {
        current: '0.3.2',
        latest: o.latest ?? null,
        checkedAt: '',
        newer: !!o.newer,
        installer: o.installer ?? 'npm',
        command: o.installer === 'unknown' ? '' : 'npm install -g @quixomatic/rpf@latest',
        disabled: '',
    };
    const calls = { check: [] as { maxAgeMs?: number }[], run: 0, prepare: 0, cleanup: 0, relaunch: 0 };
    const api: UpdateApi & {
        st: UpdateState;
        calls: typeof calls;
        next: { latest: string | null; fail?: string; code?: number; gate?: Promise<void> };
    } = {
        st,
        calls,
        next: { latest: '0.3.2' },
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
        run: async (onLine) => {
            calls.run++;
            onLine('$ npm install -g @quixomatic/rpf@latest');
            onLine(api.next.code ? 'npm error code EACCES' : 'changed 1 package in 3s');
            return { code: api.next.code ?? 0 };
        },
        prepare: async () => {
            calls.prepare++;
            return ['Still running from this install: rpf dev (pid 42).'];
        },
        cleanup: () => {
            calls.cleanup++;
            return { removed: ['.rpf-AbCd1234'], kept: [] };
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

/* ---------------- Available, install, restart ---------------- */
{
    const api = fakeApi({ latest: '0.3.3', newer: true });
    let stopped = 0;
    const { u, clock, events, statuses } = make(api, {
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
    ok('install: accepted, exit 0', r.accepted && r.code === 0);
    ok(
        'install: installing, then installed',
        statuses().slice(-2).join() === 'installing,installed',
        statuses().join()
    );
    ok('install: Forge stopped what holds the install first', stopped === 1 && api.calls.prepare === 1);
    ok(
        'install: notes, output and the cleanup in the log',
        r.state.log[0] === 'Stopped the preview servers for the update.' &&
            /rpf dev \(pid 42\)/.test(r.state.log[1] || '') &&
            r.state.log.includes('changed 1 package in 3s') &&
            /Removed 1 leftover/.test(r.state.log.at(-1) || ''),
        r.state.log.join(' | ')
    );
    ok('install: leftovers swept after success', api.calls.cleanup === 1);
    ok(
        'install: lines streamed, then done',
        events.some((e) => e.type === 'update' && e.line === 'changed 1 package in 3s') &&
            events.some((e) => e.type === 'update' && e.done?.code === 0)
    );
    ok(
        'installed: the version, and no relaunch → canRestart false',
        r.state.installedVersion === '0.3.3' && !r.state.canRestart
    );
    const again = await u.install();
    ok('install twice: refused', !again.accepted && api.calls.run === 1);
    const checked = await u.check('manual');
    ok('installed: no more checks', !checked.checked);

    const rs = await u.restart();
    ok(
        'restart without relaunch: not restarted, says how (Ctrl+C, rpf forge)',
        !rs.restarted && /Ctrl\+C/.test(rs.message) && /0\.3\.3/.test(rs.message) && u.state().status === 'installed'
    );

    // Now with a relaunch.
    let relaunched = 0;
    api.relaunch = async () => void relaunched++;
    const rs2 = await u.restart();
    ok('restart: started, state restarting', rs2.restarted && u.state().status === 'restarting');
    ok('restart: waits for the answer to go out first', relaunched === 0);
    await clock.advance(RESTART_DELAY_MS);
    ok('restart: relaunch called after the delay', relaunched === 1);
}
{
    const api = fakeApi({ latest: '0.3.3', newer: true });
    api.relaunch = async () => {
        throw new Error("Couldn't find rpf's entry script (x).");
    };
    const { u, clock, logs } = make(api);
    await u.install();
    ok('relaunch present: canRestart', u.state().canRestart);
    await u.restart();
    await clock.advance(RESTART_DELAY_MS);
    const s = u.state();
    ok(
        'restart failure: back to installed, the reason and the manual steps',
        s.status === 'installed' &&
            s.errorContext === 'restart' &&
            /entry script/.test(s.message) &&
            /Ctrl\+C/.test(s.message)
    );
    ok(
        'restart failure: logged',
        logs.some((l) => /restart failed/.test(l))
    );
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
    const api = fakeApi({ latest: '0.3.3', newer: true });
    api.next = { latest: '0.3.3', code: 243 };
    const { u } = make(api);
    const r = await u.install();
    ok('install failure: exit code returned', r.accepted && r.code === 243);
    ok(
        'install failure: back to available with the reason (a click retries)',
        r.state.status === 'available' &&
            r.state.errorContext === 'install' &&
            r.state.message === 'The update failed (exit 243): npm error code EACCES'
    );
    ok('install failure: no cleanup', api.calls.cleanup === 0);
    api.next = { latest: '0.3.3', code: 0 };
    ok('install failure: retry works', (await u.install()).code === 0 && u.state().status === 'installed');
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
        installedVersion: null,
        canRestart: true,
        log: [],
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
    const retry = updatePresentation(base({ status: 'available', errorContext: 'install' }), false);
    ok('button after a failed install: "Click to retry."', retry.title === 'Install failed for 0.3.3. Click to retry.');
    const inst = updatePresentation(base({ status: 'installing' }), false);
    ok('button installing: ring, disabled but not dimmed', inst.icon === 'installing' && inst.disabled && !inst.dimmed);
    const done = updatePresentation(base({ status: 'installed', installedVersion: '0.3.3' }), false);
    ok(
        'button installed: restart icon, restarts',
        done.icon === 'installed' &&
            done.action === 'restart' &&
            done.title === 'Update 0.3.3 installed. Click to restart Forge.'
    );
    const rfail = updatePresentation(
        base({ status: 'installed', installedVersion: '0.3.3', errorContext: 'restart' }),
        false
    );
    ok('button after a failed restart: "Click to retry."', rfail.title === 'Restart failed for 0.3.3. Click to retry.');
    const restarting = updatePresentation(base({ status: 'restarting', installedVersion: '0.3.3' }), false);
    ok('button restarting: disabled', restarting.disabled && restarting.title === 'Restarting Forge…');
    const err = updatePresentation(base({ status: 'error', errorContext: 'check', message: 'offline' }), false);
    ok('button after a failed check: idle again (the reason is in Settings)', err.icon === 'idle' && !err.disabled);
    ok(
        'spin: continues only while checking, never with reduced motion',
        continueCheckSpin(true, false) && !continueCheckSpin(false, false) && !continueCheckSpin(true, true)
    );
}

console.log(failed ? `${failed} failed` : 'all ok');
process.exit(failed ? 1 : 0);
