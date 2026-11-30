import * as React from 'react';
import { desktopBridge } from './desktop';

/**
 * The desktop app's own updater, as the page sees it (forge-desktop updates/desktop-updates.ts, after the reference
 * app's desktopUpdate.logic.ts and state/desktopUpdate.ts): in the desktop app the update button and Settings › About
 * talk to the app through the preload bridge (check, download, install and restart), not to the server's npm updater.
 * The logic is pure so its table is tested without a browser (test/desktop-update.ts).
 */

/** Where the app's updater is (forge-desktop update-machine.ts). */
export type DesktopUpdateStatus =
    | 'disabled'
    | 'idle'
    | 'checking'
    | 'up-to-date'
    | 'available'
    | 'downloading'
    | 'downloaded'
    | 'error';

/** One release's notes. */
export interface DesktopUpdateReleaseNote {
    version: string;
    items: string[];
    totalItems: number;
    releasedAt?: string;
    intro?: string;
    stats?: string;
    footer?: string;
}

/** The app updater's state (the same shape forge-desktop sends). */
export interface DesktopUpdateState {
    enabled: boolean;
    status: DesktopUpdateStatus;
    channel: string;
    currentVersion: string;
    hostArch: string;
    appArch: string;
    runningUnderArm64Translation: boolean;
    availableVersion: string | null;
    downloadedVersion: string | null;
    releaseNotes: DesktopUpdateReleaseNote[];
    omittedReleaseCount: number;
    downloadPercent: number | null;
    checkedAt: string | null;
    message: string | null;
    errorContext: 'check' | 'download' | 'install' | null;
    canRetry: boolean;
    notAppliedVersion?: string;
}

/** A download or install answer. */
export interface DesktopUpdateActionResult {
    accepted: boolean;
    completed: boolean;
    state: DesktopUpdateState;
}

/** A check answer. */
export interface DesktopUpdateCheckResult {
    checked: boolean;
    state: DesktopUpdateState;
}

/** The bridge's update methods (forge-desktop preload.ts). */
export interface DesktopUpdateBridge {
    getUpdateState(): Promise<DesktopUpdateState | null>;
    checkForUpdate(): Promise<DesktopUpdateCheckResult | null>;
    downloadUpdate(): Promise<DesktopUpdateActionResult | null>;
    installUpdate(expectedVersion?: string): Promise<DesktopUpdateActionResult | null>;
    onUpdateState(listener: (state: DesktopUpdateState) => void): () => void;
}

/** What the update button does on a click. */
export type DesktopUpdateButtonAction = 'download' | 'install' | 'none';

/**
 * The app's updater bridge, when the page runs in a desktop app that updates itself.
 * @returns the bridge, or undefined (a browser tab, or an app without the updater)
 */
export function desktopUpdateBridge(): DesktopUpdateBridge | undefined {
    const b = desktopBridge() as (Partial<DesktopUpdateBridge> & object) | undefined;
    return b && typeof b.getUpdateState === 'function' && typeof b.onUpdateState === 'function'
        ? (b as DesktopUpdateBridge)
        : undefined;
}

/**
 * The version a download is for: the download RPC can beat the updater's downloadedVersion event.
 * @param state the state
 */
export function getDesktopUpdateDownloadedVersion(state: DesktopUpdateState): string | null {
    return state.downloadedVersion ?? state.availableVersion;
}

/**
 * What a click does: install a download, download an offer, or nothing (check).
 * @param state the state
 */
export function resolveDesktopUpdateButtonAction(state: DesktopUpdateState): DesktopUpdateButtonAction {
    if (
        state.downloadedVersion &&
        (state.status === 'downloaded' ||
            (state.status === 'error' && (state.errorContext === null || state.errorContext === 'install')))
    ) {
        return 'install';
    }
    if (state.status === 'available') return 'download';
    if (state.status === 'error' && state.errorContext === 'download' && state.availableVersion) return 'download';
    return 'none';
}

/**
 * The button is busy while downloading.
 * @param state the state
 */
export function isDesktopUpdateButtonDisabled(state: DesktopUpdateState | null): boolean {
    return state?.status === 'downloading';
}

/**
 * The tooltip while an update is in play.
 * @param state the state
 */
