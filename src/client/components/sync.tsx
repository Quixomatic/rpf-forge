import * as React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
    AlertTriangleIcon,
    ArrowDownToLineIcon,
    CheckCircle2Icon,
    CloudOffIcon,
    GitBranchIcon,
    InfoIcon,
    Undo2Icon,
    XIcon,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { syncIntervalMs } from '#src/shared/sync-interval';
import { setUi, useUi } from '@/lib/ui-state';
import { ago, cn } from '@/lib/utils';
import { Spinner } from './ui/activity';
import { Button } from './ui/button';
import { DialogContent, DialogRoot, Tip } from './ui/primitives';
import { SkeletonRows } from './ui/loading';

/**
 * Behind the instance (.plans/forge-repull.md): the check's schedule, the workspace bar's "Behind the instance · Pull
 * latest" indicator, the chat banner, and the pull dialog. The behavior follows T3 Code's git controls for a branch
 * behind its upstream (apps/web/src/components/GitActionsControl.logic.ts and GitActionsControl.tsx: Pull becomes the
 * primary action, a push says "pull first", and a background fetch keeps the counts current), written for Forge.
 */

/**
 * Keeps the project's behind check current while it is on screen: once when it opens, when the window comes back into
 * view, and periodically while it is visible at Settings › General › "Check for upstream changes" (default 5 minutes;
 * Off stops only the periodic check). The server reuses an answer under a minute old.
 * @param projectId the project on screen
 */
