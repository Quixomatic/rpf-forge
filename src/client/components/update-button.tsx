import * as React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckIcon, DownloadIcon, RefreshCwIcon, RotateCwIcon } from 'lucide-react';
import { toast } from 'sonner';
import { trpcClient, useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import {
    canCheckForUpdate,
    desktopUpdateBridge,
    getDesktopUpdateActionError,
    getDesktopUpdateButtonTooltip,
    getDesktopUpdateDownloadedVersion,
    getDesktopUpdateIdleTooltip,
    getDesktopUpdateInstallConfirmationMessage,
    installDesktopUpdate,
    isDesktopUpdateButtonDisabled,
    resolveDesktopUpdateButtonAction,
    useDesktopUpdateState,
    type DesktopUpdateBridge,
    type DesktopUpdateButtonAction,
    type DesktopUpdateState,
} from '@/lib/desktop-update';
import {
    continueCheckSpin,
    outcomeToast,
    reconnectStep,
    updatePresentation,
    updateProgress,
    type UpdateIcon,
} from '@/lib/update-presentation';
import { UpdateDetails, type UpdateCard } from './release-notes';
import { Button } from './ui/button';
import { DialogClose, DialogContent, DialogRoot } from './ui/primitives';

/**
 * The sidebar footer's update button (design §29, after the reference app's): a round 32px icon button at the end of
 * the footer row. Idle it is a refresh icon that checks on click; it spins while the server's periodic check runs
 * (always finishing its turn, never with reduced motion); an available update is a download icon with a dot that
 * asks, then updates like the reference app's quit-and-install: Forge stops, a helper installs and starts Forge again,
 * and the page (a turning ring meanwhile) reloads when it is back and says how it went. Failures come back as toasts
 * and in the tooltip ("… Click to retry.").
 *
 * In the desktop app the app updates itself instead (DesktopUpdateButton, the reference app's sidebar update pill): an
 * offer downloads in the background on a click (a ring fills with the progress), a download installs on a click after
 * a confirmation (the app stops its server, installs silently and starts again).
 *
 * Both show what the update brings in a card on the button (release-notes.tsx) once its notes are known.
 */

/**
 * An app release on GitHub.
 * @param version the version
 */
export const appReleaseUrl = (version: string) => `https://github.com/Quixomatic/rpf-desktop/releases/tag/v${version}`;
/**
 * Forge's changelog on GitHub as of an npm release.
 * @param version the version
 */
export const npmReleaseUrl = (version: string) =>
    `https://github.com/Quixomatic/rpf-forge/blob/v${version}/CHANGELOG.md`;

/** The progress ring around the 32px button: its radius leaves room for the 1.5px stroke inside the box. */
const RING_RADIUS = 14;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;
/** The toast that stays up while Forge is away for an update. */
const UPDATING_TOAST = 'forge-update';
/** How long the page waits for Forge to come back (a slow npm install takes minutes). */
const RECONNECT_MS = 10 * 60_000;

/** Tracks `prefers-reduced-motion`. */
function useReducedMotion(): boolean {
    const query = '(prefers-reduced-motion: reduce)';
    const [reduced, setReduced] = React.useState(() => window.matchMedia(query).matches);
    React.useEffect(() => {
        const m = window.matchMedia(query);
        const on = () => setReduced(m.matches);
        m.addEventListener('change', on);
        return () => m.removeEventListener('change', on);
    }, []);
    return reduced;
}

/**
 * A download icon inside a thin ring. With a fraction the ring fills clockwise from the top as the download runs;
 * without one (an install that reports no progress) a quarter of the ring spins.
 * @param fraction 0-1, or null for the spinning arc
 */
function RingedDownloadIcon({ fraction }: { fraction: number | null }) {
    const spinning = fraction === null;
    const arc = spinning ? RING_LENGTH / 4 : RING_LENGTH * fraction;
    return (
        <span className="relative grid size-8 place-items-center">
            <svg
                aria-hidden
                viewBox="0 0 32 32"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.5}
                className={cn(
                    'pointer-events-none absolute inset-0 size-full -rotate-90',
                    spinning && 'motion-safe:animate-spin'
                )}
            >
                <circle cx={16} cy={16} r={RING_RADIUS} strokeOpacity={0.22} />
                <circle
                    cx={16}
                    cy={16}
                    r={RING_RADIUS}
                    strokeLinecap="round"
                    strokeDasharray={`${arc} ${RING_LENGTH}`}
                    className={
                        spinning
                            ? undefined
                            : 'transition-[stroke-dasharray] duration-300 ease-out motion-reduce:transition-none'
                    }
                />
            </svg>
            <DownloadIcon className="size-4" />
        </span>
    );
}

