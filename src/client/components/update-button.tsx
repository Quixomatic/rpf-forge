import * as React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckIcon, DownloadIcon, RefreshCwIcon, RotateCwIcon } from 'lucide-react';
import { toast } from 'sonner';
import { trpcClient, useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { continueCheckSpin, updatePresentation, type UpdateIcon } from '@/lib/update-presentation';
import { Button } from './ui/button';
import { DialogClose, DialogContent, DialogRoot, Tip } from './ui/primitives';

/**
 * The sidebar footer's update button (design §29, after the reference app's): a round 32px icon button at the end of
 * the footer row. Idle it is a refresh icon that checks on click; it spins while the server's periodic check runs
 * (always finishing its turn, never with reduced motion); an available update is a download icon with a dot that
 * installs on click; installing draws a ring; installed is a restart icon with a check that asks before restarting.
 * Failures come back as toasts and in the tooltip ("… Click to retry.").
 */

const RING_RADIUS = 14;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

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
    if (icon === 'installing')
        // The installer reports no percentage, so the ring turns a quarter arc instead of filling.
        return (
            <span className="relative grid size-8 place-items-center">
                <svg aria-hidden className="pointer-events-none absolute inset-0 size-full" viewBox="0 0 32 32">
                    <circle
                        cx="16"
                        cy="16"
                        r={RING_RADIUS}
                        fill="none"
                        className="stroke-current/22"
                        strokeWidth="1.5"
                    />
                    <circle
                        cx="16"
                        cy="16"
                        r={RING_RADIUS}
                        fill="none"
                        stroke="currentColor"
                        strokeDasharray={`${RING_LENGTH / 4} ${RING_LENGTH}`}
                        strokeLinecap="round"
                        strokeWidth="1.5"
                        className="origin-center motion-safe:animate-spin"
                    />
                </svg>
                <DownloadIcon className="size-4" />
            </span>
        );
    if (icon === 'installed')
        return (
            <span className="relative grid size-4 place-items-center">
                <RotateCwIcon className="size-4" />
                <span className="absolute -right-1 -bottom-1 grid size-2.5 place-items-center rounded-full bg-foreground text-background ring-2 ring-background">
                    <CheckIcon className="size-2" strokeWidth={3} />
                </span>
            </span>
        );
    return (
        <RefreshCwIcon
            aria-hidden
            className={cn('size-4', spinning && 'motion-safe:animate-spin')}
            onAnimationIteration={onTurn}
        />
    );
}

/**
 * After a restart was started: waits for Forge to answer again (it went away, or now reports another version), then
 * reloads the page onto the new build. Gives up after a minute and says how to restart by hand.
 * @param before the version the old Forge reported
 * @param hint how to restart by hand
 */
async function reloadWhenBack(before: string, hint: string): Promise<void> {
    let wentAway = false;
    const until = Date.now() + 60_000;
    while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, 750));
        try {
            const meta = await trpcClient.meta.query();
            if (wentAway || meta.version !== before) {
                window.location.reload();
                return;
            }
        } catch {
            wentAway = true;
        }
    }
    toast.error("Forge didn't come back", { description: hint });
}

/** The update button, with its restart confirmation. Renders nothing until the updater's state loads. */
export function UpdateButton() {
    const trpc = useTRPC();
    const upd = useQuery(trpc.about.update.queryOptions());
    const meta = useQuery(trpc.meta.queryOptions());
    const check = useMutation(trpc.about.checkUpdate.mutationOptions());
    const install = useMutation(trpc.about.runUpdate.mutationOptions());
    const restart = useMutation(trpc.about.restart.mutationOptions());
    const reduced = useReducedMotion();
    const [confirming, setConfirming] = React.useState(false);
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
    const pending = check.isPending || install.isPending || restart.isPending;
    const blocked = p.disabled || pending;

    /** Asks the server to restart; when it can't restart itself, says how. */
    const doRestart = async () => {
        setConfirming(false);
        try {
            const r = await restart.mutateAsync();
            if (r.restarted) void reloadWhenBack(meta.data?.version || '', r.message);
            else if (r.message) toast.info('Restart Forge to finish updating', { description: r.message });
        } catch (e) {
            toast.error('Could not restart Forge', { description: (e as Error).message });
        }
    };

    const onClick = async () => {
        if (blocked || !st) return;
        if (p.action === 'install') {
            try {
                const r = await install.mutateAsync();
                if (!r.accepted) return;
                if (r.code === 0)
                    toast.success('Update installed', {
                        description: 'Restart Forge from the update button to run it.',
                    });
                else toast.error('Could not install update', { description: r.state.message });
            } catch (e) {
                toast.error('Could not install update', { description: (e as Error).message });
            }
            return;
        }
        if (p.action === 'restart') {
            if (st.canRestart) setConfirming(true);
            else void doRestart();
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
    return (
        <>
            <Tip
                side="top"
                label={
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
            </Tip>
            <DialogRoot open={confirming} onOpenChange={(o) => !o && setConfirming(false)}>
                <DialogContent
                    title={`Restart Forge to run rpf ${st.installedVersion ?? st.latest ?? ''}?`}
                    description="Any running tasks will be interrupted. Make sure you're ready before continuing."
                    footer={
                        <>
                            <DialogClose render={<Button variant="outline">Cancel</Button>} />
                            <Button autoFocus onClick={() => void doRestart()}>
                                Restart
                            </Button>
                        </>
                    }
                />
            </DialogRoot>
        </>
    );
}
