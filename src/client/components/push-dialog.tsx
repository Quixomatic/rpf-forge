import * as React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
    AlertTriangleIcon,
    ArrowDownToLineIcon,
    CheckCircle2Icon,
    CircleXIcon,
    InfoIcon,
    UploadIcon,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { setUi, useUi } from '@/lib/ui-state';
import { ago, cn } from '@/lib/utils';
import { runsServerCode } from '@/lib/server-code';
import { pushPlanCount, pushPlanWrites, type PushPlanItem } from '@/lib/push-plan';
import { Spinner } from './ui/activity';
import { Button } from './ui/button';
import { Checkbox, Input } from './ui/form';
import { DialogContent, DialogRoot } from './ui/primitives';
import { SkeletonRows } from './ui/loading';
import { dependencyLine } from '@quixomatic/rpf-core/apps.ts';

/**
 * The push approval dialog (design §3.6). It always runs its own dry run on the instance when it opens and shows that
 * plan, never the agent's description; "Push" sends that plan's hash, so a change since (files or instance) is refused
 * and the dialog offers a new dry run. A force push lists what it overwrites and needs the portal slug typed back.
 * Committing afterwards is a checkbox, off by default. During the push the dialog shows chunk progress; a chunk failure
 * shows what happened and "Finish the push" (the next dry run includes what the failed push still owes). Pushes aren't
 * undone by Forge.
 */

/** One planned write as the instance's dry run lists it (forge-core apply_workspace plan items). */
type PlanItem = PushPlanItem;

/** A chunk of the dry run (one apply_workspace request). */
interface PlanChunk {
    summary?: string;
    hash?: string;
    creates?: PlanItem[];
    updates?: PlanItem[];
    deactivates?: PlanItem[];
    deletes?: PlanItem[];
    compile?: {
        components?: string[];
        theme?: string | null;
        finalize?: { css?: string[]; reprocess?: boolean } | null;
    };
    warnings?: string[];
}

/** The short table name for a row label (x_312987_portal_component → component). */
function shortTable(t = ''): string {
    return t.replace(/^x_\d+_portal_/, '').replace(/^sys_/, '');
}

/** Field names a server script lives in: their change runs on the instance as each visitor. */
const SERVER_FIELDS = /^(server_script|script|server_js|server\.js)$/;

/**
 * A row of the planned writes: the verb, the record, and what changes (a deactivation lists what else its write
 * changes; `active` is the verb itself).
 * @param props.verb the verb shown
 * @param props.tone the verb's text color class
 * @param props.item the planned write
 */
function WriteRow({ verb, tone, item }: { verb: string; tone: string; item: PlanItem }) {
    const fields = Object.keys(item.changes || item.fields || {}).filter(
        (f) => f !== 'sys_updated_on' && !(verb === 'DEACTIVATE' && f === 'active')
    );
    // Only server code that runs: a field present but empty, or a widget's stub, changes nothing for visitors.
    const server = fields.some(
        (f) => SERVER_FIELDS.test(f) && runsServerCode(item.changes ? item.changes[f]?.to : item.fields?.[f])
    );
    const rev = item.changes?.revision;
    return (
        <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-2 py-0.5">
            <span className={cn('font-medium', tone)}>{verb}</span>
            <div className="min-w-0">
                <div className="flex min-w-0 items-baseline gap-2">
                    <span className="text-muted-foreground">{shortTable(item.table)}</span>
                    <span className="truncate text-foreground">{item.display || item.path || item.id}</span>
                    {rev && (
                        <span className="ms-auto shrink-0 text-muted-foreground tabular-nums">
                            rev {String(rev.from)} → {String(rev.to)}
                        </span>
                    )}
                </div>
                {fields.some((f) => f !== 'revision') && (
                    <div className="truncate text-muted-foreground">
                        {verb === 'DEACTIVATE' ? 'also: ' : ''}
                        {fields.filter((f) => f !== 'revision').join(', ')}
                    </div>
                )}
                {server && (
                    <div className="flex items-center gap-1 text-warning-foreground">
                        <AlertTriangleIcon className="size-3 shrink-0" /> server script: runs on the instance as each
                        visitor
                    </div>
                )}
            </div>
        </div>
    );
}