/**
 * The icon for a button state.
 * @param icon which icon
 * @param spinning the refresh icon is turning
 * @param onTurn called at the end of each turn (to stop on a full turn)
 */
function UpdateGlyph({ icon, spinning, onTurn }: { icon: UpdateIcon; spinning: boolean; onTurn: () => void }) {
    if (icon === 'available')
        return (
            <span className="relative grid size-4 place-items-center">
                <DownloadIcon className="size-4" />
                <span
                    aria-hidden
                    className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-current ring-2 ring-sidebar-control"
                />
            </span>
        );
    // The installer reports no percentage: a quarter arc turns instead of the ring filling.
    if (icon === 'updating') return <RingedDownloadIcon fraction={null} />;
    return (
        <RefreshCwIcon
            aria-hidden
            className={cn('size-4', spinning && 'motion-safe:animate-spin')}
            onAnimationIteration={onTurn}
        />
    );
}

/**
 * While Forge is away for an update: keeps asking it for its version, and reloads the page once it answers again
 * (reconnectStep). Gives up after RECONNECT_MS and says where the helper's log is.
 * @param before the version the old Forge reported
 * @param cancelled true once the wait should stop (the hand-off failed, the button unmounted)
 */
async function reloadWhenBack(before: string, cancelled: () => boolean): Promise<void> {
    let s = { before, wentAway: false };
    const until = Date.now() + RECONNECT_MS;
    while (Date.now() < until && !cancelled()) {
        await new Promise((r) => setTimeout(r, 1000));
        let version: string | null = null;
        try {
            version = (await trpcClient.meta.query()).version;
        } catch {
            version = null;
        }
        if (cancelled()) return;
        const next = reconnectStep(s, version);
        if (next.reload) {
            window.location.reload();
            return;
        }
        s = next;
    }
    if (!cancelled())
        toast.error("Forge didn't come back", {
            id: UPDATING_TOAST,
            description: 'See the update log in the rpf home (update/update.log), or run rpf forge again.',
        });
}

/**
 * The question before an update (it stops Forge for a while), shared by the sidebar button and Settings › About.
 * @param p.open shown
 * @param p.version the version that will be installed
 * @param p.onCancel closes it
 * @param p.onConfirm starts the update
 */
export function UpdateConfirmDialog(p: {
    open: boolean;
    version: string;
    onCancel: () => void;
    onConfirm: () => void;
}) {
    return (
        <DialogRoot open={p.open} onOpenChange={(o) => !o && p.onCancel()}>
            <DialogContent
                title={`Update to rpf ${p.version}?`}
                description="Forge stops, installs the update and starts again; this page reconnects by itself. Running tasks will be interrupted."
                footer={
                    <>
                        <DialogClose render={<Button variant="outline">Cancel</Button>} />
                        <Button autoFocus onClick={p.onConfirm}>
                            Update and restart
                        </Button>
                    </>
                }
            />
        </DialogRoot>
    );
}

/**
 * Starts the update and reports a hand-off that didn't start (the server says why); waiting for Forge to come back is
 * UpdateButton's job, driven by the `updating` state every tab receives.
 * @param run the runUpdate mutation
 */
export async function startUpdate(
    run: () => Promise<{ accepted: boolean; job: { id: string } | null; message: string }>
): Promise<void> {
    try {
        const r = await run();
        if (!r.accepted) {
            if (r.message) toast.info('Update in a terminal', { description: r.message });
        } else if (!r.job) toast.error('Could not start the update', { description: r.message });
    } catch (e) {
        toast.error('Could not start the update', { description: (e as Error).message });
    }
}

