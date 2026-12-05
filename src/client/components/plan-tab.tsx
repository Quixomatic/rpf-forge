import * as React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
    CheckCircle2Icon,
    ChevronRightIcon,
    CircleAlertIcon,
    CloudDownloadIcon,
    FileDiffIcon,
    GitMergeIcon,
    RefreshCwIcon,
    UploadIcon,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { setUi } from '@/lib/ui-state';
import { ago, cn } from '@/lib/utils';
import { Spinner } from './ui/activity';
import { Button } from './ui/button';
import { Badge, Tip } from './ui/primitives';
import { Empty } from './empty';
import { Bone, LoadError, SkeletonLines, SkeletonRows } from './ui/loading';

/**
 * The Push plan tab (design §3.4, §6): the workspace engine's status (local changes, instance changes, conflicts),
 * Check (Prettier, lint, compile, the dry run, the update set), the latest plan and push, and "Plan push…" (the push
 * dialog). A conflict expands to its three-way view (base → mine, base → instance) with the resolve actions: keep
 * mine, take the instance's, or merge, the same engine as `rpf resolve`.
 */

/** A status line from the engine (forge-core workspace/status `lines`). */
interface Line {
    key: string;
    change?: string;
    files?: Record<string, string>;
    updatedBy?: string;
    updatedOn?: string;
    note?: string;
    renamedFrom?: string;
    renamedTo?: string;
}

/** What changed in a line, in words: the change, or the files of a component with theirs. */
function lineDetail(l: Line): string {
    if (l.files && Object.keys(l.files).length)
        return Object.entries(l.files)
            .map(([f, c]) => `${f} ${c}`)
            .join(', ');
    return [l.change, l.renamedFrom && `from ${l.renamedFrom}`, l.renamedTo && `to ${l.renamedTo}`, l.note]
        .filter(Boolean)
        .join(' · ');
}

