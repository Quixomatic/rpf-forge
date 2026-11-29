import { useMutation, useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import {
    CheckIcon,
    CircleIcon,
    ListChecksIcon,
    MessageSquareTextIcon,
    PencilIcon,
    TriangleAlertIcon,
} from 'lucide-react';
import { useTRPC, type PlanRow } from '@/lib/trpc';
import { openFileTab } from '@/lib/ui-state';
import { cn } from '@/lib/utils';
import { Button } from './ui/button';
import { Badge, Tip } from './ui/primitives';
import { Empty } from './empty';

/**
 * The Build plan tab (.plans/forge-portal-builder.md §6.4, "Progress across turns"): one place to see where a
 * multi-phase build stands, pinned while the chat (or, outside a chat, the project) has plans. The active plan's
 * phases and items as the file ticks them, the parity checklist, the checks' problems and "Pause after each phase";
 * older and superseded plans below. The reference app has only its historical todo rows; this tab is Forge's addition
 * for builds that span many turns. B6 adds parity results and evidence, B7 sub-agent owners.
 */

/** The plans the tab shows: the open chat's, else the project's. */
export function usePanelPlans(projectId: string) {
    const trpc = useTRPC();
    const { chatId } = useParams({ strict: false }) as { chatId?: string };
    return useQuery(trpc.plans.list.queryOptions(chatId ? { projectId, chatId } : { projectId }));
}

/** The plan to lead with: the one being built, else approved, else the newest draft. */
function activePlan(plans: PlanRow[]): PlanRow | undefined {
    const rank = (p: PlanRow) =>
        p.status === 'implementing' ? 0 : p.status === 'approved' ? 1 : p.status === 'draft' ? 2 : 3;
    return [...plans].sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt))[0];
}

/** Words for a plan's status. */
const STATUS: Record<PlanRow['status'], string> = {
    draft: 'Draft',
    approved: 'Approved',
    implementing: 'Building',
    completed: 'Completed',
    superseded: 'Superseded',
};