/**
 * The sidebar's update button: the desktop app's own updater when Forge runs in the app, else rpf's npm updater.
 */
export function UpdateButton() {
    return desktopUpdateBridge() ? <DesktopUpdateButton /> : <NpmUpdateButton />;
}

/** The npm updater's button, with its update confirmation. Renders nothing until the updater's state loads. */
function NpmUpdateButton() {
    const trpc = useTRPC();
    const upd = useQuery(trpc.about.update.queryOptions());
    const meta = useQuery(trpc.meta.queryOptions());
    const check = useMutation(trpc.about.checkUpdate.mutationOptions());
    const install = useMutation(trpc.about.runUpdate.mutationOptions());
    const dismiss = useMutation(trpc.about.dismissUpdate.mutationOptions());
    const reduced = useReducedMotion();
    const [confirming, setConfirming] = React.useState(false);
    const [cardOpen, setCardOpen] = React.useState(false);
    const st = upd.data ?? null;
    const status = st?.status;

    // The spin latches on when a check starts and lets go only at the end of a turn, so a check answered from the
    // cache in a few milliseconds still shows one full turn instead of a flicker.
    const [latched, setLatched] = React.useState(false);
    const [seen, setSeen] = React.useState({ status, reduced });
    if (seen.status !== status || seen.reduced !== reduced) {
        setSeen({ status, reduced });
        if (reduced) setLatched(false);
        else if (status === 'checking') setLatched(true);
    }
    const showChecking = status === 'checking' || (latched && !reduced);
    const p = updatePresentation(st, showChecking);
    const pending = check.isPending || install.isPending;
    const blocked = p.disabled || pending;

    // Every tab sees `updating` (whichever tab or terminal started it): it shows the progress toast and waits for
    // Forge to come back. If the state leaves `updating` while Forge still answers, the hand-off failed: stop waiting.
    const version = meta.data?.version || '';
    const target = st?.latest || '';
    React.useEffect(() => {
        if (status !== 'updating') return;
        let stop = false;
        toast.loading(`Updating to rpf ${target}…`, {
            id: UPDATING_TOAST,
            description: 'Forge stops, installs the update and starts again. This page reloads when it is back.',
            duration: Infinity,
        });
        void reloadWhenBack(version, () => stop);
        return () => {
            stop = true;
            toast.dismiss(UPDATING_TOAST);
        };
    }, [status, target, version]);
    // The step the update is at, in the same toast ("Stopping preview servers…").
    const progress = updateProgress(st);
    React.useEffect(() => {
        if (status !== 'updating' || !progress) return;
        toast.loading(`Updating to rpf ${target}…`, { id: UPDATING_TOAST, description: progress, duration: Infinity });
    }, [status, target, progress]);

    // After the relaunch: the helper's outcome, once (then forgotten for every tab).
    const last = st?.lastUpdate ?? null;
    const shown = React.useRef(new Set<string>());
    const dismissUpdate = dismiss.mutate;
    React.useEffect(() => {
        if (!last || shown.current.has(last.id)) return;
        shown.current.add(last.id);
        const t = outcomeToast(last);
        if (t.ok) toast.success(t.title, { description: t.description });
        else toast.error(t.title, { description: t.description, duration: 30_000 });
        dismissUpdate();
    }, [last, dismissUpdate]);

    const onClick = async () => {
        if (blocked || !st) return;
        if (p.action === 'install') {
            setCardOpen(false);
            setConfirming(true);
            return;
        }
        if (!reduced) setLatched(true);
        try {
            const r = await check.mutateAsync();
            if (!r.checked)
                toast.error('Could not check for updates', {
                    description: r.message || 'Updates are not available here.',
                });
        } catch (e) {
            toast.error('Could not check for updates', { description: (e as Error).message });
        }
    };

    if (!st) return null;
    const label = p.detail ? `${p.title}: ${p.detail}` : p.title;
    const card: UpdateCard | null =
        p.filled && st.releaseNotes.length > 0
            ? {
                  title: p.title,
                  detail: p.detail,
                  notes: st.releaseNotes,
                  installed: st.current,
                  href: npmReleaseUrl(st.latest ?? ''),
              }
            : null;
    return (
        <>
            <UpdateDetails
                card={card}
                open={cardOpen}
                onOpenChange={setCardOpen}
                tip={
                    p.detail ? (
                        <div className="text-left">
                            <div className="font-medium">{p.title}</div>
                            <div className="text-muted-foreground">{p.detail}</div>
                        </div>
                    ) : (
                        <span className="whitespace-pre-line">{p.title}</span>
                    )
                }
            >
                <button
                    type="button"
                    data-update-status={status}
                    aria-label={label}
                    aria-disabled={blocked || undefined}
                    onClick={() => void onClick()}
                    className={cn(
                        'ml-auto inline-flex size-8 shrink-0 items-center justify-center rounded-full outline-hidden ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-inset',
                        blocked ? 'cursor-not-allowed' : 'cursor-pointer',
                        p.filled
                            ? cn('bg-sidebar-control text-sidebar-foreground', !blocked && 'hover:bg-sidebar-row-hover')
                            : cn(
                                  'text-sidebar-icon',
                                  !blocked && 'hover:bg-sidebar-row-hover hover:text-sidebar-foreground'
                              ),
                        p.dimmed && 'opacity-60'
                    )}
                >
                    <UpdateGlyph
                        icon={p.icon}
                        spinning={showChecking && !reduced}
                        onTurn={() => setLatched(continueCheckSpin(status === 'checking', reduced))}
                    />
                </button>
            </UpdateDetails>
            <UpdateConfirmDialog
                open={confirming}
                version={st.latest ?? ''}
                onCancel={() => setConfirming(false)}
                onConfirm={() => {
                    setConfirming(false);
                    void startUpdate(() => install.mutateAsync());
                }}
            />
        </>
    );
}