export function getDesktopUpdateButtonTooltip(state: DesktopUpdateState): string {
    if (
        state.notAppliedVersion !== undefined &&
        (state.status === 'available' || state.status === 'downloaded') &&
        getDesktopUpdateDownloadedVersion(state) === state.notAppliedVersion
    ) {
        return `Update ${state.notAppliedVersion} did not apply. Click to retry.`;
    }
    if (
        (state.status === 'available' || state.status === 'error') &&
        state.errorContext === 'download' &&
        state.availableVersion
    ) {
        return `Download failed for ${state.availableVersion}. Click to retry.`;
    }
    if (state.status === 'available') {
        return state.availableVersion === null
            ? 'Update available ready to download'
            : `Update ${state.availableVersion} ready to download`;
    }
    if (state.status === 'downloading') {
        return typeof state.downloadPercent === 'number'
            ? `Downloading update (${Math.floor(state.downloadPercent)}%)`
            : 'Downloading update';
    }
    if (state.status === 'downloaded') {
        if (state.errorContext === 'install' && state.downloadedVersion)
            return `Install failed for ${state.downloadedVersion}. Click to retry.`;
        const version = state.downloadedVersion ?? state.availableVersion;
        return version === null
            ? 'Update ready downloaded. Click to restart and install.'
            : `Update ${version} downloaded. Click to restart and install.`;
    }
    if (state.status === 'error') {
        if (state.errorContext === 'install' && state.downloadedVersion)
            return `Install failed for ${state.downloadedVersion}. Click to retry.`;
        if (state.downloadedVersion)
            return `Update ${state.downloadedVersion} downloaded. Click to restart and install.`;
        return state.message ?? 'Update failed';
    }
    return 'Up to date';
}

/**
 * The question before installing.
 * @param state the versions
 */
export function getDesktopUpdateInstallConfirmationMessage(
    state: Pick<DesktopUpdateState, 'availableVersion' | 'downloadedVersion'>
): string {
    const version = state.downloadedVersion ?? state.availableVersion;
    return version
        ? `Install update ${version} and restart Forge? Any running tasks will be interrupted. Make sure you're ready before continuing.`
        : "Install update and restart Forge? Any running tasks will be interrupted. Make sure you're ready before continuing.";
}

/**
 * The error a download or install answer carries (accepted, not completed, with a message).
 * @param result the answer
 */
export function getDesktopUpdateActionError(result: DesktopUpdateActionResult): string | null {
    if (!result.accepted || result.completed) return null;
    if (typeof result.state.message !== 'string') return null;
    const message = result.state.message.trim();
    return message.length > 0 ? message : null;
}

/**
 * Installs, and waits for a failure the app reports later (macOS can refuse the restart after installUpdate
 * resolved). Success quits the app, so this never resolves then.
 * @param bridge the bridge
 * @param expectedVersion install only this downloaded version
 */
export async function installDesktopUpdate(
    bridge: Pick<DesktopUpdateBridge, 'installUpdate' | 'onUpdateState'>,
    expectedVersion?: string
): Promise<DesktopUpdateActionResult | null> {
    let awaitingFailure = false;
    let reportFailure: (state: DesktopUpdateState) => void = () => {};
    const failure = new Promise<DesktopUpdateState>((resolve) => {
        reportFailure = resolve;
    });
    const unsubscribe = bridge.onUpdateState((state) => {
        if (awaitingFailure && state.errorContext === 'install') reportFailure(state);
    });
    try {
        const result = await bridge.installUpdate(expectedVersion);
        if (!result || !result.accepted || result.completed || getDesktopUpdateActionError(result) !== null)
            return result;
        awaitingFailure = true;
        return { ...result, state: await failure };
    } finally {
        unsubscribe();
    }
}

/**
 * Whether a check can start (on, and not checking, downloading or off).
 * @param state the state
 */
export function canCheckForUpdate(state: DesktopUpdateState | null): boolean {
    if (!state || !state.enabled) return false;
    return state.status !== 'checking' && state.status !== 'downloading' && state.status !== 'disabled';
}

/**
 * Why updates are off, or null.
 * @param state the state
 */
export function getDesktopUpdateDisabledReason(
    state: Pick<DesktopUpdateState, 'enabled' | 'status' | 'message'> | null
): string | null {
    if (!state || (state.enabled && state.status !== 'disabled')) return null;
    return state.message?.trim() || 'Automatic updates are not available in this build.';
}

/**
 * The idle tooltip: check, or why updates are unavailable.
 * @param state the state
 */
export function getDesktopUpdateIdleTooltip(state: Pick<DesktopUpdateState, 'enabled' | 'status' | 'message'> | null): {
    title: string;
    detail: string | null;
} {
    const disabledReason = getDesktopUpdateDisabledReason(state);
    return disabledReason
        ? { title: 'Updates unavailable', detail: disabledReason }
        : { title: 'Check for updates', detail: null };
}

/**
 * The app updater's state, live (subscribes first, then reads the current state, so no change is missed).
 * @returns the state, or null outside the desktop app / before it loads
 */
export function useDesktopUpdateState(): DesktopUpdateState | null {
    const [state, setState] = React.useState<DesktopUpdateState | null>(null);
    React.useEffect(() => {
        const bridge = desktopUpdateBridge();
        if (!bridge) return;
        let received = false;
        let alive = true;
        const off = bridge.onUpdateState((s) => {
            received = true;
            setState(s);
        });
        const read = async (attempt: number): Promise<void> => {
            try {
                const s = await bridge.getUpdateState();
                if (alive && !received && s) setState(s);
            } catch {
                if (attempt < 2 && alive) await read(attempt + 1);
            }
        };
        void read(0);
        return () => {
            alive = false;
            off();
        };
    }, []);
    return state;
}
