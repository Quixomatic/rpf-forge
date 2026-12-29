import * as React from 'react';
import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
    CircleAlertIcon,
    EllipsisIcon,
    FileTextIcon,
    MessageSquareTextIcon,
    PauseIcon,
    PencilIcon,
    TriangleAlertIcon,
} from 'lucide-react';
import { useTRPC, type PlanRow } from '@/lib/trpc';
import { openFileTab } from '@/lib/ui-state';
import { cn } from '@/lib/utils';
import { canCollapsePlan, collapsedPlanPreview, downloadPlan, stripDisplayedPlanMarkdown } from '@/lib/proposed-plan';
import { Button } from '#src/client/components/ui/button';
import {
    Badge,
    MenuContent,
    MenuItem,
    MenuRoot,
    MenuSeparator,
    MenuTrigger,
    Tip,
} from '#src/client/components/ui/primitives';
import { Markdown } from './markdown';

/**
 * The plan card (.plans/forge-portal-builder.md §6.4): the reference app's ProposedPlanCard
 * (apps/web/src/components/chat/ProposedPlanCard.tsx) for a plan file. Its frame, "Plan" badge, title, the collapse
 * over 900 characters / 20 lines to a 10-line preview with "Expand plan", and the menu (Copy, Download as markdown)
 * are the reference app's. Forge's deviations: it renders the file's current content (with its path and
 * "Revised 3×"), lists the plan checks' problems, and ends in Review / Edit / **Approve and build** (the menu adds
 * "Approve and build in a new chat", "Approve anyway" and "Pause after each phase"), since the file is what the user
 * reviews and a portal is built phase by phase after an explicit approval.
 */

/** What the card hands back to the chat: send this build message in this chat, or open the new chat with it. */
export type BuildRequest = { chatId: string; text: string };

/**
 * The status line's words for a plan. A stop on a finished phase reads "Paused after phase 2" (its items are all
 * ticked; what stopped it is the reason under the plan).
 * @param p the plan
 */
function statusLabel(p: PlanRow): { text: string; tone: string } {
    // An approved plan edited beyond ticks and notes: the revision waits for the person.
    if (p.revision && p.status !== 'superseded')
        return { text: 'Revised, waiting for approval', tone: 'text-warning-foreground' };
    if (p.status === 'implementing') {
        const finished = !!p.phase && p.phases.some((ph) => ph.id === p.phase && ph.done);
        return p.stopped
            ? {
                  text: p.phase ? `Paused ${finished ? 'after' : 'at'} phase ${p.phase}` : 'Paused',
                  tone: 'text-warning-foreground',
              }
            : { text: p.phase ? `Building phase ${p.phase}` : 'Building', tone: 'text-info-foreground' };
    }
    if (p.status === 'approved')
        return p.handedTo
            ? { text: 'Building in a new chat', tone: 'text-info-foreground' }
            : { text: 'Approved', tone: 'text-success-foreground' };
    if (p.status === 'completed') return { text: 'Completed', tone: 'text-success-foreground' };
    if (p.status === 'superseded') return { text: 'Superseded', tone: 'text-muted-foreground' };
    return { text: 'Draft', tone: 'text-violet-600 dark:text-violet-300/90' };
}

/**
 * The plan card under the newest turn that wrote the plan.
 * @param plan the plan (the file's current content and checks)
 * @param projectId the project
 * @param busy the chat is running (actions wait)
 * @param onBuild sends the build message the server returned (this chat or a new one)
 */