/* ================================ Desktop app updates ================================ */

/** The desktop button's icon. */
type DesktopUpdateIcon = 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded';

/**
 * Which icon the desktop button shows. A running check wins (its spin always finishes a turn), then the download's
 * ring, then what a click would do.
 * @param checking a check is running (or its spin is finishing)
 * @param downloading a download is running
 * @param action what a click does
 */
function desktopUpdateIcon(
    checking: boolean,
    downloading: boolean,
    action: DesktopUpdateButtonAction
): DesktopUpdateIcon {
    if (checking) return 'checking';
    if (downloading) return 'downloading';
    const byAction: Record<DesktopUpdateButtonAction, DesktopUpdateIcon> = {
        install: 'downloaded',
        download: 'available',
        none: 'idle',
    };
    return byAction[action];
}

/**
 * The icon for a desktop update state (the reference app's DesktopUpdateStatusIcon): a download icon with a dot for an
 * offer, a ring that fills while downloading, a restart icon with a check once downloaded.
 * @param p.icon which icon
 * @param p.percent the download's progress
 * @param p.spinning the refresh icon is turning
 * @param p.onTurn called at the end of each turn
 */
function DesktopUpdateGlyph(p: {
    icon: DesktopUpdateIcon;
    percent: number | null;
    spinning: boolean;
    onTurn: () => void;
}) {
    if (p.icon === 'available') return <UpdateGlyph icon="available" spinning={false} onTurn={p.onTurn} />;
    if (p.icon === 'downloading') {
        const percent = p.percent !== null && Number.isFinite(p.percent) ? p.percent : 0;
        return <RingedDownloadIcon fraction={Math.min(100, Math.max(0, percent)) / 100} />;
    }
    if (p.icon === 'downloaded')
        return (
            <span className="relative grid size-4 place-items-center">
                <RotateCwIcon className="size-4" />
                <span className="absolute -right-1 -bottom-1 grid size-2.5 place-items-center rounded-full bg-foreground text-background ring-2 ring-sidebar-control">
                    <CheckIcon className="size-2" strokeWidth={3} />
                </span>
            </span>
        );
    return <UpdateGlyph icon={p.icon === 'checking' ? 'checking' : 'idle'} spinning={p.spinning} onTurn={p.onTurn} />;
}

/**
 * The question before installing an app update (the app restarts).
 * @param p.open shown
 * @param p.state the update (its version names the question)
 * @param p.onCancel closes it
 * @param p.onConfirm installs
 */