export function BuildPlanTab({ projectId }: { projectId: string }) {
    const trpc = useTRPC();
    const q = usePanelPlans(projectId);
    const pause = useMutation(trpc.plans.setPause.mutationOptions());
    const plans = q.data || [];
    const plan = activePlan(plans);
    if (!plan)
        return (
            <Empty icon={ListChecksIcon} title="No plan yet">
                Bigger requests start with a plan file in .plans/: its phases and checklist show here while it is built.
            </Empty>
        );
    const items = plan.phases.flatMap((p) => p.items);
    const done = items.filter((i) => i.done).length;
    const errors = plan.problems.filter((p) => p.severity === 'error');
    const others = plans.filter((p) => p !== plan);
    return (
        <div className="flex h-full min-h-0 flex-col overflow-y-auto px-4 py-3 text-sm">
            <div className="flex min-w-0 items-center gap-2">
                <Badge>Plan</Badge>
                <h3 className="min-w-0 truncate font-medium">{plan.title}</h3>
                <span className="ms-auto shrink-0 text-xs text-muted-foreground">{STATUS[plan.status]}</span>
            </div>
            <div className="mt-1 flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                <button
                    type="button"
                    className="min-w-0 truncate font-mono hover:text-foreground hover:underline"
                    onClick={() => openFileTab(plan.path)}
                >
                    {plan.path}
                </button>
                {items.length > 0 && (
                    <span className="shrink-0 tabular-nums">
                        · {done}/{items.length} items
                        {plan.phase && plan.status === 'implementing' ? ` · phase ${plan.phase}` : ''}
                    </span>
                )}
            </div>
            {items.length > 0 && (
                <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-foreground/8" aria-hidden>
                    <div
                        className="h-full rounded-full bg-primary transition-[width]"
                        style={{ width: `${Math.round((done / items.length) * 100)}%` }}
                    />
                </div>
            )}
            {plan.changedSinceApproval && (
                <div className="mt-2 flex items-center gap-1.5 text-xs font-medium text-warning-foreground">
                    <TriangleAlertIcon className="size-3.5" /> Changed since approval: approve it again from the card
                </div>
            )}
            {plan.stopped && plan.status === 'implementing' && (
                <div className="mt-2 text-xs text-warning-foreground">{plan.stopped}</div>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button size="xs" variant="outline" onClick={() => openFileTab(plan.path)}>
                    <MessageSquareTextIcon /> Review
                </Button>
                <Button size="xs" variant="ghost" onClick={() => openFileTab(plan.path)}>
                    <PencilIcon /> Edit
                </Button>
                {plan.phases.length > 1 && plan.status !== 'completed' && plan.status !== 'superseded' && (
                    <Tip label="Stop at every phase boundary instead of going on by itself">
                        <label className="ms-auto flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground select-none">
                            <input
                                type="checkbox"
                                className="accent-[var(--primary)]"
                                checked={!!plan.pauseAfterPhase}
                                onChange={(e) =>
                                    pause.mutate({
                                        projectId,
                                        chatId: plan.chatId,
                                        planId: plan.id,
                                        pause: e.target.checked,
                                    })
                                }
                            />
                            Pause after each phase
                        </label>
                    </Tip>
                )}
            </div>

            {plan.phases.length > 0 && (
                <section className="mt-4">
                    <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">Phases</h4>
                    <ol className="flex flex-col gap-3">
                        {plan.phases.map((ph) => {
                            const current = plan.status === 'implementing' && plan.phase === ph.id;
                            const n = ph.items.filter((i) => i.done).length;
                            return (
                                <li
                                    key={`${ph.id}-${ph.title}`}
                                    className={cn(
                                        'rounded-lg border px-3 py-2',
                                        current ? 'border-primary/40 bg-primary/4' : 'border-border/70'
                                    )}
                                >
                                    <div className="flex min-w-0 items-center gap-2">
                                        <PhaseMark done={ph.done && ph.items.length > 0} current={current} />
                                        <span className="min-w-0 truncate font-medium">
                                            Phase {ph.id}
                                            {ph.title ? `: ${ph.title}` : ''}
                                        </span>
                                        <span className="ms-auto shrink-0 text-xs text-muted-foreground tabular-nums">
                                            {n}/{ph.items.length}
                                        </span>
                                    </div>
                                    {ph.items.length > 0 && (
                                        <ul className="mt-1.5 flex flex-col gap-0.5 ps-6">
                                            {ph.items.map((it) => (
                                                <li
                                                    key={it.id}
                                                    className="flex min-w-0 items-baseline gap-2 text-[13px]"
                                                >
                                                    <span
                                                        aria-hidden
                                                        className={cn(
                                                            'w-3 shrink-0 text-center font-mono text-xs',
                                                            it.done ? 'text-success-foreground' : 'text-icon-muted'
                                                        )}
                                                    >
                                                        {it.done ? '✓' : '○'}
                                                    </span>
                                                    <span className="shrink-0 font-mono text-xs text-muted-foreground">
                                                        {it.id}
                                                    </span>
                                                    <span
                                                        className={cn(
                                                            'min-w-0',
                                                            it.done ? 'text-muted-foreground' : 'text-secondary-label'
                                                        )}
                                                    >
                                                        {it.text.replace(/\s*\(owner:[^)]*\)\s*$/i, '')}
                                                    </span>
                                                    {it.owner && (
                                                        <span className="ms-auto shrink-0 rounded-sm bg-foreground/6 px-1 text-2xs text-muted-foreground">
                                                            {it.owner}
                                                        </span>
                                                    )}
                                                </li>
                                            ))}
                                        </ul>
                                    )}
                                </li>
                            );
                        })}
                    </ol>
                </section>
            )}

            {plan.parity.length > 0 && (
                <section className="mt-4">
                    <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">Parity checklist</h4>
                    <ul className="flex flex-col gap-0.5">
                        {plan.parity.map((p, i) => (
                            <li key={`${p.id}-${i}`} className="flex min-w-0 items-baseline gap-2 text-[13px]">
                                <span
                                    aria-hidden
                                    className={cn(
                                        'w-3 shrink-0 text-center font-mono text-xs',
                                        p.done ? 'text-success-foreground' : 'text-icon-muted'
                                    )}
                                >
                                    {p.done ? '✓' : '○'}
                                </span>
                                <span className="shrink-0 font-mono text-xs text-muted-foreground">{p.id}</span>
                                <span className="min-w-0 text-secondary-label">
                                    {p.text.replace(/^[A-Za-z]{1,3}\d+(\.\d+)*\s*/, '')}
                                </span>
                            </li>
                        ))}
                    </ul>
                </section>
            )}

            {plan.problems.length > 0 && plan.status !== 'superseded' && (
                <section className="mt-4">
                    <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">
                        {errors.length ? `Problems (${errors.length} block Approve)` : 'Warnings'}
                    </h4>
                    <ul className="flex flex-col gap-0.5 text-xs">
                        {plan.problems.map((p, i) => (
                            <li key={i} className="flex min-w-0 items-start gap-1.5 text-muted-foreground">
                                <span
                                    className={cn(
                                        'mt-1 size-1.5 shrink-0 rounded-full',
                                        p.severity === 'error' ? 'bg-destructive' : 'bg-warning'
                                    )}
                                />
                                <span className="min-w-0">
                                    {p.line ? (
                                        <button
                                            type="button"
                                            className="me-1 font-mono text-foreground/80 hover:underline"
                                            onClick={() => openFileTab(plan.path, p.line)}
                                        >
                                            L{p.line}
                                        </button>
                                    ) : null}
                                    {p.message}
                                </span>
                            </li>
                        ))}
                    </ul>
                </section>
            )}

            {others.length > 0 && (
                <section className="mt-5 border-t pt-3">
                    <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">Other plans</h4>
                    <ul className="flex flex-col gap-1">
                        {others.map((p) => (
                            <li key={p.id} className="flex min-w-0 items-center gap-2 text-xs">
                                <button
                                    type="button"
                                    className="min-w-0 truncate text-secondary-label hover:text-foreground hover:underline"
                                    onClick={() => openFileTab(p.path)}
                                >
                                    {p.title}
                                </button>
                                <span className="ms-auto shrink-0 text-muted-foreground">{STATUS[p.status]}</span>
                            </li>
                        ))}
                    </ul>
                </section>
            )}
        </div>
    );
}

/** A phase's mark: done (check), being built (filled ring), or waiting (ring). */
function PhaseMark({ done, current }: { done: boolean; current: boolean }) {
    if (done)
        return (
            <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-success/16 text-success-foreground">
                <CheckIcon className="size-3" />
            </span>
        );
    return (
        <CircleIcon
            aria-hidden
            className={cn('size-4 shrink-0', current ? 'fill-primary/20 text-primary' : 'text-icon-muted')}
        />
    );
}
