import * as React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { GitBranchIcon, PackageIcon, ServerIcon, LayersIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { Tip } from './ui/primitives';

/**
 * The project's dev server for the screen that shows it: starts it on mount, sends a heartbeat every minute while
 * mounted (so the idle stop leaves it alone), and returns its live status (updated by `dev` events).
 * @param projectId the project on screen
 */
export function useDevServer(projectId: string) {
    const trpc = useTRPC();
    const status = useQuery({
        ...trpc.dev.status.queryOptions({ projectId }),
        // Events carry every change, but one that comes while the page still loads is missed, and the answer fetched
        // before it stays (a portal.mjs refused at once, right after a link opened the project). So the page asks again
        // until the start has an outcome; a project on screen is never idle for long.
        refetchInterval: (q) => {
            const state = q.state.data?.state;
            return !state || state === 'idle' || state === 'starting' ? 2000 : false;
        },
    });
    const ensure = useMutation(trpc.dev.ensure.mutationOptions());
    const touch = useMutation(trpc.dev.touch.mutationOptions());
    const restart = useMutation(trpc.dev.restart.mutationOptions());
    React.useEffect(() => {
        ensure.mutate({ projectId });
        const t = setInterval(() => touch.mutate({ projectId }), 60_000);
        return () => clearInterval(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [projectId]);
    // A status that can't be read is a failure the Preview says so about (with Restart), never an endless loader.
    const failed =
        status.error && !status.data
            ? {
                  state: 'failed',
                  code: 'status_error',
                  error: `Couldn't read the dev server's status: ${status.error.message}`,
                  log: [] as string[],
              }
            : undefined;
    return {
        status: status.data || failed,
        restart: () => restart.mutate({ projectId }, { onSettled: () => void status.refetch() }),
    };
}

/** The dot color for a dev server state (green running, hollow idle, red failed, pulsing while starting). */
export function devDot(state: string | undefined): string {
    switch (state) {
        case 'running':
        case 'attached':
            return 'bg-success';
        case 'starting':
            return 'bg-info animate-pulse';
        case 'failed':
            return 'bg-destructive';
        default:
            return 'border border-icon-muted';
    }
}

/** One compact fact in the bar (icon + text), with a tooltip. */
function Fact({ icon: Icon, label, tip }: { icon: typeof ServerIcon; label: React.ReactNode; tip: React.ReactNode }) {
    return (
        <Tip label={tip}>
            <span className="inline-flex h-6 max-w-44 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
                <Icon className="size-3.5 shrink-0 text-icon-muted" />
                <span className="truncate">{label}</span>
            </span>
        </Tip>
    );
}

/**
 * The workspace bar (design §2): profile · instance, app, update set, git branch and changes, dev server. Facts come
 * from the manifest and local reads; nothing here calls the instance.
 */
export function WorkspaceBar({ projectId }: { projectId: string }) {
    const trpc = useTRPC();
    const info = useQuery(trpc.projects.info.queryOptions({ id: projectId }));
    const dev = useQuery(trpc.dev.status.queryOptions({ projectId }));
    const f = info.data?.facts;
    const git = info.data?.git;
    const changes = git ? Object.keys(git.changes).length : 0;
    return (
        <div className="flex h-6 min-w-0 flex-wrap items-center gap-0.5 overflow-hidden">
            {f && (
                <Fact
                    icon={ServerIcon}
                    label={[info.data?.profile, f.host].filter(Boolean).join(' · ')}
                    tip={
                        info.data?.profile
                            ? `Profile ${info.data.profile} · ${f.instance}`
                            : `${f.instance} (no profile)`
                    }
                />
            )}
            {f?.scope && <Fact icon={PackageIcon} label={f.scope} tip={`App ${f.appName || f.scope}`} />}
            {f?.updateSet && <Fact icon={LayersIcon} label={f.updateSet} tip={`Update set: ${f.updateSet}`} />}
            {git?.repo && (
                <Fact
                    icon={GitBranchIcon}
                    label={
                        <>
                            {git.branch}
                            {changes > 0 && <span className="ml-1 text-warning-foreground">✎{changes}</span>}
                            {git.ahead ? <span className="ml-1">↑{git.ahead}</span> : null}
                            {git.behind ? <span className="ml-1 text-info-foreground">↓{git.behind}</span> : null}
                        </>
                    }
                    tip={`${changes} changed file${changes === 1 ? '' : 's'}`}
                />
            )}
            {dev.data && dev.data.state !== 'idle' && (
                <Tip label={dev.data.error || dev.data.url || dev.data.state}>
                    <span className="inline-flex h-6 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent">
                        <span className={cn('size-1.5 rounded-full', devDot(dev.data.state))} />
                        dev{dev.data.url ? ` :${new URL(dev.data.url).port}` : ''}
                    </span>
                </Tip>
            )}
        </div>
    );
}