export function ProposedPlanCard({
    plan,
    projectId,
    busy,
    onBuild,
}: {
    plan: PlanRow;
    projectId: string;
    busy: boolean;
    onBuild: (r: BuildRequest) => void;
}) {
    const trpc = useTRPC();
    const [expanded, setExpanded] = React.useState(false);
    // Review and Edit open the plan in a file tab: load the file surface now, so the first click shows the file at
    // once rather than an empty pane while the editor's chunk downloads (B9 Run A: "Review didn't open the File tab").
    React.useEffect(() => {
        void import('#src/client/components/files/file-panel').catch(() => {});
    }, []);
    const [copied, setCopied] = React.useState(false);
    const approve = useMutation(trpc.plans.approve.mutationOptions());
    const build = useMutation(trpc.plans.buildPhase.mutationOptions());
    const pause = useMutation(trpc.plans.setPause.mutationOptions());
    const content = plan.content;
    const canCollapse = canCollapsePlan(content);
    const collapsed = canCollapse && !expanded;
    const shown = collapsed ? collapsedPlanPreview(content, 10) : stripDisplayedPlanMarkdown(content);
    const status = statusLabel(plan);
    const errors = plan.problems.filter((p) => p.severity === 'error');
    const warnings = plan.problems.filter((p) => p.severity === 'warning');
    const file = plan.path.split('/').pop() || 'plan.md';
    const draft = plan.status === 'draft';
    const approvedLike = plan.status === 'approved' || plan.status === 'implementing' || plan.status === 'completed';
    // A revision of a plan approved before (a finished plan written again reads as a draft with its approval kept).
    const reapprove = plan.changedSinceApproval && (approvedLike || (draft && !!plan.approvedHash));
    const canApprove = draft || reapprove;
    const pending = approve.isPending || build.isPending;

    /** Approve (optionally anyway / in a new chat), then hand the build message to the chat. */
    const doApprove = async (o: { anyway?: boolean; newChat?: boolean } = {}) => {
        try {
            const r = await approve.mutateAsync({ projectId, chatId: plan.chatId, planId: plan.id, ...o });
            // Every phase already ticked: approved and completed, nothing to send.
            if (r.done) toast.success(r.done);
            else onBuild({ chatId: r.chatId, text: r.text });
        } catch (e) {
            toast.error('Not approved', { description: (e as Error).message });
        }
    };
    /** Builds the plan's current phase now (after a pause or a stop). */
    const doBuild = async () => {
        try {
            const r = await build.mutateAsync({ projectId, chatId: plan.chatId, planId: plan.id });
            if (r.done) toast.success(r.done);
            else onBuild({ chatId: plan.chatId, text: r.text });
        } catch (e) {
            toast.error('Can’t build yet', { description: (e as Error).message });
        }
    };

    return (
        <div className="mt-1 mb-2 rounded-2xl border border-border/80 bg-card/70 p-4 sm:p-5" data-plan-card={plan.id}>
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                    <Badge>Plan</Badge>
                    <h3 className="truncate text-sm font-medium text-foreground">{plan.title}</h3>
                </div>
                <MenuRoot>
                    <MenuTrigger render={<Button aria-label="Plan actions" size="icon-xs" variant="outline" />}>
                        <EllipsisIcon aria-hidden className="size-4" />
                    </MenuTrigger>
                    <MenuContent align="end">
                        <MenuItem
                            closeOnClick={false}
                            onClick={() =>
                                void navigator.clipboard.writeText(`${content.trimEnd()}\n`).then(() => {
                                    setCopied(true);
                                    setTimeout(() => setCopied(false), 1500);
                                })
                            }
                        >
                            {copied ? 'Copied!' : 'Copy to clipboard'}
                        </MenuItem>
                        <MenuItem onClick={() => downloadPlan(file, content)}>Download as markdown</MenuItem>
                        {canApprove && (
                            <>
                                <MenuSeparator />
                                <MenuItem
                                    disabled={busy || pending || errors.length > 0}
                                    onClick={() => void doApprove({ newChat: true })}
                                >
                                    Approve and build in a new chat
                                </MenuItem>
                                {errors.length > 0 && (
                                    <MenuItem
                                        disabled={busy || pending}
                                        onClick={() => void doApprove({ anyway: true })}
                                    >
                                        Approve anyway ({errors.length} problem{errors.length === 1 ? '' : 's'})
                                    </MenuItem>
                                )}
                            </>
                        )}
                        {plan.phases.length > 1 && plan.status !== 'superseded' && plan.status !== 'completed' && (
                            <>
                                <MenuSeparator />
                                <MenuItem
                                    closeOnClick={false}
                                    onClick={() =>
                                        pause.mutate({
                                            projectId,
                                            chatId: plan.chatId,
                                            planId: plan.id,
                                            pause: !plan.pauseAfterPhase,
                                        })
                                    }
                                >
                                    <PauseIcon />
                                    <span className="flex-1">Pause after each phase</span>
                                    <Switch on={!!plan.pauseAfterPhase} />
                                </MenuItem>
                            </>
                        )}
                    </MenuContent>
                </MenuRoot>
            </div>
            <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <button
                    type="button"
                    onClick={() => openFileTab(plan.path)}
                    className="min-w-0 truncate font-mono hover:text-foreground hover:underline"
                    title="Open the plan file"
                >
                    {plan.path}
                </button>
                {plan.revisions > 0 && <span>· Revised {plan.revisions}×</span>}
                <span className={cn('font-medium', status.tone)}>· {status.text}</span>
                {reapprove && !plan.revision && (
                    <span className="inline-flex items-center gap-1 font-medium text-warning-foreground">
                        <TriangleAlertIcon className="size-3" /> Changed since approval
                    </span>
                )}
                {plan.approvedAnyway?.length ? (
                    <Tip label={plan.approvedAnyway.map((p) => p.message).join('\n')}>
                        <span className="text-warning-foreground">
                            · Approved over {plan.approvedAnyway.length} problem
                            {plan.approvedAnyway.length === 1 ? '' : 's'}
                        </span>
                    </Tip>
                ) : null}
            </div>
            {!plan.exists ? (
                <div className="mt-4 text-sm text-muted-foreground">The plan file no longer exists.</div>
            ) : (
                <div className="mt-4">
                    <div className={cn('relative', collapsed && 'max-h-104 overflow-hidden')}>
                        <Markdown text={shown} headingOffset={3} />
                        {collapsed && (
                            // The fade is the card's own visible color (card at 70% over the page): the reference
                            // app's from-card/95 is lighter than that in Forge's dark theme and showed as a band.
                            <div
                                className="pointer-events-none absolute inset-x-0 bottom-0 h-24"
                                style={{
                                    background:
                                        'linear-gradient(to top, color-mix(in srgb, var(--card) 70%, var(--background)) 5%, color-mix(in srgb, color-mix(in srgb, var(--card) 70%, var(--background)) 80%, transparent) 50%, transparent)',
                                }}
                            />
                        )}
                    </div>
                    {canCollapse && (
                        <div className="mt-4 flex justify-center">
                            <Button size="sm" variant="outline" onClick={() => setExpanded((v) => !v)}>
                                {expanded ? 'Collapse plan' : 'Expand plan'}
                            </Button>
                        </div>
                    )}
                </div>
            )}
            {plan.exists && plan.status !== 'superseded' && plan.revision && <RevisionDiff revision={plan.revision} />}
            {plan.exists && plan.status !== 'superseded' && plan.problems.length > 0 && (
                <PlanProblems errors={errors} warnings={warnings} path={plan.path} />
            )}
            {/* The header already says "Changed since approval" (with Approve again): that stop isn't repeated here. */}
            {plan.stopped &&
                plan.status === 'implementing' &&
                !(reapprove && /changed since approval/i.test(plan.stopped)) && (
                    <div className="mt-3 flex items-center gap-1.5 text-xs text-warning-foreground">
                        <CircleAlertIcon className="size-3.5 shrink-0" />
                        <span className="min-w-0">{plan.stopped}</span>
                    </div>
                )}
            {plan.exists && plan.status !== 'superseded' && (
                <div className="mt-4 flex flex-wrap items-center gap-2">
                    <Tip label="Open the plan in the File tab: select lines to comment on them">
                        <Button size="sm" variant="outline" onClick={() => openFileTab(plan.path)}>
                            <MessageSquareTextIcon /> Review
                        </Button>
                    </Tip>
                    <Tip label="Edit the plan file yourself (saves as you type)">
                        <Button size="sm" variant="ghost" onClick={() => openFileTab(plan.path)}>
                            <PencilIcon /> Edit
                        </Button>
                    </Tip>
                    <span className="ms-auto" />
                    {canApprove ? (
                        <Tip
                            label={
                                errors.length
                                    ? `Fix the ${errors.length} problem${errors.length === 1 ? '' : 's'} first (or Approve anyway in the menu)`
                                    : reapprove
                                      ? 'Approve the changed plan and go on building'
                                      : 'Approve the plan and start building phase 1'
                            }
                        >
                            {/* A disabled button doesn't get pointer events: the tooltip needs the wrapper. */}
                            <span>
                                <Button
                                    size="sm"
                                    disabled={busy || pending || errors.length > 0}
                                    onClick={() => void doApprove()}
                                >
                                    {reapprove ? 'Approve again' : 'Approve and build'}
                                </Button>
                            </span>
                        </Tip>
                    ) : plan.status === 'implementing' && plan.stopped && !plan.changedSinceApproval ? (
                        // The next unfinished phase, not the record's phase: a build that stopped after ticking
                        // its phase would otherwise offer that finished phase again.
                        <Button size="sm" disabled={busy || pending} onClick={() => void doBuild()}>
                            {plan.nextPhase ? `Build phase ${plan.nextPhase}` : 'Continue building'}
                        </Button>
                    ) : null}
                </div>
            )}
        </div>
    );
}