export function useSyncCheck(projectId: string) {
    const trpc = useTRPC();
    const settings = useQuery(trpc.settings.get.queryOptions());
    const every = syncIntervalMs((settings.data as any)?.sync?.intervalMinutes);
    const check = useMutation(trpc.sync.check.mutationOptions());
    React.useEffect(() => {
        const run = () => {
            if (document.visibilityState === 'visible') check.mutate({ projectId, force: false });
        };
        run();
        document.addEventListener('visibilitychange', run);
        return () => document.removeEventListener('visibilitychange', run);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [projectId]);
    React.useEffect(() => {
        if (every === null) return;
        const run = () => {
            if (document.visibilityState === 'visible') check.mutate({ projectId, force: false });
        };
        const t = setInterval(run, every);
        return () => clearInterval(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [projectId, every]);
}

/** The project's last check and pull (updated by `sync` events). */
export function useSyncState(projectId: string) {
    const trpc = useTRPC();
    return useQuery(trpc.sync.state.queryOptions({ projectId }));
}

/** "1 change" / "3 changes". */
const changes = (n: number) => `${n} ${n === 1 ? 'change' : 'changes'}`;

/**
 * The workspace bar's indicator: "Behind the instance: N changes · Pull latest" while the instance has changes the
 * workspace doesn't; a muted cloud when the instance couldn't be asked. Nothing while up to date.
 */
export function BehindIndicator({ projectId }: { projectId: string }) {
    const st = useSyncState(projectId).data;
    const g: any = st?.check?.git;
    // The git upstream comes first (pull git, then the instance, then push); nothing without a remote.
    const gitPill =
        g && g.upstream && g.behind > 0 ? (
            <Tip
                label={
                    diverged(g)
                        ? `${g.next} (checked ${ago(st!.check!.at)})`
                        : `${commits(g.behind)} on ${g.upstream} you don't have (checked ${ago(st!.check!.at)}). Pull git first: teammates' commits may already hold the instance changes`
                }
            >
                <button
                    type="button"
                    onClick={() => setUi({ pullOpen: true })}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-info/40 bg-info/8 px-2 text-xs whitespace-nowrap text-info-foreground hover:bg-info/16"
                    data-testid="git-behind-indicator"
                >
                    <GitBranchIcon className="size-3.5 shrink-0" />
                    <span className="hidden lg:inline">Git behind {g.upstream}:</span>
                    <span>{g.behind}</span>
                    {diverged(g) ? <span className="text-warning-foreground">· diverged</span> : null}
                    <span className="text-muted-foreground">·</span>
                    <span className="font-medium">Pull</span>
                </button>
            </Tip>
        ) : null;
    const instancePill = <InstancePill projectId={projectId} />;
    if (!gitPill) return instancePill;
    return (
        <>
            {gitPill}
            {instancePill}
        </>
    );
}

/** The branch has diverged from its upstream (both sides have commits): git can't fast-forward it. */
const diverged = (g: any) => !!(g && g.branchAhead && g.branchBehind);

/** "1 commit" / "3 commits". */
const commits = (n: number) => `${n} ${n === 1 ? 'commit' : 'commits'}`;

/** The instance half of the indicator (see BehindIndicator). */
function InstancePill({ projectId }: { projectId: string }) {
    const st = useSyncState(projectId).data;
    const r: any = st?.check?.result;
    const err = st?.check?.error;
    if (r && r.behind > 0) {
        const tip = [
            `Changed on the instance since your last pull (checked ${ago(st!.check!.at)})`,
            r.collisions ? `${r.collisions} also edited here: they stay yours, as conflicts to resolve` : '',
            'Pull latest shows what comes in before it writes anything',
        ]
            .filter(Boolean)
            .join('. ');
        return (
            <Tip label={tip}>
                <button
                    type="button"
                    onClick={() => setUi({ pullOpen: true })}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-warning/40 bg-warning/8 px-2 text-xs whitespace-nowrap text-warning-foreground hover:bg-warning/16"
                    data-testid="behind-indicator"
                >
                    <ArrowDownToLineIcon className="size-3.5 shrink-0" />
                    {/* Narrow windows keep the count and the action; the words come back when there's room. */}
                    <span className="hidden lg:inline">Behind the instance:</span>
                    <span>{changes(r.behind)}</span>
                    <span className="text-muted-foreground">·</span>
                    <span className="font-medium">Pull latest</span>
                </button>
            </Tip>
        );
    }
    // The first check of the session (the project just opened): a quiet spinner, shown only past 150 ms. Later
    // periodic checks keep the last answer on screen instead.
    if (st?.checking && !st.check)
        return (
            <Tip label="Checking the instance and git for upstream changes…">
                <span
                    className="loading-wait inline-flex h-6 items-center px-1.5"
                    data-testid="behind-checking"
                    role="status"
                    aria-label="Checking for upstream changes"
                >
                    <Spinner size="xs" muted />
                </span>
            </Tip>
        );
    if (err && err.code !== 'not_workspace')
        return (
            <Tip label={`Couldn't check the instance: ${err.message}`}>
                <span className="inline-flex h-6 items-center px-1.5 text-muted-foreground">
                    <CloudOffIcon className="size-3.5" />
                </span>
            </Tip>
        );
    return null;
}

/**
 * Above the composer while the project is behind: says so, and that the agent is warned before it edits a file whose
 * record changed. Dismissed for the current check only (a new change shows it again).
 */
export function BehindBanner({ projectId }: { projectId: string }) {
    const st = useSyncState(projectId).data;
    const r: any = st?.check?.result;
    const g: any = st?.check?.git;
    const [dismissed, setDismissed] = React.useState('');
    const instanceBehind = !!r && r.behind > 0;
    const gitBehind = !!g && !!g.upstream && g.behind > 0;
    if ((!instanceBehind && !gitBehind) || dismissed === st?.check?.at) return null;
    return (
        <div
            className="mb-2 flex flex-wrap items-start gap-2 rounded-lg border border-warning/30 bg-warning/6 px-3 py-2 text-xs"
            data-testid="behind-banner"
        >
            <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-warning-foreground" />
            {/* In a narrow chat column the actions wrap under the text instead of squeezing it. */}
            <div className="min-w-48 flex-1">
                <span className="font-medium text-warning-foreground">
                    This workspace is behind{' '}
                    {[
                        gitBehind ? `${g.upstream} by ${commits(g.behind)}` : '',
                        instanceBehind
                            ? `the instance by ${changes(r.behind)}${r.collisions ? ` (${r.collisions} also edited here)` : ''}`
                            : '',
                    ]
                        .filter(Boolean)
                        .join(' and ')}
                    .
                </span>{' '}
                <span className="text-muted-foreground">
                    {gitBehind && instanceBehind ? 'Pull git first, then the instance, ' : 'Pull latest '}
                    before the agent edits those files; until then it is warned when it touches one.
                </span>
            </div>
            <Button size="xs" variant="outline" onClick={() => setUi({ pullOpen: true })}>
                <ArrowDownToLineIcon /> Pull latest
            </Button>
            <button
                type="button"
                aria-label="Dismiss"
                className="text-muted-foreground hover:text-foreground"
                onClick={() => setDismissed(st?.check?.at || '')}
            >
                <XIcon className="size-3.5" />
            </button>
        </div>
    );
}

/** One row of the pull plan: the verb, the record (and its files), who changed it and when. */
function PlanRow({ verb, tone, line }: { verb: string; tone: string; line: any }) {
    const files = line.files ? Object.entries(line.files as Record<string, string>) : [];
    return (
        <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-2 py-0.5">
            <span className={cn('font-medium', tone)}>{verb}</span>
            <div className="min-w-0">
                <div className="flex min-w-0 items-baseline gap-2">
                    <span className="truncate text-foreground">{line.key || line}</span>
                    {line.change && line.change !== 'changed' && (
                        <span className="shrink-0 text-muted-foreground">{line.change}</span>
                    )}
                    {(line.updatedBy || line.updatedOn) && (
                        <span className="ms-auto shrink-0 text-muted-foreground">
                            {[line.updatedBy, line.updatedOn].filter(Boolean).join(' · ')}
                        </span>
                    )}
                </div>
                {files.length > 0 && (
                    <div className="truncate text-muted-foreground">
                        {files.map(([f, c]) => (c === 'changed' ? f : `${f} (${c})`)).join(', ')}
                    </div>
                )}
            </div>
        </div>
    );
}

/** The pull's plan in the push dialog's mono list. */
function PlannedPull({ plan }: { plan: any }) {
    const take: any[] = plan.take || [];
    const conflicts: any[] = plan.conflicts || [];
    const restore: string[] = plan.restore || [];
    const kept: any[] = plan.keptLocal || [];
    return (
        <div className="rounded-lg border bg-muted/40 px-3 py-2 font-mono text-xs">
            {take.map((l) => (
                <PlanRow
                    key={`t${l.key}`}
                    verb={l.change === 'deleted' ? 'REMOVE' : l.change === 'new' ? 'ADD' : 'TAKE'}
                    tone={
                        l.change === 'deleted'
                            ? 'text-warning-foreground'
                            : l.change === 'new'
                              ? 'text-success-foreground'
                              : 'text-info-foreground'
                    }
                    line={l}
                />
            ))}
            {conflicts.map((l) => (
                <PlanRow key={`c${l.key}`} verb="CONFLICT" tone="text-destructive-foreground" line={l} />
            ))}
            {restore.map((p) => (
                <PlanRow key={`r${p}`} verb="RESTORE" tone="text-warning-foreground" line={{ key: p }} />
            ))}
            {kept.length > 0 && (
                <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-2 py-0.5">
                    <span className="font-medium text-muted-foreground">KEEP</span>
                    <span className="truncate text-muted-foreground">
                        {kept.length} local change{kept.length === 1 ? '' : 's'}:{' '}
                        {kept
                            .slice(0, 4)
                            .map((l) => l.key)
                            .join(', ')}
                        {kept.length > 4 ? ', …' : ''}
                    </span>
                </div>
            )}
        </div>
    );
}

/**
 * The pull dialog, in the push dialog's style (design §3.6): it runs the pull's dry run when it opens and shows that
 * plan (what comes in, who changed it and when, the conflicts it leaves, the local changes it keeps); "Pull" runs the
 * re-pull. The result lists the files it changed (recorded in the edit ledger) with "Undo pull".
 */
export function PullDialog({ projectId }: { projectId: string }) {
    const ui = useUi();
    const trpc = useTRPC();
    const open = ui.pullOpen;
    const info = useQuery(trpc.projects.info.queryOptions({ id: projectId }));
    const plan = useMutation(trpc.sync.plan.mutationOptions());
    const pull = useMutation(trpc.sync.pull.mutationOptions());
    const undo = useMutation(trpc.sync.undoPull.mutationOptions());
    const gitPull = useMutation(trpc.sync.gitPull.mutationOptions());
    const check = useMutation(trpc.sync.check.mutationOptions());
    const st = useSyncState(projectId).data;
    const facts = info.data?.facts;
    const g: any = st?.check?.git;
    // Git behind its upstream: pull git first (teammates' commits may already hold the instance changes and base).
    const gitFirst = !!(g && g.upstream && g.behind > 0);

    React.useEffect(() => {
        if (!open) return;
        pull.reset();
        undo.reset();
        gitPull.reset();
        plan.mutate({ projectId });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);

    const close = () => {
        if (pull.isPending) return; // a running pull keeps the dialog
        setUi({ pullOpen: false });
    };
    const p: any = plan.data;
    const done = pull.data;
    const r: any = done?.result;
    const counts = p?.counts || {};
    const n = (counts.take || 0) + (counts.restore || 0);
    const conflictsLeft: string[] = r?.conflicts || [];

    return (
        <DialogRoot open={open} onOpenChange={(o) => !o && close()}>
            <DialogContent
                className="max-w-3xl"
                title={`Pull from ${facts?.host || 'the instance'}`}
                description={
                    facts
                        ? `${facts.instance} → ${facts.portal || 'workspace'}${info.data?.profile ? ` · profile ${info.data.profile}` : ''}`
                        : undefined
                }
                footer={
                    done ? (
                        <>
                            {conflictsLeft.length > 0 && (
                                <Button
                                    variant="outline"
                                    className="me-auto"
                                    onClick={() => {
                                        close();
                                        setUi({ panelOpen: true, panelTab: 'plan' });
                                    }}
                                >
                                    Resolve conflicts
                                </Button>
                            )}
                            {done.files.length > 0 && !undo.data?.ok && (
                                <Button
                                    variant="outline"
                                    disabled={undo.isPending}
                                    onClick={() => undo.mutate({ projectId, pullId: done.id })}
                                >
                                    {undo.isPending ? <Spinner size="sm" /> : <Undo2Icon />}
                                    Undo pull
                                </Button>
                            )}
                            <Button onClick={close}>Done</Button>
                        </>
                    ) : (
                        <>
                            <Button variant="outline" onClick={close} disabled={pull.isPending}>
                                Cancel
                            </Button>
                            {gitFirst && (
                                <Button
                                    disabled={gitPull.isPending || pull.isPending || diverged(g)}
                                    onClick={() =>
                                        gitPull.mutate(
                                            { projectId },
                                            {
                                                // The instance plan reads the new files and base; the indicator too.
                                                onSuccess: () => {
                                                    plan.mutate({ projectId });
                                                    check.mutate({ projectId, force: true });
                                                },
                                            }
                                        )
                                    }
                                    data-testid="git-pull-run"
                                >
                                    {gitPull.isPending ? <Spinner size="sm" /> : <GitBranchIcon />}
                                    Pull git ({commits(g.behind)})
                                </Button>
                            )}
                            <Button
                                variant={gitFirst ? 'outline' : 'default'}
                                disabled={!p || plan.isPending || pull.isPending || p.upToDate}
                                onClick={() => pull.mutate({ projectId })}
                                data-testid="pull-run"
                            >
                                {pull.isPending ? <Spinner size="sm" /> : <ArrowDownToLineIcon />}
                                {p?.upToDate
                                    ? 'Nothing to pull from the instance'
                                    : `Pull ${gitFirst ? 'instance ' : ''}${n ? changes(n) : ''}${counts.conflicts ? ` · keep ${counts.conflicts} conflict${counts.conflicts === 1 ? '' : 's'}` : ''}`}
                            </Button>
                        </>
                    )
                }
            >
                <div className="flex flex-col gap-3 text-sm">
                    {gitFirst && !done && (
                        <GitSection g={g} result={gitPull.data?.result} error={gitPull.error?.message} />
                    )}
                    {p && (
                        <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-2 gap-y-1 text-xs">
                            <span className="text-muted-foreground">Your base</span>
                            <span>last synced {ago(p.syncedAt)}</span>
                            <span className="text-muted-foreground">Plan</span>
                            <span>
                                {counts.take || 0} to take · {counts.conflicts || 0} conflict
                                {counts.conflicts === 1 ? '' : 's'} · {counts.local || 0} local change
                                {counts.local === 1 ? '' : 's'} kept
                            </span>
                        </div>
                    )}
                    {plan.isPending && (
                        <div className="flex flex-col gap-2 py-2">
                            <div className="flex items-center gap-2 text-muted-foreground">
                                <Spinner size="sm" /> Reading the portal on the instance…
                            </div>
                            <SkeletonRows count={4} detail rowClassName="h-7 px-0" label="Checking what changed…" />
                        </div>
                    )}
                    {plan.error && (
                        <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/6 px-3 py-2 text-destructive-foreground">
                            <span className="min-w-0 flex-1">{plan.error.message}</span>
                            <Button size="xs" variant="outline" onClick={() => plan.mutate({ projectId })}>
                                Retry
                            </Button>
                        </div>
                    )}
                    {p?.upToDate && !plan.isPending && !done && (
                        <div className="flex items-center gap-2 py-4 text-muted-foreground">
                            <CheckCircle2Icon className="size-4 text-success-foreground" /> Nothing to pull: the
                            workspace has the latest from the instance.
                        </div>
                    )}
                    {p && !p.upToDate && !plan.isPending && !done && (
                        <>
                            <div>
                                <div className="mb-1.5 text-xs font-medium text-muted-foreground">Incoming changes</div>
                                <PlannedPull plan={p} />
                            </div>
                            {(p.conflicts || []).length > 0 && (
                                <div className="flex items-start gap-2 text-xs text-warning-foreground">
                                    <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
                                    Conflicts were changed here and on the instance: the pull keeps your version, saves
                                    the instance copy in .forge/conflicts/, and lists them in the Push plan tab to
                                    resolve.
                                </div>
                            )}
                            {(p.notes || []).map((x: string) => (
                                <div key={x} className="flex items-start gap-2 text-xs text-muted-foreground">
                                    <InfoIcon className="mt-0.5 size-3.5 shrink-0" /> {x}
                                </div>
                            ))}
                        </>
                    )}
                    {pull.isPending && (
                        <div className="flex items-center gap-2 rounded-lg border px-3 py-2.5">
                            <Spinner size="sm" /> Pulling: reading the instance and merging into your files…
                        </div>
                    )}
                    {pull.error && <div className="text-destructive-foreground">{pull.error.message}</div>}
                    {done && <PullResult done={done} undo={undo.data} />}
                    <div className="flex items-start gap-2 text-xs text-muted-foreground">
                        <InfoIcon className="mt-0.5 size-3.5 shrink-0" />A pull never writes to the instance. Undo
                        restores your files; the base stays at the instance’s latest, so the old versions then show as
                        local changes.
                    </div>
                </div>
            </DialogContent>
        </DialogRoot>
    );
}

/**
 * The git upstream in the pull dialog: how far behind, the files the incoming commits change, and the order (git first,
 * then the instance, then push). A diverged branch can't be fast-forwarded: rebase or merge it with git.
 */
function GitSection({ g, result, error }: { g: any; result?: any; error?: string }) {
    return (
        <div className="rounded-lg border border-info/30 bg-info/6 px-3 py-2.5" data-testid="git-section">
            <div className="flex items-center gap-1.5 font-medium text-info-foreground">
                <GitBranchIcon className="size-4" /> Git: {g.branch} is {commits(g.behind)} behind {g.upstream}
                {g.ahead ? ` and ${commits(g.ahead)} ahead` : ''}
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
                {diverged(g)
                    ? `${g.next} Then pull the instance and push.`
                    : 'Pull git first: teammates’ commits may already hold these instance changes (and their base). Then pull the instance, then push.'}
            </div>
            {(g.incoming || []).length > 0 && (
                <div className="mt-1.5 max-h-28 overflow-auto font-mono text-xs">
                    {g.incoming.slice(0, 20).map((f: string) => (
                        <div key={f} className="truncate py-0.5">
                            {f}
                        </div>
                    ))}
                    {g.incoming.length > 20 && <div className="text-muted-foreground">…</div>}
                </div>
            )}
            {result?.refused && <div className="mt-1 text-xs text-warning-foreground">Not pulled: {result.reason}</div>}
            {error && <div className="mt-1 text-xs text-destructive-foreground">{error}</div>}
        </div>
    );
}

/** What a finished pull did: taken, conflicts left, the files it changed; and the undo's outcome. */
function PullResult({ done, undo }: { done: any; undo?: { ok: boolean; undone: number; message?: string } }) {
    const r = done.result || {};
    const st = r.status || {};
    return (
        <div className="rounded-lg border px-3 py-2.5">
            <div className="flex items-center gap-1.5 font-medium text-success-foreground">
                <CheckCircle2Icon className="size-4" /> Pulled {(r.taken || []).length} change
                {(r.taken || []).length === 1 ? '' : 's'}
                {r.ms ? (
                    <span className="font-normal text-muted-foreground"> · {(r.ms / 1000).toFixed(1)} s</span>
                ) : null}
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
                {st.clean
                    ? 'The workspace is up to date with the instance.'
                    : `Still open: ${st.counts?.local || 0} local, ${st.counts?.conflicts || 0} conflicts.`}
                {(r.conflicts || []).length > 0 && ` Conflicts kept local: ${(r.conflicts || []).join(', ')}.`}
            </div>
            {done.files.length > 0 && (
                <div className="mt-1.5 max-h-40 overflow-auto font-mono text-xs">
                    {done.files.map((f: any) => (
                        <div key={f.path} className="flex gap-2 py-0.5">
                            <span
                                className={cn(
                                    'w-16 shrink-0',
                                    f.status === 'added'
                                        ? 'text-success-foreground'
                                        : f.status === 'deleted'
                                          ? 'text-destructive-foreground'
                                          : 'text-info-foreground'
                                )}
                            >
                                {f.status}
                            </span>
                            <span className="truncate">{f.path}</span>
                        </div>
                    ))}
                </div>
            )}
            {undo && (
                <div className={cn('mt-1 text-xs', undo.ok ? 'text-muted-foreground' : 'text-warning-foreground')}>
                    {undo.ok ? `Undone: ${undo.undone} file(s) restored.` : `Undo stopped: ${undo.message}`}
                </div>
            )}
        </div>
    );
}