/** The plan's writes across chunks, in the dialog's mono list (design §3.6). */
function PlannedWrites({ chunks }: { chunks: PlanChunk[] }) {
    const writes = chunks.map(pushPlanWrites);
    const all = (k: 'creates' | 'updates' | 'deactivates' | 'deletes') => writes.flatMap((w) => w[k]);
    const compiles = chunks.flatMap((c) => c.compile?.components || []);
    const themes = chunks.map((c) => c.compile?.theme).filter(Boolean);
    const reprocess = chunks.some((c) => c.compile?.finalize?.reprocess);
    const none: string[] = [];
    if (!all('creates').length) none.push('nothing created');
    if (!all('deactivates').length) none.push('nothing deactivated');
    if (!all('deletes').length) none.push('no files removed');
    return (
        <div className="rounded-lg border bg-muted/40 px-3 py-2 font-mono text-xs">
            {chunks.map((c, i) => {
                const w = writes[i]!;
                return (
                    <div key={i} className={cn(i > 0 && 'mt-2 border-t border-border/60 pt-2')}>
                        {chunks.length > 1 && (
                            <div className="mb-0.5 text-2xs tracking-wide text-muted-foreground uppercase">
                                chunk {i + 1} of {chunks.length}
                            </div>
                        )}
                        {w.creates.map((x, j) => (
                            <WriteRow key={`c${j}`} verb="CREATE" tone="text-success-foreground" item={x} />
                        ))}
                        {w.updates.map((x, j) => (
                            <WriteRow key={`u${j}`} verb="UPDATE" tone="text-info-foreground" item={x} />
                        ))}
                        {w.deactivates.map((x, j) => (
                            <WriteRow key={`d${j}`} verb="DEACTIVATE" tone="text-warning-foreground" item={x} />
                        ))}
                        {w.deletes.map((x, j) => (
                            <WriteRow key={`x${j}`} verb="DELETE FILE" tone="text-destructive-foreground" item={x} />
                        ))}
                        {(c.compile?.components || []).map((x) => (
                            <div key={`k${x}`} className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-2 py-0.5">
                                <span className="font-medium text-muted-foreground">COMPILE</span>
                                <span className="truncate">{x}</span>
                            </div>
                        ))}
                    </div>
                );
            })}
            {themes.length > 0 && (
                <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-2 py-0.5">
                    <span className="font-medium text-muted-foreground">THEME</span>
                    <span>{themes.join(', ')}</span>
                </div>
            )}
            {reprocess && (
                <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-2 py-0.5">
                    <span className="font-medium text-muted-foreground">REPROCESS</span>
                    <span>the portal (once, at the end)</span>
                </div>
            )}
            {!compiles.length && !reprocess && !chunks.some((c) => (c.updates || []).length) && (
                <div className="py-0.5 text-muted-foreground">No writes.</div>
            )}
            {none.length > 0 && <div className="mt-1 text-muted-foreground">{none.join(', ')}.</div>}
        </div>
    );
}

/** The force section: every instance change the push overwrites (who, when, what), and the slug typed back. */
function ForceSection({
    overwrites,
    slug,
    typed,
    onType,
}: {
    overwrites: any[];
    slug: string;
    typed: string;
    onType: (v: string) => void;
}) {
    return (
        <div className="rounded-lg border border-destructive/40 bg-destructive/6 px-3 py-2.5 dark:bg-destructive/12">
            <div className="flex items-center gap-1.5 text-sm font-medium text-destructive-foreground">
                <AlertTriangleIcon className="size-4" /> Force push: these instance changes are overwritten
            </div>
            {overwrites.length === 0 ? (
                <div className="mt-1 text-xs text-muted-foreground">No instance-side changes to overwrite.</div>
            ) : (
                <div className="mt-1.5 max-h-44 overflow-auto font-mono text-xs">
                    {overwrites.map((o, i) => (
                        <div key={i} className="py-0.5">
                            <div className="flex gap-2">
                                <span className="truncate text-foreground">{o.id}</span>
                                <span className="ms-auto shrink-0 text-muted-foreground">
                                    {[o.updatedBy, o.updatedOn].filter(Boolean).join(' · ')}
                                </span>
                            </div>
                            {(o.fields || []).slice(0, 6).map((f: any) => (
                                <div key={f.path} className="truncate ps-3 text-muted-foreground">
                                    {f.path}: <span className="text-destructive-foreground">{short(f.instance)}</span>
                                    {' → '}
                                    <span className="text-foreground">{short(f.file)}</span>
                                </div>
                            ))}
                            {o.diff && <div className="ps-3 text-muted-foreground">file content differs</div>}
                            {o.binary && <div className="ps-3 text-muted-foreground">image replaced</div>}
                        </div>
                    ))}
                </div>
            )}
            <label className="mt-2.5 grid gap-1.5 text-xs">
                <span>
                    Type <span className="font-mono font-medium">{slug || '(unknown portal)'}</span> to confirm
                </span>
                <Input size="compact" mono value={typed} onChange={(e) => onType(e.target.value)} autoComplete="off" />
            </label>
        </div>
    );
}