export function DesktopUpdateConfirmDialog(p: {
    open: boolean;
    state: Pick<DesktopUpdateState, 'availableVersion' | 'downloadedVersion'> | null;
    onCancel: () => void;
    onConfirm: () => void;
}) {
    const version = p.state ? (p.state.downloadedVersion ?? p.state.availableVersion) : null;
    return (
        <DialogRoot open={p.open} onOpenChange={(o) => !o && p.onCancel()}>
            <DialogContent
                title={version ? `Install update ${version}?` : 'Install update?'}
                description={getDesktopUpdateInstallConfirmationMessage(
                    p.state ?? { availableVersion: null, downloadedVersion: null }
                )}
                footer={
                    <>
                        <DialogClose render={<Button variant="outline">Cancel</Button>} />
                        <Button autoFocus onClick={p.onConfirm}>
                            Restart and install
                        </Button>
                    </>
                }
            />
        </DialogRoot>
    );
}

/**
 * Downloads the offered app update; a failure becomes a toast, a finished download a toast that offers the restart.
 * @param bridge the app's updater bridge
 * @param onDownloaded called when the download finished (the caller offers the restart)
 * @returns whether it finished
 */
export async function downloadDesktopUpdate(
    bridge: DesktopUpdateBridge,
    onDownloaded?: (state: DesktopUpdateState) => void
): Promise<boolean> {
    try {
        const result = await bridge.downloadUpdate();
        if (!result) return false;
        if (result.completed) onDownloaded?.(result.state);
        const error = getDesktopUpdateActionError(result);
        if (error) toast.error('Could not download update', { description: error });
        return result.completed;
    } catch (e) {
        toast.error('Could not start update download', {
            description: (e as Error)?.message || 'An unexpected error occurred.',
        });
        return false;
    }
}

/**
 * Installs the downloaded app update (the app quits and starts again; a failure comes back as a toast).
 * @param bridge the app's updater bridge
 * @param expectedVersion install only this downloaded version
 */
export async function installDesktopUpdateWithToast(
    bridge: DesktopUpdateBridge,
    expectedVersion?: string
): Promise<void> {
    try {
        const result = await installDesktopUpdate(bridge, expectedVersion);
        const error = result ? getDesktopUpdateActionError(result) : null;
        if (error) toast.error('Could not install update', { description: error });
    } catch (e) {
        toast.error('Could not install update', { description: (e as Error)?.message || 'Install failed.' });
    }
}

/**
 * Checks for an app update now; a check that couldn't run says why.
 * @param bridge the app's updater bridge
 */
export async function checkDesktopUpdate(bridge: DesktopUpdateBridge): Promise<void> {
    try {
        const result = await bridge.checkForUpdate();
        if (result && !result.checked)
            toast.error('Could not check for updates', {
                description: result.state.message ?? 'Automatic updates are not available in this build.',
            });
    } catch (e) {
        toast.error('Could not check for updates', { description: (e as Error)?.message || 'Update check failed.' });
    }
}

