/**
 * The desktop app updater's page logic (lib/desktop-update.ts):
 * what a click does, the tooltips, when a check can start, why updates are off, and the install that waits for a late
 * failure.
 *
 *   bun run test/desktop-update.ts
 */
import {
    canCheckForUpdate,
    getDesktopUpdateActionError,
    getDesktopUpdateButtonTooltip,
    getDesktopUpdateDisabledReason,
    getDesktopUpdateIdleTooltip,
    getDesktopUpdateInstallConfirmationMessage,
    installDesktopUpdate,
    isDesktopUpdateButtonDisabled,
    resolveDesktopUpdateButtonAction,
    type DesktopUpdateActionResult,
    type DesktopUpdateState,
} from '../src/client/lib/desktop-update.ts';

let failures = 0;
/**
 * One assertion line.
 * @param label what is checked
 * @param cond the result
 * @param detail shown on failure
 */
function ok(label: string, cond: unknown, detail?: unknown): void {
    if (!cond) failures++;
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + JSON.stringify(detail)}`);
}

// An enabled updater at rest on 0.1.0; each case below overrides what it needs.
const base: DesktopUpdateState = {
    currentVersion: '0.1.0',
    channel: 'latest',
    appArch: 'x64',
    hostArch: 'x64',
    runningUnderArm64Translation: false,
    enabled: true,
    status: 'idle',
    checkedAt: null,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    message: null,
    errorContext: null,
    canRetry: false,
};
const st = (o: Partial<DesktopUpdateState>): DesktopUpdateState => ({ ...base, ...o });

ok('action: idle checks', resolveDesktopUpdateButtonAction(base) === 'none');
ok(
    'action: an offer downloads',
    resolveDesktopUpdateButtonAction(st({ status: 'available', availableVersion: '0.1.1' })) === 'download'
);
ok(
    'action: a download installs',
    resolveDesktopUpdateButtonAction(st({ status: 'downloaded', downloadedVersion: '0.1.1' })) === 'install'
);
ok(
    'action: a failed download retries the download',
    resolveDesktopUpdateButtonAction(st({ status: 'error', errorContext: 'download', availableVersion: '0.1.1' })) ===
        'download'
);
ok(
    'action: a failed install retries the install',
    resolveDesktopUpdateButtonAction(st({ status: 'error', errorContext: 'install', downloadedVersion: '0.1.1' })) ===
        'install'
);
ok('disabled: while downloading', isDesktopUpdateButtonDisabled(st({ status: 'downloading' })));
ok(
    'tooltip: downloading with percent',
    getDesktopUpdateButtonTooltip(st({ status: 'downloading', downloadPercent: 42.7 })) ===
        'Downloading the update: 42%'
);
ok(
    'tooltip: downloaded',
    getDesktopUpdateButtonTooltip(st({ status: 'downloaded', downloadedVersion: '0.1.1' })) ===
        'Forge 0.1.1 is ready. Click to restart and update.'
);
ok(
    'tooltip: did not apply',
    getDesktopUpdateButtonTooltip(
        st({ status: 'available', availableVersion: '0.1.1', notAppliedVersion: '0.1.1' })
    ) === "Updating to 0.1.1 didn't take effect. Click to try again."
);
ok(
    'tooltip: install failed',
    getDesktopUpdateButtonTooltip(
        st({ status: 'downloaded', downloadedVersion: '0.1.1', errorContext: 'install', message: 'x' })
    ) === "Couldn't install 0.1.1. Click to try again."
);
ok('check: allowed when idle', canCheckForUpdate(base));
ok('check: not while downloading', !canCheckForUpdate(st({ status: 'downloading' })));
ok('check: not when off', !canCheckForUpdate(st({ enabled: false, status: 'disabled' })));
ok(
    'off: the reason',
    getDesktopUpdateDisabledReason(st({ enabled: false, status: 'disabled', message: 'Unpackaged.' })) === 'Unpackaged.'
);
ok('off: on is no reason', getDesktopUpdateDisabledReason(base) === null);
ok(
    'idle tooltip: unavailable',
    getDesktopUpdateIdleTooltip(st({ enabled: false, status: 'disabled', message: 'Off.' })).title ===
        'Updates unavailable'
);
ok(
    'confirm: names the version',
    /install Forge 0\.1\.1\?/.test(
        getDesktopUpdateInstallConfirmationMessage({ availableVersion: '0.1.1', downloadedVersion: '0.1.1' })
    )
);
ok(
    'action error: only an accepted, unfinished answer with a message',
    getDesktopUpdateActionError({ accepted: true, completed: false, state: st({ message: ' boom ' }) }) === 'boom' &&
        getDesktopUpdateActionError({ accepted: false, completed: false, state: st({ message: 'x' }) }) === null
);

// installDesktopUpdate waits for a failure reported after the install answer (macOS refusing the restart).
{
    let listener: ((s: DesktopUpdateState) => void) | null = null;
    const bridge = {
        installUpdate: async (): Promise<DesktopUpdateActionResult> => {
            setTimeout(() => listener?.(st({ status: 'downloaded', errorContext: 'install', message: 'refused' })), 5);
            return { accepted: true, completed: false, state: st({ status: 'downloaded' }) };
        },
        onUpdateState: (l: (s: DesktopUpdateState) => void) => {
            listener = l;
            return () => {
                listener = null;
            };
        },
    };
    const r = await installDesktopUpdate(bridge, '0.1.1');
    ok('install: a late failure comes back', r?.state.message === 'refused' && listener === null);
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
