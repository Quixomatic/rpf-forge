import * as React from 'react';
import { desktopBridge } from './desktop';

/**
 * The desktop app's self-updater as the page sees it. Inside the desktop app, the update button and Settings › About
 * talk to forge-desktop (src/updates/desktop-updates.ts) over the preload bridge to check, download and install; in a
 * browser tab none of this exists and the server's npm updater is used instead. Everything except the React hook is
 * pure, so test/desktop-update.ts covers it without a browser.
 */

/**
 * The updater's phases, as forge-desktop's update-machine.ts names them. The strings are part of the bridge contract:
 * both sides must agree on them.
 */
export const DESKTOP_UPDATE_STATUSES = [
    'disabled',
    'idle',
    'checking',
    'up-to-date',
    'available',
    'downloading',
    'downloaded',
    'error',
] as const;

/** One of DESKTOP_UPDATE_STATUSES. */
export type DesktopUpdateStatus = (typeof DESKTOP_UPDATE_STATUSES)[number];

/** The notes shown for one release in the update offer. */
export interface DesktopUpdateReleaseNote {
    version: string;
    /** ISO date, when the feed gives one. */
    releasedAt?: string;
    /** A summary paragraph shown above the items. */
    intro?: string;
    items: string[];
    /** How many items the release had before the list was cut down. */
    totalItems: number;
    stats?: string;
    footer?: string;
}

/**
 * Everything forge-desktop sends about its updater. Same fields as its DesktopUpdateState (grouped here by what the
 * page does with them); a field added there has to be added here.
 */
export interface DesktopUpdateState {
    // The build that is running.
    currentVersion: string;
    channel: string;
    appArch: string;
    hostArch: string;
    runningUnderArm64Translation: boolean;

    // Where the updater is.
    enabled: boolean;
    status: DesktopUpdateStatus;
    checkedAt: string | null;

    // What it found and how far it got.
    availableVersion: string | null;
    downloadedVersion: string | null;
    downloadPercent: number | null;
    releaseNotes: DesktopUpdateReleaseNote[];
    omittedReleaseCount: number;

    // The last failure, if any.
    message: string | null;
    errorContext: 'check' | 'download' | 'install' | null;
    canRetry: boolean;
    /** Set when the previous start installed this version and the app still came back as the old one. */
    notAppliedVersion?: string;
}

/** forge-desktop's answer to a download or install request. */
export interface DesktopUpdateActionResult {
    accepted: boolean;
    completed: boolean;
    state: DesktopUpdateState;
}

/** forge-desktop's answer to a check request. */
export interface DesktopUpdateCheckResult {
    checked: boolean;
    state: DesktopUpdateState;
}

/** The update calls on the preload bridge (forge-desktop src/preload.ts). */
export interface DesktopUpdateBridge {
    getUpdateState(): Promise<DesktopUpdateState | null>;
    checkForUpdate(): Promise<DesktopUpdateCheckResult | null>;
    downloadUpdate(): Promise<DesktopUpdateActionResult | null>;
    installUpdate(expectedVersion?: string): Promise<DesktopUpdateActionResult | null>;
    onUpdateState(listener: (state: DesktopUpdateState) => void): () => void;
}

/** What clicking the update button does. `none` means it only runs a check. */
export type DesktopUpdateButtonAction = 'download' | 'install' | 'none';

/**
 * The updater half of the preload bridge.
 * @returns the bridge, or undefined in a browser tab or in a desktop build without the updater calls
 */
export function desktopUpdateBridge(): DesktopUpdateBridge | undefined {
    const candidate = desktopBridge() as (Partial<DesktopUpdateBridge> & object) | undefined;
    if (!candidate) return undefined;
    const hasUpdater = typeof candidate.getUpdateState === 'function' && typeof candidate.onUpdateState === 'function';
    return hasUpdater ? (candidate as DesktopUpdateBridge) : undefined;
}

/**
 * The version a finished download holds. The download call can answer before the event that sets downloadedVersion
 * arrives, so the offered version stands in until then.
 * @param state the updater state
 */
export function getDesktopUpdateDownloadedVersion(state: DesktopUpdateState): string | null {
    return state.downloadedVersion ?? state.availableVersion;
}

/**
 * Whether a downloaded installer is waiting: downloaded, or an error that didn't come from a check or a download
 * (those leave the file in place but mean something else went wrong).
 * @param state the updater state
 */
function hasInstallableDownload(state: DesktopUpdateState): boolean {
    if (!state.downloadedVersion) return false;
    if (state.status === 'downloaded') return true;
    return state.status === 'error' && state.errorContext !== 'check' && state.errorContext !== 'download';
}

/**
 * Whether there is an offer to (re)download: a fresh offer, or one whose download failed.
 * @param state the updater state
 */
function hasDownloadableOffer(state: DesktopUpdateState): boolean {
    if (state.status === 'available') return true;
    return state.status === 'error' && state.errorContext === 'download' && state.availableVersion !== null;
}

/**
 * What a click on the update button does. An installer on disk wins over a new download.
 * @param state the updater state
 */
export function resolveDesktopUpdateButtonAction(state: DesktopUpdateState): DesktopUpdateButtonAction {
    if (hasInstallableDownload(state)) return 'install';
    if (hasDownloadableOffer(state)) return 'download';
    return 'none';
}

/**
 * The button is inert while a download runs (its progress is the label).
 * @param state the updater state, if any
 */
export function isDesktopUpdateButtonDisabled(state: DesktopUpdateState | null): boolean {
    return state !== null && state.status === 'downloading';
}

/**
 * The tooltip text for a ready installer.
 * @param version the downloaded version, if known
 */