export function PlanTab({ projectId }: { projectId: string }) {
    const trpc = useTRPC();
    const state = useQuery(trpc.push.state.queryOptions({ projectId }));
    const status = useMutation(trpc.push.status.mutationOptions());
    const check = useMutation(trpc.push.check.mutationOptions());
    const resolve = useMutation(trpc.push.resolve.mutationOptions({ onSuccess: () => status.mutate({ projectId }) }));
    const [openKey, setOpenKey] = React.useState('');
    React.useEffect(() => {
        status.mutate({ projectId });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [projectId]);
    // A finished push changes the status: refresh it.
    const lastAt = state.data?.push?.at;
    React.useEffect(() => {
        if (lastAt) status.mutate({ projectId });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [lastAt]);
    const s: any = status.data;
    const c: any = check.data;
    const plan: any = state.data?.plan;
    const last: any = state.data?.push;
    const busy = resolve.isPending ? resolve.variables?.keys[0] : '';

    const act = (key: string, action: 'take-instance' | 'take-local' | 'merge', label: string, tip: string) => (
        <Tip label={tip}>
            <Button
                size="xs"
                variant="ghost-muted"
                disabled={!!busy}
                onClick={(e) => {
                    e.stopPropagation();
                    resolve.mutate({ projectId, keys: [key], action });
                }}
            >
                {label}
            </Button>
        </Tip>
    );

    const section = (
        title: string,
        items: Line[] | undefined,
        tone: string,
        opts: { actions?: (key: string) => React.ReactNode; expandable?: boolean } = {}
    ) =>
        items && items.length > 0 ? (
            <section>
                <div className={cn('mb-1 px-2 text-xs font-medium', tone)}>
                    {title} <span className="text-muted-foreground tabular-nums">{items.length}</span>
                </div>
                <div className="flex flex-col">
                    {items.slice(0, 200).map((l) => (
                        <React.Fragment key={l.key}>
                            <div
                                onClick={opts.expandable ? () => setOpenKey(openKey === l.key ? '' : l.key) : undefined}
                                className={cn(
                                    'group flex h-7 items-center gap-2 rounded-md px-2 text-[13px] hover:bg-accent/60',
                                    opts.expandable && 'cursor-pointer'
                                )}
                            >
                                {opts.expandable && (
                                    <ChevronRightIcon
                                        className={cn(
                                            'size-3 shrink-0 text-icon-muted/70 transition-transform duration-200',
                                            openKey === l.key && 'rotate-90'
                                        )}
                                    />
                                )}
                                <span className="min-w-0 shrink truncate font-mono text-xs">{l.key}</span>
                                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                                    {lineDetail(l)}
                                </span>
                                {l.updatedBy && (
                                    <span className="shrink-0 text-2xs text-muted-foreground group-hover:hidden">
                                        {l.updatedBy}
                                    </span>
                                )}
                                {busy === l.key && <Spinner size="xs" muted />}
                                {opts.actions && (
                                    <span className="hidden gap-0.5 group-hover:flex">{opts.actions(l.key)}</span>
                                )}
                            </div>
                            {opts.expandable && openKey === l.key && <ConflictView projectId={projectId} entry={l} />}
                        </React.Fragment>
                    ))}
                </div>
            </section>
        ) : null;

    return (
        <div className="flex h-full flex-col">
            <div className="flex h-9 shrink-0 items-center gap-1.5 border-b px-2">
                <Button
                    size="xs"
                    variant="outline"
                    disabled={status.isPending}
                    onClick={() => status.mutate({ projectId })}
                >
                    {status.isPending ? <Spinner size="xs" /> : <RefreshCwIcon />} Status
                </Button>
                <Button
                    size="xs"
                    variant="outline"
                    disabled={check.isPending}
                    onClick={() => check.mutate({ projectId })}
                >
                    {check.isPending ? <Spinner size="xs" /> : <CheckCircle2Icon />} Check
                </Button>
                <Tip label="Diff the files against the instance base (the last pull or push)">
                    <Button
                        size="xs"
                        variant="ghost-muted"
                        onClick={() => setUi({ panelTab: 'diff', diffScope: 'instance' })}
                    >
                        <FileDiffIcon /> vs instance
                    </Button>
                </Tip>
                <span className="ms-auto" />
                <Button size="xs" disabled={state.data?.running} onClick={() => setUi({ pushOpen: true })}>
                    {state.data?.running ? <Spinner size="xs" /> : <UploadIcon />} Plan push…
                </Button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-1 py-3 text-sm">
                {status.error && !s && (
                    <LoadError
                        title="Couldn't read the workspace status"
                        error={status.error}
                        onRetry={() => status.mutate({ projectId })}
                    />
                )}
                {status.error && s && (
                    <div className="mx-2 mb-3 rounded-lg border border-destructive/30 bg-destructive/6 px-3 py-2 text-xs text-destructive-foreground">
                        {status.error.message}
                    </div>
                )}
                {status.isPending && !s && (
                    // The status row's badges, then the change rows.
                    <div className="flex flex-col gap-3 px-2">
                        <div className="flex gap-1.5">
                            <Bone className="h-5 w-12 rounded-md" strong />
                            <Bone className="h-5 w-16 rounded-md" />
                            <Bone className="h-5 w-40 rounded-md" />
                        </div>
                        <SkeletonRows count={6} detail label="Reading the workspace status…" className="-mx-2" />
                    </div>
                )}
                {s && (
                    <div className="mb-3 flex flex-wrap items-center gap-1.5 px-2">
                        {s.clean ? <Badge variant="success">clean</Badge> : <Badge variant="warning">changes</Badge>}
                        {(['local', 'instance', 'conflicts'] as const).map((k) =>
                            s.counts?.[k] ? (
                                <Badge key={k} variant={k === 'conflicts' ? 'error' : 'outline'}>
                                    {s.counts[k]} {k === 'conflicts' && s.counts[k] === 1 ? 'conflict' : k}
                                </Badge>
                            ) : null
                        )}
                        <span className="min-w-0 truncate text-xs text-muted-foreground">
                            {[s.on, s.app, s.updateSet].filter(Boolean).join(' · ')}
                            {s.syncedAt ? ` · synced ${ago(s.syncedAt)}` : ''}
                        </span>
                    </div>
                )}
                {s && s.clean && !c && (
                    <Empty icon={CheckCircle2Icon} title="In sync with the instance">
                        The files match the instance base. Edits show here as local changes, ready to push.
                    </Empty>
                )}
                <div className="flex flex-col gap-3">
                    {section('Conflicts', s?.conflicts, 'text-destructive-foreground', {
                        expandable: true,
                        actions: (key) => (
                            <>
                                {act(
                                    key,
                                    'take-local',
                                    'Keep mine',
                                    'Keep the files; the next push overwrites the instance'
                                )}
                                {act(
                                    key,
                                    'take-instance',
                                    'Take instance',
                                    'Replace the files with the instance’s version'
                                )}
                                {act(
                                    key,
                                    'merge',
                                    'Merge',
                                    'Three-way merge; leaves conflict markers where both changed'
                                )}
                            </>
                        ),
                    })}
                    {section('Local changes (to push)', s?.local, 'text-info-foreground')}
                    {section('Instance changes (a pull takes them)', s?.instance, 'text-warning-foreground', {
                        actions: (key) =>
                            act(key, 'take-instance', 'Take instance', 'Bring this change into the files'),
                    })}
                    {(s?.hints || []).map((h: string) => (
                        <div key={h} className="mx-2 text-xs text-muted-foreground">
                            · {h}
                        </div>
                    ))}
                    {(s?.markers || []).length > 0 && (
                        <div className="mx-2 text-xs text-warning-foreground">
                            Conflict markers left in: {s.markers.join(', ')}
                        </div>
                    )}
                </div>
                {resolve.error && (
                    <div className="mx-2 mt-2 text-xs text-destructive-foreground">{resolve.error.message}</div>
                )}
                {check.error && (
                    <div className="mx-2 mt-3 text-xs text-destructive-foreground">{check.error.message}</div>
                )}
                {c && <CheckResult c={c} />}
                {(plan || last) && (
                    <div className="mx-2 mt-4 flex flex-col gap-1 border-t pt-3 text-xs text-muted-foreground">
                        {plan && (
                            <div>
                                Latest dry run {ago(plan.at)}:{' '}
                                <span className="font-mono">{plan.result?.planHash || '—'}</span>
                                {plan.stale && <span className="text-warning-foreground"> · files changed since</span>}
                            </div>
                        )}
                        {last && (
                            <div>
                                Last push {ago(last.at)}:{' '}
                                {last.result.failed
                                    ? `failed in chunk ${last.result.failed.chunk} of ${last.result.failed.of}`
                                    : last.result.refused
                                      ? `refused (${last.result.reason})`
                                      : `${last.result.pushed} written`}
                                {last.commit ? ` · git: ${last.commit.message}` : ''}
                            </div>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}

/** The result of Check: problems first, then the parts that passed. */
function CheckResult({ c }: { c: any }) {
    const unformatted: string[] = c.local?.prettier?.unformatted || [];
    const compiles: any[] = c.instance?.compiles || [];
    const bad = compiles.filter((x) => !x.ok);
    return (
        <div className="mx-2 mt-4 rounded-lg border p-3">
            <div
                className={cn(
                    'flex items-center gap-2 font-medium',
                    c.ok ? 'text-success-foreground' : 'text-warning-foreground'
                )}
            >
                {c.ok ? <CheckCircle2Icon className="size-4" /> : <CircleAlertIcon className="size-4" />}
                {c.ok
                    ? 'Check passed'
                    : `Check found ${c.problems.length} problem${c.problems.length === 1 ? '' : 's'}`}
                {c.ms ? (
                    <span className="ms-auto text-xs font-normal text-muted-foreground">
                        {(c.ms / 1000).toFixed(1)} s
                    </span>
                ) : null}
            </div>
            {(c.problems || []).map((p: string, i: number) => (
                <div key={i} className="mt-1 text-xs">
                    · {p}
                </div>
            ))}
            {unformatted.length > 0 && (
                <div className="mt-2 text-xs text-muted-foreground">
                    Not Prettier-formatted: <span className="font-mono">{unformatted.join(', ')}</span>
                </div>
            )}
            {bad.map((b, i) => (
                <div key={i} className="mt-1 font-mono text-xs text-destructive-foreground">
                    {b.component || b.uid}: {b.error || b.message || 'does not compile'}
                </div>
            ))}
            {c.ok && (
                <div className="mt-1 text-xs text-muted-foreground">
                    Prettier, lint, {compiles.length} compile{compiles.length === 1 ? '' : 's'} on the instance, the dry
                    run{c.updateSet ? ' and the update set' : ''}: all clear.
                </div>
            )}
        </div>
    );
}

/**
 * A conflict's three-way view: what changed on each side since the base (fields of a record, or a file's unified
 * diffs), read from the engine's diff. Resolving happens with the row's actions.
 */
function ConflictView({ projectId, entry }: { projectId: string; entry: Line }) {
    const trpc = useTRPC();
    // A component's key selects its record and every file of its folder (the engine's group match).
    const q = useQuery(trpc.push.diff.queryOptions({ projectId, keys: [entry.key] }));
    const entries: any[] = (q.data as any)?.entries || [];
    return (
        <div className="ms-7 me-2 mb-2 rounded-lg border bg-muted/30 p-2 text-xs">
            {q.isLoading && <SkeletonLines count={5} label="Reading both sides…" gap="gap-2" />}
            {q.error && <LoadError compact title={q.error.message} error={q.error} onRetry={() => void q.refetch()} />}
            {!q.isLoading && !entries.length && !q.error && (
                <div className="text-muted-foreground">No content difference to show (metadata only).</div>
            )}
            {entries.map((e) => (
                <div key={e.id} className="mb-2 last:mb-0">
                    {entries.length > 1 && <div className="mb-1 font-mono text-muted-foreground">{e.id}</div>}
                    {e.note && <div className="mb-1 text-warning-foreground">{e.note}</div>}
                    <div className="grid gap-2 md:grid-cols-2">
                        {(e.diffs || []).map((d: any, i: number) => (
                            <div key={i} className="min-w-0 rounded-md border bg-background">
                                <div className="flex items-center gap-1.5 border-b px-2 py-1 text-2xs font-medium text-muted-foreground">
                                    {d.to === 'instance' ? (
                                        <CloudDownloadIcon className="size-3" />
                                    ) : (
                                        <GitMergeIcon className="size-3" />
                                    )}
                                    {d.from} → {d.to === 'local' ? 'mine' : d.to}
                                </div>
                                <SideDiff d={d} />
                            </div>
                        ))}
                    </div>
                </div>
            ))}
        </div>
    );
}

/** One side of a conflict: field changes, a created / removed record, or a unified diff with colored lines. */
function SideDiff({ d }: { d: any }) {
    if (d.unavailable) return <div className="px-2 py-1.5 text-muted-foreground">{d.unavailable}</div>;
    if (d.binary) return <div className="px-2 py-1.5 text-muted-foreground">binary file changed</div>;
    if (d.created) return <div className="px-2 py-1.5 text-success-foreground">created</div>;
    if (d.removed) return <div className="px-2 py-1.5 text-destructive-foreground">removed</div>;
    if (Array.isArray(d.fields))
        return (
            <div className="px-2 py-1.5 font-mono">
                {d.fields.map((f: any) => (
                    <div key={f.path} className="truncate">
                        <span className="text-muted-foreground">{f.path}: </span>
                        <span className="text-destructive-foreground line-through decoration-destructive/40">
                            {short(f[d.from])}
                        </span>{' '}
                        <span className="text-success-foreground">{short(f[d.to])}</span>
                    </div>
                ))}
            </div>
        );
    if (typeof d.diff === 'string')
        return (
            <pre className="max-h-64 overflow-auto px-2 py-1.5 font-mono text-2xs leading-relaxed">
                {d.diff
                    .split('\n')
                    .filter((ln: string) => !/^(---|\+\+\+) /.test(ln))
                    .map((ln: string, i: number) => (
                        <div
                            key={i}
                            className={cn(
                                ln.startsWith('+') && 'bg-success/8 text-success-foreground',
                                ln.startsWith('-') && 'bg-destructive/8 text-destructive-foreground',
                                ln.startsWith('@@') && 'text-info-foreground'
                            )}
                        >
                            {ln || ' '}
                        </div>
                    ))}
            </pre>
        );
    return <div className="px-2 py-1.5 text-muted-foreground">changed</div>;
}

/** A value in one line, shortened. */
function short(v: unknown): string {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return s === undefined ? '—' : s.length > 80 ? `${s.slice(0, 77)}…` : s;
}
