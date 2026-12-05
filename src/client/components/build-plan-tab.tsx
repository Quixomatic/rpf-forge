import * as React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import {
    CheckIcon,
    CircleIcon,
    GitCompareArrowsIcon,
    RecycleIcon,
    ListChecksIcon,
    MessageSquareTextIcon,
    PencilIcon,
    TriangleAlertIcon,
} from 'lucide-react';
import { useTRPC, type PlanRow } from '@/lib/trpc';
import { openCompare, openFileTab, openSubagentTab } from '@/lib/ui-state';
import { STATUS_VISUALS, useSubagents } from './chat/subagents';
import { cn } from '@/lib/utils';
import { Button } from './ui/button';
import { Badge, Tip } from './ui/primitives';
import { Empty } from './empty';
import { LoadError, SkeletonLines, SkeletonRows } from './ui/loading';
import { PlanProgressBar, PlanSummaryChips } from './build-plan-progress';
import { PHASE_STATE_LABEL, planSegments, planSummary, type PhaseSegment } from '@/lib/plan-progress';

/**
 * The Build plan tab (.plans/forge-portal-builder.md §6.4, "Progress across turns"): one place to see where a
 * multi-phase build stands, pinned while the chat (or, outside a chat, the project) has plans. The active plan's
 * phases and items as the file ticks them, the parity checklist, the checks' problems and "Pause after each phase";
 * older and superseded plans below. The reference app has only its historical todo rows; this tab is Forge's addition
 * for builds that span many turns. The parity checklist shows each item's status (plan_check's `> check:` lines),
 * its evidence thumbnail and a Compare action (§9.4); the reuse report (§3.7) follows it. B7 adds owners.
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

/**
 * The Build plan tab: a sticky head (the plan, the stepped phase bar and the summary chips) over the plan's body. The
 * body is one column in a narrow panel and two at 56rem and wider, where the parity checklist and the reuse report
 * become a sticky side column next to the phases. That is T3 Code's review-guide layout
 * (`apps/web/src/components/pullRequest/guide/GuideTour.tsx`: an `@container`, a grid that gains a `sticky top-4
 * self-start` rail at `@min-[56rem]`) and its workflow feed (`workflows/WorkflowRunFeed.tsx`: the detail column stacks
 * under the list when narrow and turns sticky beside it when wide); the sticky head follows the summary tab's pinned
 * section headers (`pullRequest/PullRequestSummaryTab.tsx`, `sticky top-0 z-10 bg-background`).
 */