/** The plan checks' problems on the card: errors first, the first five, the rest counted. */
function PlanProblems({
    errors,
    warnings,
    path,
}: {
    errors: PlanRow['problems'];
    warnings: PlanRow['problems'];
    path: string;
}) {
    const all = [...errors, ...warnings];
    return (
        <div className="mt-4 rounded-lg border border-border/70 bg-background/40 px-3 py-2 text-xs">
            <div className="mb-1 font-medium text-foreground">
                {errors.length
                    ? `${errors.length} problem${errors.length === 1 ? '' : 's'} block Approve`
                    : `${warnings.length} warning${warnings.length === 1 ? '' : 's'}`}
            </div>
            <ul className="flex flex-col gap-0.5">
                {all.slice(0, 5).map((p, i) => (
                    <li key={i} className="flex min-w-0 items-start gap-1.5">
                        <span
                            className={cn(
                                'mt-1 size-1.5 shrink-0 rounded-full',
                                p.severity === 'error' ? 'bg-destructive' : 'bg-warning'
                            )}
                        />
                        <span className="min-w-0 text-muted-foreground">
                            {p.line ? (
                                <button
                                    type="button"
                                    className="me-1 font-mono text-foreground/80 hover:underline"
                                    onClick={() => openFileTab(path, p.line)}
                                >
                                    L{p.line}
                                </button>
                            ) : null}
                            {p.message}
                        </span>
                    </li>
                ))}
            </ul>
            {all.length > 5 && <div className="mt-1 text-muted-foreground">and {all.length - 5} more</div>}
        </div>
    );
}

