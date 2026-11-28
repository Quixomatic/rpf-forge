import type { UpdaterState } from '../../server/core.ts';

/**
 * What the sidebar's update button shows for an updater state (after the reference app's desktop update button):
 * the icon, what a click does, the tooltip, and whether it is disabled, filled (an update is in play) or dimmed.
 * Pure, so the state table is tested without a browser (test/updater.ts).
 */

/** The button's icon. */
export type UpdateIcon = 'idle' | 'checking' | 'available' | 'installing' | 'installed';

/** What a click does: check now, install the offered version, or restart into the installed one. */
export type UpdateAction = 'check' | 'install' | 'restart';

export interface UpdatePresentation {
    icon: UpdateIcon;
    action: UpdateAction;
    /** The tooltip's first line, and an optional second, muted one (why updates are unavailable). */
    title: string;
    detail: string;
    disabled: boolean;
    /** The filled control surface: an update is available, installing or installed. */
    filled: boolean;
    /** At 60% opacity: disabled while showing the plain refresh icon (checking, updates off). */
    dimmed: boolean;
}

/**
 * The button for an updater state.
 * @param st the updater state (null before it loads)
 * @param showChecking the refresh icon is spinning: a check is running, or the last turn of the spin is finishing
 * @returns the presentation
 */
export function updatePresentation(st: UpdaterState | null, showChecking: boolean): UpdatePresentation {
    const status = st?.status ?? 'disabled';
    const version = st?.installedVersion ?? st?.latest ?? '';
    const action: UpdateAction = status === 'available' ? 'install' : status === 'installed' ? 'restart' : 'check';
    const details = action !== 'check' || status === 'installing' || status === 'restarting';
    const icon: UpdateIcon = showChecking
        ? 'checking'
        : status === 'installing'
          ? 'installing'
          : status === 'installed' || status === 'restarting'
            ? 'installed'
            : status === 'available'
              ? 'available'
              : 'idle';

    let title = 'Check for updates';
    let detail = '';
    if (details) {
        if (status === 'available')
            title =
                st?.errorContext === 'install'
                    ? `Install failed for ${version}. Click to retry.`
                    : `Update ${version} ready to install`;
        else if (status === 'installing') title = 'Installing update';
        else if (status === 'restarting') title = 'Restarting Forge…';
        else if (st?.errorContext === 'restart') title = `Restart failed for ${version}. Click to retry.`;
        else title = `Update ${version} installed. Click to restart Forge.`;
    } else if (showChecking) title = 'Checking for updates…';
    else if (status === 'disabled') {
        title = 'Updates unavailable';
        detail = st?.message || 'Update checks are off.';
    }

    const canCheck = !!st?.enabled && !['checking', 'installing', 'restarting', 'disabled'].includes(status);
    const disabled = showChecking ? true : details ? status === 'installing' || status === 'restarting' : !canCheck;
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