/** The desktop app's update button (the reference app's SidebarUpdatePill, without its multi-machine updates). */
function DesktopUpdateButton() {
    const state = useDesktopUpdateState();
    const reduced = useReducedMotion();
    const [pending, setPending] = React.useState(false);
    const [confirming, setConfirming] = React.useState(false);
    const [cardOpen, setCardOpen] = React.useState(false);
    const status = state?.status;

    // As the npm button: the spin latches on with a check and lets go at the end of a turn.
    const [latched, setLatched] = React.useState(() => !reduced && status === 'checking');
    const [seen, setSeen] = React.useState({ status, reduced });
    if (seen.status !== status || seen.reduced !== reduced) {
        setSeen({ status, reduced });
        if (reduced) setLatched(false);
        else if (status === 'checking') setLatched(true);
    }
    const showChecking = status === 'checking' || (latched && !reduced);
    const action = state ? resolveDesktopUpdateButtonAction(state) : 'none';
    const isDownloading = status === 'downloading';
    const details = action !== 'none' || isDownloading;
    const icon = desktopUpdateIcon(showChecking, isDownloading, action);
    const idle = !details && !showChecking ? getDesktopUpdateIdleTooltip(state) : null;
    const title = details
        ? state
            ? getDesktopUpdateButtonTooltip(state)
            : 'Update available'
        : showChecking
          ? 'Checking for updates…'
          : (idle?.title ?? 'Check for updates');
    const detail = idle?.detail ?? '';
    const disabled = showChecking ? true : details ? isDesktopUpdateButtonDisabled(state) : !canCheckForUpdate(state);
    const blocked = disabled || pending;
    const filled = details && !showChecking;

    /** Asks before the restart. */
    const confirmInstall = () => {
        setCardOpen(false);
        setConfirming(true);
    };

    /** Offers the restart once a download finished: the card opens with it, or without notes a toast. */
    const offerRestart = (s: DesktopUpdateState) => {
        if (s.releaseNotes.length > 0) {
            setCardOpen(true);
            return;
        }
        const version = getDesktopUpdateDownloadedVersion(s);
        toast.success(version ? `Update ${version} downloaded` : 'Update downloaded', {
            description: 'Restart Forge to install it.',
            action: { label: 'Restart', onClick: confirmInstall },
        });
    };

    const onClick = async () => {
        const bridge = desktopUpdateBridge();
        if (blocked || !bridge || !state) return;
        if (action === 'install') {
            confirmInstall();
            return;
        }
        setPending(true);
        try {
            if (action === 'download') await downloadDesktopUpdate(bridge, offerRestart);
            else {
                if (!reduced) setLatched(true);
                await checkDesktopUpdate(bridge);
            }
        } finally {
            setPending(false);
        }
    };

    if (!state) return null;
    const label = detail ? `${title}: ${detail}` : title;
    const offered = state.downloadedVersion ?? state.availableVersion;
    const card: UpdateCard | null =
        filled && offered && state.releaseNotes.length > 0
            ? {
                  title,
                  notes: state.releaseNotes,
                  installed: state.currentVersion,
                  omitted: state.omittedReleaseCount,
                  href: appReleaseUrl(offered),
                  action: action === 'install' && (
                      <Button size="xs" disabled={blocked} onClick={confirmInstall}>
                          Restart to update
                      </Button>
                  ),
              }
            : null;
    return (
        <>
            <UpdateDetails
                card={card}
                open={cardOpen}
                onOpenChange={setCardOpen}
                tip={
                    detail ? (
                        <div className="text-left">
                            <div className="font-medium">{title}</div>
                            <div className="text-muted-foreground">{detail}</div>
                        </div>
                    ) : (
                        <span className="whitespace-pre-line">{title}</span>
                    )
                }
            >
                <button
                    type="button"
                    data-update-status={status}
                    aria-label={label}
                    aria-disabled={blocked || undefined}
                    onClick={() => void onClick()}
                    className={cn(
                        'ml-auto inline-flex size-8 shrink-0 items-center justify-center rounded-full outline-hidden ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-inset',
                        blocked ? 'cursor-not-allowed' : 'cursor-pointer',
                        filled
                            ? cn('bg-sidebar-control text-sidebar-foreground', !blocked && 'hover:bg-sidebar-row-hover')
                            : cn(
                                  'text-sidebar-icon',
                                  !blocked && 'hover:bg-sidebar-row-hover hover:text-sidebar-foreground'
                              ),
                        blocked && !filled && 'opacity-60'
                    )}
                >
                    <DesktopUpdateGlyph
                        icon={icon}
                        percent={state.downloadPercent}
                        spinning={showChecking && !reduced}
                        onTurn={() => setLatched(status === 'checking' && !reduced)}
                    />
                </button>
            </UpdateDetails>
            <DesktopUpdateConfirmDialog
                open={confirming}
                state={state}
                onCancel={() => setConfirming(false)}
                onConfirm={() => {
                    setConfirming(false);
                    const bridge = desktopUpdateBridge();
                    if (!bridge) return;
                    setPending(true);
                    void installDesktopUpdateWithToast(bridge, state.downloadedVersion ?? undefined).finally(() =>
                        setPending(false)
                    );
                }}
            />
        </>
    );
}