/**
 * The quiet row an older turn shows for a plan whose card moved to a newer turn (and a superseded plan's place), as
 * the reference app keeps superseded plans as rows.
 * @param plan the plan
 * @param written this turn created the file (else it revised it)
 */
export function PlanRevisedRow({ plan, written }: { plan: PlanRow; written: boolean }) {
    const what =
        plan.status === 'superseded' && !written
            ? 'Plan superseded'
            : written
              ? plan.status === 'superseded'
                  ? 'Plan written (superseded)'
                  : 'Plan written'
              : 'Plan revised';
    return (
        <div className="flex min-h-6 items-center gap-1.5 px-0.5 py-0.5 text-sm text-secondary-label">
            <span className="flex size-6 shrink-0 items-center justify-center">
                <FileTextIcon className="size-4 text-icon-muted opacity-70" />
            </span>
            <span className="min-w-0 truncate">
                {what} ·{' '}
                <button
                    type="button"
                    onClick={() => openFileTab(plan.path)}
                    className="font-mono text-[12.5px] hover:text-foreground hover:underline"
                >
                    {plan.path}
                </button>
            </span>
        </div>
    );
}

/** A small read-only switch glyph for menu rows (the composer's Safety switches). */
function Switch({ on }: { on: boolean }) {
    return (
        <span
            aria-hidden
            className={cn(
                'relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors',
                on ? 'bg-primary' : 'bg-foreground/15'
            )}
        >
            <span
                className={cn(
                    'absolute size-3 rounded-full bg-white shadow-xs transition-transform',
                    on ? 'translate-x-3.5' : 'translate-x-0.5'
                )}
            />
        </span>
    );
}

/**
 * What a revision changed against the approved plan: one line naming the phases, and the changed lines (added in
 * green, removed in red) behind a toggle, open by default so the person sees what they are approving.
 * @param revision the plan's revision
 */
function RevisionDiff({ revision }: { revision: NonNullable<PlanRow['revision']> }) {
    const [open, setOpen] = React.useState(true);
    return (
        <div className="mt-3 rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs" data-plan-revision="">
            <div className="flex items-center gap-1.5 text-warning-foreground">
                <TriangleAlertIcon className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1">
                    Changed since approval: {revision.label}. The agent waits for Approve again.
                </span>
                <button
                    type="button"
                    className="shrink-0 text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                    onClick={() => setOpen(!open)}
                    aria-expanded={open}
                >
                    {open ? 'Hide changes' : 'Show changes'}
                </button>
            </div>
            {open && revision.lines.length > 0 && (
                <div className="mt-2 max-h-64 overflow-auto font-mono text-[11px] leading-snug" data-plan-diff="">
                    {revision.lines.map((l, i) => (
                        <div
                            key={i}
                            data-diff-line={l.kind === '+' ? 'add' : 'del'}
                            className={cn(
                                'whitespace-pre-wrap px-1',
                                l.kind === '+'
                                    ? 'bg-success/10 text-success-foreground'
                                    : 'bg-destructive/10 text-destructive line-through'
                            )}
                        >
                            {l.kind} {l.text}
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