export function BuildPlanTab({ projectId }: { projectId: string }) {
    const trpc = useTRPC();
    const q = usePanelPlans(projectId);
    const pause = useMutation(trpc.plans.setPause.mutationOptions());
    // The same query as the reuse section (shared cache): the head's chip shows its percentage.
    const reuse = useQuery(trpc.compare.reuse.queryOptions({ projectId }));
    const scrollRef = React.useRef<HTMLDivElement>(null);
    const headRef = React.useRef<HTMLElement>(null);
    // The sticky side column starts under the sticky head and fits what is left of the panel's height.
    const [box, setBox] = React.useState({ head: 0, height: 0 });
    React.useEffect(() => {
        const scroller = scrollRef.current;
        const head = headRef.current;
        if (!scroller || !head) return;
        const measure = () => setBox({ head: head.offsetHeight, height: scroller.clientHeight });
        measure();
        const ro = new ResizeObserver(measure);
        ro.observe(scroller);
        ro.observe(head);
        return () => ro.disconnect();
    });
    const plans = q.data || [];
    const plan = activePlan(plans);
    if (q.isLoading)
        return (
            <div className="flex flex-col gap-4 px-4 py-3">
                <SkeletonLines count={2} label="Loading the plan…" />
                <SkeletonRows count={7} rowClassName="h-6 px-0" />
            </div>
        );
    if (q.error && !q.data)
        return <LoadError title="Couldn't load the plans" error={q.error} onRetry={() => void q.refetch()} />;
    if (!plan)
        return (
            <Empty icon={ListChecksIcon} title="No plan yet">
                Bigger requests start with a plan file in .plans/: its phases and checklist show here while it is built.
            </Empty>
        );
    const errors = plan.problems.filter((p) => p.severity === 'error');
    const others = plans.filter((p) => p !== plan);
    const segments = planSegments(plan);
    const summary = planSummary(plan);
    const r: any = reuse.data;
    const hasReuse = !!r && (r.pages.length > 0 || r.components.created.length > 0 || r.lines.written > 0);
    /** Scrolls the tab to an element of the body, just under the sticky head. */
    const scrollTo = (id: string) => {
        const scroller = scrollRef.current;
        const el = scroller?.querySelector<HTMLElement>(`[data-plan-anchor="${id}"]`);
        if (!scroller || !el) return;
        const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
        scroller.scrollTo({ top: Math.max(0, top - box.head - 8), behavior: 'smooth' });
        el.focus({ preventScroll: true });
    };
    const side = (
        <>
            {plan.parity.length > 0 && <ParitySection projectId={projectId} plan={plan} />}
            {hasReuse && <ReuseSection data={r} />}
        </>
    );
    return (
        <div ref={scrollRef} className="@container/plan h-full min-h-0 overflow-y-auto text-sm">
            <header
                ref={headRef}
                className="sticky top-0 z-10 flex flex-col gap-2 border-b border-border/70 bg-background px-4 pt-3 pb-2.5"
            >
                <div className="flex min-w-0 items-center gap-2">
                    <Badge>Plan</Badge>
                    <h3 className="min-w-0 truncate font-medium">{plan.title}</h3>
                    <span className="ms-auto shrink-0 text-xs text-muted-foreground">{STATUS[plan.status]}</span>
                </div>
                <div className="-mt-1 flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                    <button
                        type="button"
                        className="min-w-0 truncate font-mono hover:text-foreground hover:underline"
                        onClick={() => openFileTab(plan.path)}
                    >
                        {plan.path}
                    </button>
                    {plan.phase && plan.status === 'implementing' && (
                        <span className="shrink-0">· building phase {plan.phase}</span>
                    )}
                </div>
                <PlanProgressBar segments={segments} onSelect={(id) => scrollTo(`phase-${id}`)} />
                <PlanSummaryChips
                    summary={summary}
                    reusePercent={hasReuse ? r.placements.reusePercent : null}
                    onParity={() => scrollTo('parity')}
                    onReuse={() => scrollTo('reuse')}
                />
            </header>
            <div className="grid gap-x-6 px-4 pt-3 pb-6 @min-[56rem]/plan:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
                <main className="flex min-w-0 flex-col">
                    {plan.changedSinceApproval && (
                        <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-warning-foreground">
                            <TriangleAlertIcon className="size-3.5" /> Changed since approval: approve it again from the
                            card
                        </div>
                    )}
                    {plan.stopped && plan.status === 'implementing' && (
                        <div className="mb-2 text-xs text-warning-foreground">{plan.stopped}</div>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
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
                    {plan.phases.length > 0 && <PhasesSection projectId={projectId} plan={plan} segments={segments} />}
                    {plan.problems.length > 0 && plan.status !== 'superseded' && (
                        <ProblemsSection plan={plan} errors={errors.length} />
                    )}
                    {/* Narrow: the checklist and the reuse report follow the phases. */}
                    <div className="@min-[56rem]/plan:hidden">{side}</div>
                    {others.length > 0 && <OtherPlans plans={others} />}
                </main>
                {/* Wide: they stay beside the phases, pinned under the head. */}
                <aside
                    aria-label="Parity and reuse"
                    className="hidden self-start overflow-y-auto @min-[56rem]/plan:sticky @min-[56rem]/plan:block"
                    style={{
                        top: box.head + 12,
                        maxHeight: box.height ? Math.max(160, box.height - box.head - 24) : undefined,
                    }}
                >
                    {side}
                </aside>
            </div>
        </div>
    );
}

/**
 * The phases and their items (each phase is a scroll target of the bar). The card's tone follows the phase's state.
 * @param props.projectId the project
 * @param props.plan the plan
 * @param props.segments the phases' states (planSegments)
 */
function PhasesSection({ projectId, plan, segments }: { projectId: string; plan: PlanRow; segments: PhaseSegment[] }) {
    return (
        <section className="mt-4">
            <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">Phases</h4>
            <ol className="flex flex-col gap-3">
                {plan.phases.map((ph, idx) => {
                    const seg = segments[idx]!;
                    const n = seg.done;
                    return (
                        <li
                            key={`${ph.id}-${ph.title}`}
                            data-plan-anchor={`phase-${ph.id}`}
                            tabIndex={-1}
                            className={cn(
                                'scroll-mt-2 rounded-lg border px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring',
                                seg.current
                                    ? 'border-primary/40 bg-primary/4'
                                    : seg.state === 'failing'
                                      ? 'border-destructive/40 bg-destructive/4'
                                      : seg.state === 'blocked'
                                        ? 'border-warning/40 bg-warning/4'
                                        : 'border-border/70'
                            )}
                        >
                            <div className="flex min-w-0 items-center gap-2">
                                <PhaseMark done={seg.state === 'done'} current={seg.current} />
                                <span className="min-w-0 truncate font-medium">
                                    Phase {ph.id}
                                    {ph.title ? `: ${ph.title}` : ''}
                                </span>
                                {(seg.state === 'failing' || seg.state === 'blocked') && (
                                    <span
                                        className={cn(
                                            'shrink-0 rounded-sm px-1 text-2xs',
                                            seg.state === 'failing'
                                                ? 'bg-destructive/12 text-destructive-foreground'
                                                : 'bg-warning/16 text-warning-foreground'
                                        )}
                                    >
                                        {PHASE_STATE_LABEL[seg.state]}
                                    </span>
                                )}
                                <span className="ms-auto shrink-0 text-xs text-muted-foreground tabular-nums">
                                    {n}/{ph.items.length}
                                </span>
                            </div>
                            {ph.items.length > 0 && (
                                <ul className="mt-1.5 flex flex-col gap-0.5 ps-6">
                                    {ph.items.map((it) => (
                                        <li key={it.id} className="flex min-w-0 items-baseline gap-2 text-[13px]">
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
                                                <OwnerBadge
                                                    projectId={projectId}
                                                    chatId={plan.chatId}
                                                    owner={it.owner}
                                                    itemId={it.id}
                                                />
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
    );
}

/**
 * The plan checks' problems (errors block Approve), each with its line.
 * @param props.plan the plan
 * @param props.errors how many are errors
 */
function ProblemsSection({ plan, errors }: { plan: PlanRow; errors: number }) {
    return (
        <section className="mt-4">
            <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">
                {errors ? `Problems (${errors} block Approve)` : 'Warnings'}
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
    );
}

/**
 * The chat's other plans (older and superseded), each opening its file.
 * @param props.plans the plans
 */
function OtherPlans({ plans }: { plans: PlanRow[] }) {
    return (
        <section className="mt-5 border-t pt-3">
            <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">Other plans</h4>
            <ul className="flex flex-col gap-1">
                {plans.map((p) => (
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

/** A parity item's status mark and its color. */
const PARITY_MARK: Record<string, { mark: string; tone: string; label: string }> = {
    pass: { mark: '✓', tone: 'text-success-foreground', label: 'Passed' },
    fail: { mark: '✕', tone: 'text-destructive-foreground', label: 'Failed' },
    'n/a': { mark: '–', tone: 'text-muted-foreground', label: 'Not applicable' },
    open: { mark: '○', tone: 'text-icon-muted', label: 'Not checked yet' },
    unverified: {
        mark: '!',
        tone: 'text-warning-foreground',
        label: 'Not verified: ticked without a recorded check, or passed without evidence (look and content items need a comparison or screenshot)',
    },
};

/** An evidence id's thumbnail: a comparison's composite, a kept screenshot's shot ('' for a path or nothing). */
function evidenceThumb(projectId: string, evidence?: string): string {
    if (!evidence) return '';
    const file = evidence.startsWith('cmp-') ? 'composite.png' : evidence.startsWith('shot-') ? 'live.png' : '';
    return file ? `/api/compare/${encodeURIComponent(projectId)}/${encodeURIComponent(evidence)}/${file}` : '';
}

/**
 * The parity checklist (§9.4): each item with its status (from plan_check's `> check:` line), the reference and width
 * it is compared at, the phase it gates, the evidence thumbnail and the note; Compare opens the item in the Compare
 * tab, where it can be marked passed or failed.
 */
function ParitySection({ projectId, plan }: { projectId: string; plan: PlanRow }) {
    const passed = plan.parity.filter((p) => p.status === 'pass' || p.status === 'n/a').length;
    return (
        <section className="mt-4 scroll-mt-2 outline-none" data-plan-anchor="parity" tabIndex={-1}>
            <h4 className="mb-1.5 flex items-center gap-2 text-xs font-medium text-muted-foreground">
                Parity checklist
                <span className="font-normal tabular-nums">
                    {passed}/{plan.parity.length}
                </span>
            </h4>
            <ul className="flex flex-col gap-1">
                {plan.parity.map((p, i) => {
                    const m = PARITY_MARK[p.status] || PARITY_MARK.open!;
                    const thumb = evidenceThumb(projectId, p.check?.evidence);
                    const text = p.text
                        .replace(/^[A-Za-z]{1,3}\d+(\.\d+)*\s*/, '')
                        .replace(/\[\s*ref\s*:[^\]]*\]\s*/i, '')
                        .replace(/\(\s*phase[^)]*\)\s*/i, '')
                        .replace(/^(look|behaviou?r|content)\s*:\s*/i, '');
                    return (
                        <li key={`${p.id}-${i}`} className="group/parity flex min-w-0 items-start gap-2 text-[13px]">
                            <Tip label={m.label}>
                                <span
                                    aria-label={m.label}
                                    className={cn('mt-px w-3 shrink-0 text-center font-mono text-xs', m.tone)}
                                >
                                    {m.mark}
                                </span>
                            </Tip>
                            <span className="mt-px shrink-0 font-mono text-xs text-muted-foreground">{p.id}</span>
                            <span className="min-w-0 flex-1">
                                <span
                                    className={cn(
                                        p.status === 'pass' ? 'text-muted-foreground' : 'text-secondary-label'
                                    )}
                                >
                                    {text}
                                </span>
                                <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1 text-2xs text-muted-foreground">
                                    {p.ref && (
                                        <span className="rounded-sm bg-foreground/6 px-1">
                                            {p.ref}
                                            {p.width ? ` @${p.width}` : ''}
                                            {p.mode === 'dark' ? ' dark' : ''}
                                            {p.route ? ` ${p.route}` : ''}
                                        </span>
                                    )}
                                    {p.kind !== 'look' && (
                                        <span className="rounded-sm bg-foreground/6 px-1">{p.kind}</span>
                                    )}
                                    {p.phase && (
                                        <span className="rounded-sm bg-foreground/6 px-1">phase {p.phase}</span>
                                    )}
                                    {p.check?.note && <span className="min-w-0 truncate">{p.check.note}</span>}
                                </span>
                            </span>
                            {thumb && (
                                <button
                                    type="button"
                                    title={`Evidence ${p.check?.evidence}`}
                                    onClick={() =>
                                        openCompare({
                                            ref: p.ref,
                                            resultId: p.check?.evidence,
                                            plan: plan.path,
                                            item: p.id,
                                        })
                                    }
                                    className="shrink-0 cursor-pointer overflow-hidden rounded-sm border border-border/70 hover:border-border"
                                >
                                    <img
                                        src={thumb}
                                        alt=""
                                        loading="lazy"
                                        className="h-8 w-12 object-cover object-top"
                                    />
                                </button>
                            )}
                            {p.ref && (
                                <Tip label="Open in Compare">
                                    <Button
                                        size="icon-xs"
                                        variant="ghost-muted"
                                        aria-label={`Compare ${p.id}`}
                                        className="shrink-0"
                                        onClick={() =>
                                            openCompare({
                                                ref: p.ref,
                                                route: p.route.replace(/^\//, ''),
                                                width: p.width || undefined,
                                                mode: p.mode,
                                                plan: plan.path,
                                                item: p.id,
                                            })
                                        }
                                    >
                                        <GitCompareArrowsIcon />
                                    </Button>
                                </Tip>
                            )}
                        </li>
                    );
                })}
            </ul>
        </section>
    );
}

/**
 * The reuse report (§3.7): placements on new and changed pages split into existing components and components made
 * here, new components and lines, host-kit imports and hand-rolled equivalents (each opens its file at the line).
 */
function ReuseSection({ data: r }: { data: any }) {
    return (
        <section className="mt-4 scroll-mt-2 outline-none" data-plan-anchor="reuse" tabIndex={-1}>
            <h4 className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <RecycleIcon className="size-3.5" /> Reuse
                <span className="font-normal tabular-nums">
                    · {r.placements.reusePercent}% of placements reuse existing components
                </span>
            </h4>
            <div className="mb-1.5 h-1 w-full overflow-hidden rounded-full bg-foreground/8" aria-hidden>
                <div className="h-full rounded-full bg-success" style={{ width: `${r.placements.reusePercent}%` }} />
            </div>
            <ul className="flex flex-col gap-0.5 text-xs text-secondary-label">
                {r.summary.map((line: string, i: number) => (
                    <li key={i}>{line}</li>
                ))}
            </ul>
            {r.placements.byComponent.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1">
                    {r.placements.byComponent.slice(0, 16).map((b: any) => (
                        <span
                            key={b.component}
                            className={cn(
                                'rounded-sm px-1 font-mono text-2xs',
                                b.created
                                    ? 'bg-warning/16 text-warning-foreground'
                                    : 'bg-foreground/6 text-muted-foreground'
                            )}
                            title={b.created ? 'Created in this project' : 'An existing component'}
                        >
                            {b.component}
                            {b.count > 1 ? ` ×${b.count}` : ''}
                        </span>
                    ))}
                </div>
            )}
            {r.handRolled.length > 0 && (
                <ul className="mt-2 flex flex-col gap-0.5 text-xs">
                    {r.handRolled.slice(0, 12).map((h: any, i: number) => (
                        <li key={i} className="flex min-w-0 items-baseline gap-1.5 text-muted-foreground">
                            <button
                                type="button"
                                className="shrink-0 font-mono text-2xs text-foreground/80 hover:underline"
                                onClick={() => openFileTab(h.file, h.line)}
                            >
                                {h.file.split('/').slice(-2).join('/')}:{h.line}
                            </button>
                            <span className="min-w-0 truncate">
                                {h.found} → {h.use}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}

/**
 * A phase item's owner (.plans/forge-portal-builder.md §8.4): the name as the plan writes it and, when one of the
 * chat's sub-agents does that work, its live status dot; a click opens the sub-agent. The match is the sub-agent's
 * title or brief naming the owner or the item id.
 * @param props.projectId the project
 * @param props.chatId the plan's chat (whose sub-agents count)
 * @param props.owner the item's `(owner: …)`
 * @param props.itemId the item id (P2.1)
 */
function OwnerBadge({
    projectId,
    chatId,
    owner,
    itemId,
}: {
    projectId: string;
    chatId: string;
    owner: string;
    itemId: string;
}) {
    const agents = useSubagents(projectId, chatId);
    const o = owner.trim().toLowerCase();
    const agent = [...agents]
        .reverse()
        .find(
            (a) =>
                a.title.toLowerCase() === o ||
                a.title.toLowerCase().includes(o) ||
                new RegExp(`\\b${itemId.replace(/\./g, '\\.')}\\b`).test(a.prompt)
        );
    const badge = (
        <span className="ms-auto inline-flex shrink-0 items-center gap-1 rounded-sm bg-foreground/6 px-1 text-2xs text-muted-foreground">
            {agent && <span aria-hidden className={cn('size-1.5 rounded-full', STATUS_VISUALS[agent.status].dot)} />}
            {owner}
        </span>
    );
    if (!agent) return badge;
    return (
        <Tip label={`${agent.title}: ${STATUS_VISUALS[agent.status].label}`}>
            <button
                type="button"
                className="ms-auto shrink-0 cursor-pointer"
                aria-label={`Open ${agent.title} (${STATUS_VISUALS[agent.status].label})`}
                onClick={() => openSubagentTab(agent.childChatId)}
            >
                {badge}
            </button>
        </Tip>
    );
}
