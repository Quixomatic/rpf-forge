import type { UpdateOutcome, UpdaterState } from '../../server/core.ts';

/**
 * What the sidebar's update button shows for an updater state (after the reference app's desktop update button):
 * the icon, what a click does, the tooltip, and whether it is disabled, filled (an update is in play) or dimmed.
 * Pure, so the state table is tested without a browser (test/updater.ts).
 */

/** The button's icon. */
export type UpdateIcon = 'idle' | 'checking' | 'available' | 'updating';

/** What a click does: check now, or update to the offered version (quit, install, relaunch). */
export type UpdateAction = 'check' | 'install';

export interface UpdatePresentation {
    icon: UpdateIcon;
    action: UpdateAction;
    /** The tooltip's first line, and an optional second, muted one (why updates are unavailable). */
    title: string;
    detail: string;
    disabled: boolean;
    /** The filled control surface: an update is available or running. */
    filled: boolean;
    /** At 60% opacity: disabled while showing the plain refresh icon (checking, updates off). */
    dimmed: boolean;
}

/**
 * What the update is doing right now, while it runs: the last progress line ("Stopping preview servers…"), so the
 * page shows which step it is at instead of a bare "updating".
 * @param st the updater state (null before it loads)
 * @returns the line, '' when not updating or nothing reported yet
 */
export function updateProgress(st: UpdaterState | null): string {
    if (st?.status !== 'updating') return '';
    return st.log[st.log.length - 1] ?? '';
}

/**
 * The button for an updater state.
 * @param st the updater state (null before it loads)
 * @param showChecking the refresh icon is spinning: a check is running, or the last turn of the spin is finishing
 * @returns the presentation
 */
export function updatePresentation(st: UpdaterState | null, showChecking: boolean): UpdatePresentation {
    const status = st?.status ?? 'disabled';
    const version = st?.latest ?? '';
    const action: UpdateAction = status === 'available' ? 'install' : 'check';
    const details = status === 'available' || status === 'updating';
    const icon: UpdateIcon = showChecking
        ? 'checking'
        : status === 'updating'
          ? 'updating'
          : status === 'available'
            ? 'available'
            : 'idle';

    let title = 'Check for updates';
    let detail = '';
    if (details) {
        if (status === 'updating') {
            title = `Updating to ${version}…`;
            detail = updateProgress(st);
        } else if (st?.errorContext === 'install') {
            title = `Update to ${version} failed. Click to retry.`;
            detail = st.message;
        } else title = `Update ${version} ready to install`;
    } else if (showChecking) title = 'Checking for updates…';
    else if (status === 'disabled') {
        title = 'Updates unavailable';
        detail = st?.message || 'Update checks are off.';
    }

    const canCheck = !!st?.enabled && !['checking', 'updating', 'disabled'].includes(status);
    const disabled = showChecking ? true : details ? status === 'updating' : !canCheck;
    const filled = details && !showChecking;
    return { icon, action, title, detail, disabled, filled, dimmed: disabled && !filled };
}

/**
 * Whether the check spin keeps going after its current turn: only while a check runs, and never with reduced motion.
 * @param checking the updater is checking
 * @param reducedMotion the user prefers reduced motion
 */
export function continueCheckSpin(checking: boolean, reducedMotion: boolean): boolean {
    return checking && !reducedMotion;
}

/**
 * The toast for the last update's outcome, shown once after Forge came back.
 * @param o the outcome
 * @returns success or failure, a title and a description
 */
export function outcomeToast(o: UpdateOutcome): { ok: boolean; title: string; description: string } {
    if (o.ok) return { ok: true, title: `Updated to rpf ${o.target}`, description: `Forge restarted (was ${o.from}).` };
    const npm = o.npmLog ? ` npm's log: ${o.npmLog}` : '';
    return {
        ok: false,
        title: `Update to rpf ${o.target} failed`,
        description: `${o.error}${npm} Forge is on ${o.from}.`,
    };
}

/**
 * Where the page is while Forge is away for an update: waiting for it to go, waiting for it to come back, back.
 * Pure, so the reconnect rule is tested (test/updater.ts): reload once Forge answered after having been unreachable,
 * or once it answers with another version (the restart was faster than a poll).
 * @param s what the page has seen so far
 * @param answered the latest poll: Forge's version, or null when it didn't answer
 * @returns the new state, and whether to reload now
 */
export function reconnectStep(
    s: { before: string; wentAway: boolean },
    answered: string | null
): { before: string; wentAway: boolean; reload: boolean } {
    if (answered === null) return { ...s, wentAway: true, reload: false };
    return { ...s, reload: s.wentAway || (!!s.before && answered !== s.before) };
}