const readyToInstall = (version: string | null) =>
    version
        ? `Forge ${version} is ready. Click to restart and update.`
        : 'An update is ready. Click to restart and update.';

/**
 * The update button's tooltip. Failures that can be retried say so; otherwise it describes the phase.
 * @param state the updater state
 */
export function getDesktopUpdateButtonTooltip(state: DesktopUpdateState): string {
    const offered = getDesktopUpdateDownloadedVersion(state);
    // The last start installed this very version and came back old: say so before anything else.
    const offerOnScreen = state.status === 'available' || state.status === 'downloaded';
    if (offerOnScreen && state.notAppliedVersion !== undefined && offered === state.notAppliedVersion)
        return `Updating to ${state.notAppliedVersion} didn't take effect. Click to try again.`;

    const installFailed = state.errorContext === 'install' && state.downloadedVersion;
    switch (state.status) {
        case 'available':
            if (state.errorContext === 'download' && state.availableVersion)
                return `Couldn't download ${state.availableVersion}. Click to try again.`;
            return state.availableVersion
                ? `Forge ${state.availableVersion} is available. Click to download.`
                : 'An update is available. Click to download.';
        case 'downloading': {
            const percent = state.downloadPercent;
            return typeof percent === 'number'
                ? `Downloading the update: ${Math.floor(percent)}%`
                : 'Downloading the update';
        }
        case 'downloaded':
            if (installFailed) return `Couldn't install ${state.downloadedVersion}. Click to try again.`;
            return readyToInstall(offered);
        case 'error':
            if (state.errorContext === 'download' && state.availableVersion)
                return `Couldn't download ${state.availableVersion}. Click to try again.`;
            if (installFailed) return `Couldn't install ${state.downloadedVersion}. Click to try again.`;
            if (state.downloadedVersion) return readyToInstall(state.downloadedVersion);
            return state.message ?? 'The update failed.';
        default:
            return 'Forge is up to date';
    }
}

/**
 * The confirmation shown before an install restarts the app.
 * @param state the offered and downloaded versions
 */
export function getDesktopUpdateInstallConfirmationMessage(
    state: Pick<DesktopUpdateState, 'availableVersion' | 'downloadedVersion'>
): string {
    const version = state.downloadedVersion ?? state.availableVersion;
    const what = version ? `Forge ${version}` : 'the update';
    return `Restart Forge now to install ${what}? Chats, terminals and dev servers that are running will be stopped.`;
}

/**
 * The failure message carried by a download or install answer. Only an answer that was accepted but did not finish
 * can carry one; a refused answer just means another action was running.
 * @param result the answer
 * @returns the trimmed message, or null
 */
export function getDesktopUpdateActionError(result: DesktopUpdateActionResult): string | null {
    const unfinished = result.accepted && !result.completed;
    const message = unfinished && typeof result.state.message === 'string' ? result.state.message.trim() : '';
    return message || null;
}

/**
 * Asks the app to install its download. A successful install quits the app, so the returned promise only settles
 * when the install did not happen: either the answer itself says so, or (macOS) the app accepted the install and
 * reported the refused restart afterwards as an update state with errorContext `install`.
 * @param bridge the bridge's install and state calls
 * @param expectedVersion only install if the download is this version
 * @returns the answer, with the late failure's state when there was one
 */
export async function installDesktopUpdate(
    bridge: Pick<DesktopUpdateBridge, 'installUpdate' | 'onUpdateState'>,
    expectedVersion?: string
): Promise<DesktopUpdateActionResult | null> {
    // States sent before the app accepted this install belong to an earlier attempt: ignore them.
    let watching = false;
    const lateFailure: { settle: (state: DesktopUpdateState) => void } = { settle: () => {} };
    const failed = new Promise<DesktopUpdateState>((resolve) => (lateFailure.settle = resolve));
    const stopListening = bridge.onUpdateState((update) => {
        if (watching && update.errorContext === 'install') lateFailure.settle(update);
    });
    try {
        const answer = await bridge.installUpdate(expectedVersion);
        const stillPending =
            answer !== null && answer.accepted && !answer.completed && getDesktopUpdateActionError(answer) === null;
        if (!stillPending) return answer;
        watching = true;
        return { ...answer, state: await failed };
    } finally {
        stopListening();
    }
}

/**
 * Whether Check for updates can run now: the updater is on and idle enough (not checking or downloading).
 * @param state the updater state, if any
 */
export function canCheckForUpdate(state: DesktopUpdateState | null): boolean {
    if (state === null || !state.enabled) return false;
    return !['checking', 'downloading', 'disabled'].includes(state.status);
}

/**
 * Why the updater is off, for the page to show.
 * @param state the updater state, if any
 * @returns the reason, or null when updates are on (or nothing is known yet)
 */
export function getDesktopUpdateDisabledReason(
    state: Pick<DesktopUpdateState, 'enabled' | 'status' | 'message'> | null
): string | null {
    if (state === null) return null;
    const off = !state.enabled || state.status === 'disabled';
    if (!off) return null;
    return state.message?.trim() || 'This build of Forge does not update itself.';
}

/**
 * The tooltip for the button when no update is in play.
 * @param state the updater state, if any
 */
export function getDesktopUpdateIdleTooltip(state: Pick<DesktopUpdateState, 'enabled' | 'status' | 'message'> | null): {
    title: string;
    detail: string | null;
} {
    const reason = getDesktopUpdateDisabledReason(state);
    if (reason === null) return { title: 'Check for updates', detail: null };
    return { title: 'Updates unavailable', detail: reason };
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