/**
 * The engine's refusal reason in the dialog's words: its texts name the MCP tools (workspace_diff, force: true), which
 * mean nothing here, so the known ones are rephrased for the dialog's own controls. Unknown reasons pass through.
 */
function refusalText(reason: string): string {
    if (/^Conflicts \(or records without a known base\)/.test(reason))
        return 'Conflicts are open (or records without a known base). Resolve them in the Push plan tab, or plan a force push to make the instance match the files.';
    if (/merge conflict markers/i.test(reason))
        return 'Files still have merge conflict markers: finish the merge first.';
    return reason.replace(/workspace_pull/g, 'a pull').replace(/workspace_push \{ dryRun: true \}/g, 'a dry run');
}

/** A value in one line, shortened for the overwrite list. */
function short(v: unknown): string {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return s === undefined ? '—' : s.length > 60 ? `${s.slice(0, 57)}…` : s;
}

/** The push's chunk progress (a thin bar and the step in words). */
function Progress({ progress }: { progress: { phase: string; chunk: number; of: number } | null }) {
    const pct = !progress ? 4 : progress.phase === 'finishing' ? 96 : ((progress.chunk - 1) / progress.of) * 92 + 4;
    return (
        <div className="rounded-lg border px-3 py-2.5">
            <div className="flex items-center gap-2 text-sm">
                <Spinner size="sm" />
                {!progress
                    ? 'Checking the plan on the instance…'
                    : progress.phase === 'finishing'
                      ? 'Written. Moving the base to the instance…'
                      : `Writing chunk ${progress.chunk} of ${progress.of}…`}
            </div>
            <div className="mt-2 h-1 overflow-hidden rounded-full bg-foreground/8">
                <div
                    className="h-full rounded-full bg-primary transition-[width] duration-500"
                    style={{ width: `${pct}%` }}
                />
            </div>
        </div>
    );
}

export function PushDialog({ projectId }: { projectId: string }) {
    const ui = useUi();
    const trpc = useTRPC();
    const open = ui.pushOpen;
    const info = useQuery(trpc.projects.info.queryOptions({ id: projectId }));
    const state = useQuery({ ...trpc.push.state.queryOptions({ projectId }), enabled: open });
    const plan = useMutation(trpc.push.plan.mutationOptions());
    const run = useMutation(trpc.push.run.mutationOptions());
    const [force, setForce] = React.useState(false);
    const [slug, setSlug] = React.useState('');
    const [commit, setCommit] = React.useState(false);
    const [message, setMessage] = React.useState('');
    const facts = info.data?.facts;

    // A fresh dry run every time the dialog opens (or force is toggled).
    React.useEffect(() => {
        if (!open) return;
        run.reset();
        plan.mutate({ projectId, force });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, force]);

    const close = () => {
        if (run.isPending) return; // a running push keeps the dialog: its progress and result matter
        setUi({ pushOpen: false });
        setForce(false);
        setSlug('');
        setCommit(false);
    };
    const r: any = plan.data?.result;
    const chunks: PlanChunk[] = r?.chunks || [];
    // Each record once: a deactivation is also listed as an update by the dry run (lib/push-plan.ts).
    const count = pushPlanCount(chunks);
    const done: any = run.data?.result;
    // Stale: the server saw a file change since this dry run, or the push was refused as out of date.
    const serverPlan = state.data?.plan;
    const stale =
        (!!serverPlan && serverPlan.result?.planHash === r?.planHash && !!serverPlan.stale) ||
        (!!run.error && /dry run again|changed since/i.test(run.error.message)) ||
        (!!done?.refused && /dry run again|changed since/i.test(done.reason || ''));
    const warnings = [...new Set(chunks.flatMap((c) => c.warnings || []))].filter((w) => !/^Force push:/.test(w));
    const leftAlone: any[] = r?.instanceChangesLeftAlone || [];
    const canPush =
        !!r?.planHash &&
        !r?.refused &&
        !r?.nothingToPush &&
        !run.isPending &&
        !done &&
        (!force || slug === facts?.portal);
    // A stale base (T3's "Branch is behind upstream. Pull/rebase before pushing."): Pull first becomes the primary
    // action and the push is still possible as "Push anyway" (it writes only local changes and leaves theirs alone).
    const behindBy: number = !force && r?.pullFirst ? r.behind || 0 : 0;
    // Git behind its upstream: the same "pull first", git before the instance.
    const gitBehind: number = !force && r?.gitFirst ? r.gitBehind || 0 : 0;
    const pullFirst = () => {
        close();
        setUi({ pullOpen: true });
    };
    const verb = force ? 'Force push' : behindBy || gitBehind ? 'Push anyway' : 'Push';
    const what = count ? `${count} ${count === 1 ? 'change' : 'changes'}` : r?.pending ? 'and finish' : '';

    return (
        <DialogRoot open={open} onOpenChange={(o) => !o && close()}>
            <DialogContent
                className="max-w-3xl"
                title={`Push to ${facts?.host || 'the instance'}`}
                description={
                    facts
                        ? `${facts.portal || 'workspace'} → ${facts.instance}${info.data?.profile ? ` · profile ${info.data.profile}` : ''}`
                        : undefined
                }
                footer={
                    done && !done.refused ? (
                        done.failed ? (
                            <>
                                <Button variant="outline" onClick={close}>
                                    Close
                                </Button>
                                <Button
                                    onClick={() => {
                                        run.reset();
                                        plan.mutate({ projectId, force: false });
                                        setForce(false);
                                    }}
                                >
                                    Finish the push…
                                </Button>
                            </>
                        ) : (
                            <Button onClick={close}>Done</Button>
                        )
                    ) : (
                        <>
                            <label className="me-auto flex cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none">
                                <Checkbox
                                    checked={commit}
                                    onCheckedChange={(v) => setCommit(!!v)}
                                    disabled={run.isPending}
                                />
                                Commit the files and forge.workspace.json after the push
                            </label>
                            <Button variant="outline" onClick={close} disabled={run.isPending}>
                                Cancel
                            </Button>
                            {stale ? (
                                <Button
                                    disabled={plan.isPending}
                                    onClick={() => {
                                        run.reset();
                                        plan.mutate({ projectId, force });
                                    }}
                                >
                                    {plan.isPending && <Spinner size="sm" />}
                                    Re-run dry run
                                </Button>
                            ) : (
                                <>
                                    {(behindBy > 0 || gitBehind > 0) && (
                                        <Button onClick={pullFirst} data-testid="push-pull-first">
                                            <ArrowDownToLineIcon /> Pull first
                                        </Button>
                                    )}
                                    <Button
                                        variant={force ? 'destructive' : behindBy || gitBehind ? 'outline' : 'default'}
                                        disabled={!canPush || (commit && !message.trim())}
                                        onClick={() =>
                                            run.mutate({
                                                projectId,
                                                planHash: r.planHash,
                                                force,
                                                ...(force ? { confirm: slug } : {}),
                                                ...(commit ? { commit: { message: message.trim() } } : {}),
                                            })
                                        }
                                    >
                                        {run.isPending ? <Spinner size="sm" /> : <UploadIcon />}
                                        {verb} {what}
                                    </Button>
                                </>
                            )}
                        </>
                    )
                }
            >
                <div className="flex flex-col gap-3 text-sm">
                    {facts && (
                        <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-2 gap-y-1 text-xs">
                            <span className="text-muted-foreground">App</span>
                            <span>{r?.app || facts.appLabel || facts.scope}</span>
                            {r?.dependency && r.dependency.action !== 'none' && (
                                <>
                                    <span className="text-muted-foreground">Dependency</span>
                                    <span>{dependencyLine(r.dependency)}</span>
                                </>
                            )}
                            <span className="text-muted-foreground">Update set</span>
                            <span>
                                {r?.updateSet || facts.updateSet || '—'}
                                {r?.planHash && <span className="text-success-foreground"> · in progress ✓</span>}
                            </span>
                            {r?.planHash && (
                                <>
                                    <span className="text-muted-foreground">planHash</span>
                                    <span>
                                        <span className="font-mono">{r.planHash}</span>
                                        <span className="text-muted-foreground">
                                            {' '}
                                            · dry run {ago(plan.data?.at)} ·{' '}
                                        </span>
                                        {stale ? (
                                            <span className="text-warning-foreground">files changed since</span>
                                        ) : (
                                            <span className="text-success-foreground">files unchanged since ✓</span>
                                        )}
                                    </span>
                                </>
                            )}
                        </div>
                    )}
                    {plan.isPending && (
                        <div className="flex flex-col gap-2 py-2">
                            <div className="flex items-center gap-2 text-muted-foreground">
                                <Spinner size="sm" /> Running the dry run on the instance…
                            </div>
                            {/* The plan's rows: an action badge, a record, its fields. */}
                            <SkeletonRows count={5} detail rowClassName="h-7 px-0" label="Planning the push…" />
                        </div>
                    )}
                    {plan.error && (
                        <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/6 px-3 py-2 text-destructive-foreground">
                            <span className="min-w-0 flex-1">{plan.error.message}</span>
                            <Button size="xs" variant="outline" onClick={() => plan.mutate({ projectId, force })}>
                                Retry
                            </Button>
                        </div>
                    )}
                    {gitBehind > 0 && !plan.isPending && (
                        <div
                            className="rounded-lg border border-info/30 bg-info/6 px-3 py-2.5"
                            data-testid="push-git-behind"
                        >
                            <div className="flex items-center gap-1.5 font-medium text-info-foreground">
                                <AlertTriangleIcon className="size-4" /> Git is {gitBehind} commit
                                {gitBehind === 1 ? '' : 's'} behind its upstream
                            </div>
                            <div className="mt-1 text-xs text-muted-foreground">
                                Pull git first, then the instance, then push: teammates’ commits aren’t in these files
                                yet, and pushing now could write older versions over their work.
                            </div>
                        </div>
                    )}
                    {behindBy > 0 && !plan.isPending && (
                        <div
                            className="rounded-lg border border-warning/30 bg-warning/6 px-3 py-2.5"
                            data-testid="push-behind"
                        >
                            <div className="flex items-center gap-1.5 font-medium text-warning-foreground">
                                <AlertTriangleIcon className="size-4" /> Behind the instance: {behindBy} change
                                {behindBy === 1 ? '' : 's'} since your last pull
                            </div>
                            <div className="mt-1 text-xs text-muted-foreground">
                                Pull first so this push builds on the latest. Pushing now writes only your changes and
                                leaves theirs alone, but the portal would then mix the two versions.
                            </div>
                        </div>
                    )}
                    {r?.refused && !plan.isPending && (
                        <div className="rounded-lg border border-warning/30 bg-warning/6 px-3 py-2.5">
                            <div className="font-medium text-warning-foreground">
                                Can’t push yet. {refusalText(r.reason)}
                            </div>
                            {Array.isArray(r.conflicts) && r.conflicts.length > 0 && (
                                <div className="mt-1.5 font-mono text-xs">
                                    {r.conflicts.slice(0, 20).map((c: any) => (
                                        <div key={c.key} className="flex gap-2 py-0.5">
                                            <span className="truncate">{c.key}</span>
                                            <span className="ms-auto shrink-0 text-muted-foreground">
                                                {[c.updatedBy, c.updatedOn].filter(Boolean).join(' · ')}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            )}
                            <div className="mt-2 flex gap-2">
                                <Button
                                    size="xs"
                                    variant="outline"
                                    onClick={() => {
                                        close();
                                        setUi({ panelOpen: true, panelTab: 'plan' });
                                    }}
                                >
                                    Resolve in Push plan
                                </Button>
                                {!force && Array.isArray(r.conflicts) && (
                                    <Button size="xs" variant="destructive-outline" onClick={() => setForce(true)}>
                                        Plan a force push…
                                    </Button>
                                )}
                            </div>
                        </div>
                    )}
                    {r?.nothingToPush && !plan.isPending && (
                        <div className="flex items-center gap-2 py-4 text-muted-foreground">
                            <CheckCircle2Icon className="size-4 text-success-foreground" /> Nothing to push: the
                            instance has everything.
                        </div>
                    )}
                    {r?.planHash && !plan.isPending && (
                        <>
                            <div>
                                <div className="mb-1.5 text-xs font-medium text-muted-foreground">Planned writes</div>
                                <PlannedWrites chunks={chunks} />
                            </div>
                            {r.pending && (
                                <div className="flex items-start gap-2 text-xs text-info-foreground">
                                    <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
                                    Also finishes the last push: the compiles and reprocess it still owed.
                                </div>
                            )}
                            {warnings.map((w) => (
                                <div key={w} className="flex items-start gap-2 text-xs text-warning-foreground">
                                    <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" /> {w}
                                </div>
                            ))}
                            {leftAlone.length > 0 && (
                                <div className="flex items-start gap-2 text-xs text-muted-foreground">
                                    <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
                                    {leftAlone.length} instance change{leftAlone.length === 1 ? '' : 's'} left alone (
                                    {leftAlone
                                        .slice(0, 3)
                                        .map((x) => x.id)
                                        .join(', ')}
                                    {leftAlone.length > 3 ? ', …' : ''}): a pull takes them.
                                </div>
                            )}
                            {(r.problems || []).map((p: string) => (
                                <div key={p} className="flex items-start gap-2 text-xs text-warning-foreground">
                                    <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" /> {p}
                                </div>
                            ))}
                        </>
                    )}
                    {force && r?.planHash && !plan.isPending && (
                        <ForceSection
                            overwrites={r.overwrites || []}
                            slug={facts?.portal || ''}
                            typed={slug}
                            onType={setSlug}
                        />
                    )}
                    {commit && !done && (
                        <Input
                            size="compact"
                            value={message}
                            onChange={(e) => setMessage(e.target.value)}
                            placeholder="Commit message, e.g. feat: stalled deals KPI"
                            aria-label="Commit message"
                        />
                    )}
                    {run.isPending && <Progress progress={state.data?.progress || null} />}
                    {run.error && !stale && <div className="text-destructive-foreground">{run.error.message}</div>}
                    {stale && (run.error || done?.refused) && (
                        <div className="text-warning-foreground">{run.error?.message || done?.reason}</div>
                    )}
                    {done && !done.refused && <PushResult done={done} commit={run.data?.commit} />}
                    <div className="flex items-start gap-2 text-xs text-muted-foreground">
                        <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
                        Pushes aren’t undone by Forge. To roll back, revert the files and push again.
                    </div>
                </div>
            </DialogContent>
        </DialogRoot>
    );
}

/** What a finished push did: applied counts and the new base, or the failed chunk and what's left. */
function PushResult({ done, commit }: { done: any; commit?: { ok: boolean; message: string } }) {
    if (done.failed)
        return (
            <div className="rounded-lg border border-destructive/30 bg-destructive/6 px-3 py-2.5">
                <div className="flex items-center gap-1.5 font-medium text-destructive-foreground">
                    <CircleXIcon className="size-4" /> Chunk {done.failed.chunk} of {done.failed.of} failed:{' '}
                    {done.failed.message}
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                    {done.failed.chunk > 1 ? `Chunks 1–${done.failed.chunk - 1} were written. ` : ''}
                    {done.note}
                </div>
                {done.rebased > 0 && (
                    <div className="mt-1 text-xs text-muted-foreground">
                        {done.rebased} written record(s) now match the files: their base moved to the instance.
                    </div>
                )}
            </div>
        );
    const counts = done.status?.counts || {};
    return (
        <div className="rounded-lg border px-3 py-2.5">
            <div className="flex items-center gap-1.5 font-medium text-success-foreground">
                <CheckCircle2Icon className="size-4" /> Pushed {done.pushed} file{done.pushed === 1 ? '' : 's'} and
                record{done.pushed === 1 ? '' : 's'}
                {done.ms ? (
                    <span className="font-normal text-muted-foreground"> · {(done.ms / 1000).toFixed(1)} s</span>
                ) : null}
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
                {done.status?.clean
                    ? 'The workspace is clean: the new base is the instance.'
                    : `The new base is the instance for what was pushed. Still open: ${counts.local || 0} local, ${counts.instance || 0} instance, ${counts.conflicts || 0} conflicts.`}
                {done.rebased ? ` ${done.rebased} record(s) rebased.` : ''}
            </div>
            {Array.isArray(done.notConverged) && done.notConverged.length > 0 && (
                <div className="mt-1 text-xs text-warning-foreground">
                    Not matching after the push: {done.notConverged.map((x: any) => x.id).join(', ')}
                </div>
            )}
            {done.overwritten && (
                <div className="mt-1 text-xs text-muted-foreground">
                    The overwritten instance values are kept in <span className="font-mono">{done.overwritten}</span>.
                </div>
            )}
            {commit && (
                <div className={cn('mt-1 text-xs', commit.ok ? 'text-muted-foreground' : 'text-warning-foreground')}>
                    git: {commit.message}
                </div>
            )}
        </div>
    );
}
