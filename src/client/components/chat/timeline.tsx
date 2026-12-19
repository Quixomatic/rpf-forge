import * as React from 'react';
import type { UIMessage } from 'ai';
import {
    ArrowRightIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    Minimize2Icon,
    RefreshCwIcon,
    RotateCcwIcon,
} from 'lucide-react';
import { ActivityShimmerOverlay } from '#src/client/components/ui/activity';
import { cn, clock, duration } from '@/lib/utils';
import { useParams } from '@tanstack/react-router';
import { Markdown } from './markdown';
import { PromptText } from './prompt-editor';
import { useComposerSkills } from './composer-menu';
import { foldPlan } from './fold';
import { AssistantMessageMeta, UserMessageMeta } from './message-meta';
import { Minimap, forwardWheel } from './minimap';
import {
    MINIMAP_TARGET_OFFSET,
    deriveMinimapItems,
    minimapCurrentIndex,
    minimapHitStrip,
    minimapPersistent,
    minimapTurnVisible,
} from './minimap-items';
import {
    ChatContext,
    PlanCard,
    ThinkingRow,
    ToolGroup,
    ToolRow,
    isReadTool,
    toolName,
    type ToolPart,
} from './work-rows';
import { AskCard } from './ask-card';
import { PlanRevisedRow, ProposedPlanCard } from './plan-card';
import { MessageAttachments, messageAttachments } from './message-attachments';
import { SubagentResultsRow, SubagentRows, isSubagentPart } from './subagents';
import { splitSteers } from '#src/shared/steers';
import { TOOLS_CHANGED_PART, toolsChangedLabel, type ToolsChangedData } from '#src/shared/tools-changed';
import { parseBuildMessage } from '@quixomatic/rpf-core/build-message.ts';

/**
 * The chat timeline (design §3.4): centered at 46rem; user messages in a tinted bubble on the right; assistant text
 * as markdown; tool calls as work rows, consecutive reads folded; a "Working for 0:42" row while a run is active.
 */

type Meta = {
    createdAt?: string;
    finishedAt?: string;
    usage?: { input: number; output: number };
    error?: string;
    /** A steer split out of a Claude turn (shared/steers.ts): part of the turn before it. */
    steer?: boolean;
};
export type ForgeMessage = UIMessage<Meta>;

/** One rendered block of an assistant message. */
export type Block =
    | { kind: 'text'; key: string; text: string }
    | { kind: 'reasoning'; key: string; text: string; live: boolean }
    | { kind: 'tool'; key: string; part: ToolPart }
    | { kind: 'group'; key: string; parts: ToolPart[] }
    /** Consecutive sub-agent launches: one lifecycle row, or the reference app's V2SubagentGroup. */
    | { kind: 'subagents'; key: string; parts: ToolPart[] }
    /** The Claude session restarted at this turn because the agent's tools changed (shared/tools-changed.ts). */
    | { kind: 'restart'; key: string; data: ToolsChangedData };

/**
 * Turns an assistant message's parts into blocks: text, reasoning, tool rows, and groups of consecutive reads.
 * @param m the message
 * @param streaming whether this message is still being generated (the last reasoning part is live)
 */
export function blocks(m: ForgeMessage, streaming: boolean): Block[] {
    const out: Block[] = [];
    let group: ToolPart[] = [];
    const flush = () => {
        if (!group.length) return;
        if (group.length === 1) out.push({ kind: 'tool', key: group[0]!.toolCallId, part: group[0]! });
        else out.push({ kind: 'group', key: group[0]!.toolCallId, parts: group });
        group = [];
    };
    m.parts.forEach((p: any, i) => {
        if (typeof p.type === 'string' && p.type.startsWith('tool-')) {
            const tp = p as ToolPart;
            // Sub-agent launches started together share one group row.
            if (isSubagentPart(tp)) {
                flush();
                const prev = out[out.length - 1];
                if (prev?.kind === 'subagents') prev.parts.push(tp);
                else out.push({ kind: 'subagents', key: tp.toolCallId, parts: [tp] });
                return;
            }
            // Pending approvals never fold: the row must stay visible with its buttons.
            if (isReadTool(tp) && tp.state !== 'approval-requested') {
                group.push(tp);
                return;
            }
            flush();
            out.push({ kind: 'tool', key: tp.toolCallId, part: tp });
            return;
        }
        if (p.type === 'text') {
            if (!p.text.trim()) return;
            flush();
            out.push({ kind: 'text', key: `t${i}`, text: p.text });
        } else if (p.type === 'reasoning') {
            if (!p.text.trim()) return;
            flush();
            out.push({ kind: 'reasoning', key: `r${i}`, text: p.text, live: streaming && p.state === 'streaming' });
        } else if (p.type === TOOLS_CHANGED_PART && p.data) {
            flush();
            out.push({ kind: 'restart', key: `s${i}`, data: p.data as ToolsChangedData });
        }
    });
    flush();
    return out;
}

/** The user's message bubble with its hover bar (time, Edit from here, Copy). */
function UserMessage({ m, busy }: { m: ForgeMessage; busy: boolean }) {
    const { onRewind } = React.useContext(ChatContext);
    // Text parts only: file parts (attachments) would otherwise add blank lines.
    const text = (m.parts as any[])
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('\n');
    // File links and `$skill` names show as the composer's chips.
    const { projectId } = useParams({ strict: false }) as { projectId?: string };
    const skills = useComposerSkills(projectId);
    const skillMap = React.useMemo(
        () => new Map((skills.data || []).map((s) => [s.name, s.description] as const)),
        [skills.data]
    );
    // A build message (Approve and build, Build phase N, auto-continue) carries the whole plan: the bubble shows its first line and
    // folds the plan, which the card above already shows (Forge's deviation: the reference app shows the text raw).
    const build = parseBuildMessage(text);
    const [planOpen, setPlanOpen] = React.useState(false);
    // Attachments show above the bubble (T3's user message media); a message of only attachments has no bubble.
    const attachments = messageAttachments(m.parts as any[]);
    // A wake turn (finished sub-agents' reports, sent by Forge): a system row, not the user's words.
    if (text.startsWith('<subagent_results>')) return <SubagentResultsRow text={text} />;
    return (
        <div className="group flex flex-col items-end gap-1 pb-4" data-timeline-message={m.id}>
            {projectId && attachments.length > 0 && <MessageAttachments items={attachments} projectId={projectId} />}
            <div
                hidden={!text.trim() && attachments.length > 0}
                className="max-w-[80%] rounded-2xl bg-message p-3 text-sm leading-relaxed break-words whitespace-pre-wrap text-message-foreground ring-1 ring-[var(--bubble-ring)] ring-inset"
            >
                {build ? (
                    <>
                        {build.line.replace(/:$/, '')}
                        <button
                            type="button"
                            onClick={() => setPlanOpen(!planOpen)}
                            className="ms-1.5 inline-flex items-center gap-0.5 text-xs text-muted-foreground hover:text-foreground"
                        >
                            {planOpen ? 'Hide the plan' : 'Show the plan'}
                            {planOpen ? (
                                <ChevronDownIcon className="size-3" />
                            ) : (
                                <ChevronRightIcon className="size-3" />
                            )}
                        </button>
                        {planOpen && <div className="mt-2 text-xs opacity-80">{build.plan}</div>}
                    </>
                ) : (
                    <PromptText text={text} skills={skillMap} />
                )}
            </div>
            {/* A steer belongs to the turn before it: no rewind to it on its own. */}
            <UserMessageMeta
                at={m.metadata?.createdAt}
                text={text}
                busy={busy}
                onRevert={m.metadata?.steer ? undefined : () => onRewind(m.id)}
            />
        </div>
    );
}

/** "2m 14s", "45s", "1h 3m" for a turn's duration. */
export function formatDuration(ms: number): string {
    const s = Math.max(1, Math.round(ms / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${s % 60}s`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * The fold over a finished turn's work: "Worked for 2m 14s ›". Everything but the turn's final text sits under it,
 * collapsed by default, as in the reference timeline.
 */
function TurnFold({
    label,
    at,
    open,
    onToggle,
    onUndo,
    usage,
}: {
    label: string;
    at?: string;
    open: boolean;
    onToggle: () => void;
    onUndo?: () => void;
    /** The turn's tokens and cost, shown on hover (design §3.5: usage per turn in its footer). */
    usage?: { input: number; output: number; cachedInput?: number; cost?: number | null };
}) {
    const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
    return (
        <div className="group/timeline-row border-b border-border/60 pt-1 pe-0.5 pb-2">
            <div className="relative flex items-center gap-1">
                <button
                    type="button"
                    aria-expanded={open}
                    onClick={onToggle}
                    className="flex cursor-pointer items-center gap-1 rounded-md px-1 text-sm leading-relaxed text-muted-foreground tabular-nums transition-colors select-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset"
                >
                    <span>{label}</span>
                    <Chevron className="size-3.5" />
                </button>
                {onUndo && (
                    <button
                        onClick={onUndo}
                        className="ms-auto inline-flex items-center gap-1 rounded-md px-1 text-xs text-muted-foreground opacity-0 transition-opacity group-hover/timeline-row:opacity-100 hover:text-foreground"
                    >
                        <RotateCcwIcon className="size-3" /> Undo turn
                    </button>
                )}
                {usage && (
                    <span
                        className={cn(
                            'text-xs text-muted-foreground tabular-nums opacity-0 transition-opacity group-hover/timeline-row:opacity-100',
                            !onUndo && 'ms-auto'
                        )}
                    >
                        {fmtTokens(usage.input)} in
                        {usage.cachedInput ? ` (${fmtTokens(usage.cachedInput)} cached)` : ''} ·{' '}
                        {fmtTokens(usage.output)} out
                        {typeof usage.cost === 'number' ? ` · ${fmtUsd(usage.cost)}` : ''}
                    </span>
                )}
                {at && (
                    <span
                        className={cn(
                            'text-xs text-muted-foreground tabular-nums opacity-0 transition-opacity group-hover/timeline-row:opacity-100',
                            !onUndo && !usage && 'ms-auto'
                        )}
                    >
                        {clock(at)}
                    </span>
                )}
            </div>
        </div>
    );
}

/** An assistant message: its blocks in order; once finished, its work folds under "Worked for …". */
function AssistantMessage({
    m,
    streaming,
    onApprove,
    turnId,
    terminal,
}: {
    m: ForgeMessage;
    turnId?: string;
    streaming: boolean;
    /** The turn's final reply with its run done: it gets the reply bar (Copy and the time). */
    terminal: boolean;
    onApprove: (approvalId: string, approved: boolean, always?: boolean) => void;
}) {
    const [open, setOpen] = React.useState(false);
    const { onUndoTurn, plans, projectId, onBuild, busy } = React.useContext(ChatContext);
    const list = blocks(m, streaming);
    // Plans this turn wrote: the card sits under the newest turn that touched a plan; older turns (and a superseded
    // plan's place) keep a one-line row (.plans/forge-portal-builder.md §6.4).
    const planViews =
        turnId && plans?.length
            ? plans
                  .filter((p) => p.turns.includes(turnId))
                  .map((p) =>
                      p.turns[p.turns.length - 1] === turnId && p.status !== 'superseded' && !streaming ? (
                          <ProposedPlanCard
                              key={p.id}
                              plan={p}
                              projectId={projectId}
                              busy={!!busy}
                              onBuild={(r) => onBuild?.(r)}
                          />
                      ) : (
                          <PlanRevisedRow key={p.id} plan={p} written={p.turns[0] === turnId} />
                      )
                  )
            : null;
    const hasEdits = (m.parts as any[]).some(
        (p) => ['tool-edit_file', 'tool-write_file', 'tool-delete_path'].includes(p.type) && p.output?.editId
    );
    const at = m.metadata?.createdAt;
    const hidden = foldPlan(list, { streaming, finished: !!m.metadata?.finishedAt });
    const planPart = [...(m.parts as any[])]
        .reverse()
        .find((p) => p.type === 'tool-workspace_push' && p.state === 'output-available') as ToolPart | undefined;
    const createdAt = m.metadata?.createdAt;
    const finishedAt = m.metadata?.finishedAt;
    const label =
        createdAt && finishedAt
            ? `Worked for ${formatDuration(Date.parse(finishedAt) - Date.parse(createdAt))}`
            : createdAt
              ? 'You stopped this response'
              : 'Worked';

    // The reply bar (the reference timeline's assistant meta): under the turn's last text, revealed on hover; when tool
    // rows of the turn follow that text, below them and always visible.
    const status: 'stopped' | 'failed' | null = m.metadata?.error
        ? 'failed'
        : createdAt && !finishedAt && !streaming
          ? 'stopped'
          : null;
    const replyText = list
        .filter((b) => b.kind === 'text')
        .map((b) => (b as { text: string }).text)
        .join('\n\n');
    const shown = hidden ? list.filter((_, i) => open || !hidden.has(i)) : list;
    const lastText = [...shown].reverse().find((b) => b.kind === 'text');
    const trailing = !!lastText && shown.indexOf(lastText) < shown.length - 1;
    const meta = terminal && (replyText.trim() || status) ? { at: finishedAt || createdAt, text: replyText } : null;

    const render = (b: Block) => {
        switch (b.kind) {
            case 'text':
                if (meta && b === lastText && !trailing)
                    return (
                        <div key={b.key} className="group/assistant relative min-w-0 px-1 py-0.5 pb-2">
                            <Markdown text={b.text} />
                            <AssistantMessageMeta className="mt-1.5" at={meta.at} text={meta.text} status={status} />
                        </div>
                    );
                return (
                    <div key={b.key} className="px-1 py-0.5 pb-2">
                        <Markdown text={b.text} />
                    </div>
                );
            case 'reasoning':
                return <ThinkingRow key={b.key} text={b.text} live={b.live} />;
            case 'tool':
                if (toolName(b.part) === 'ask') return <AskCard key={b.key} part={b.part} />;
                return (
                    <ToolRow
                        key={b.key}
                        part={b.part}
                        at={at}
                        onApprove={(ok, always) => b.part.approval && onApprove(b.part.approval.id, ok, always)}
                    />
                );
            case 'group':
                return <ToolGroup key={b.key} parts={b.parts} at={at} />;
            case 'subagents':
                return <SubagentRows key={b.key} parts={b.parts} />;
            case 'restart':
                return <ToolsChangedRow key={b.key} data={b.data} />;
        }
    };

    // Below trailing tool rows (or when the turn has no text at all), the bar has no row to hover: always visible.
    const trailingMeta =
        meta && (trailing || !lastText) ? (
            <div className="px-1">
                <AssistantMessageMeta className="mt-0.5" at={meta.at} text={meta.text} status={status} alwaysVisible />
            </div>
        ) : null;
    // A stored failure on a turn with no reply text (the live stream's error box is gone after a reload): say why,
    // instead of an empty bubble with only a Failed badge.
    const storedError =
        terminal && status === 'failed' && !replyText.trim() ? (
            <div className="mx-1 mb-1 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-sm text-destructive-foreground">
                {m.metadata?.error}
            </div>
        ) : null;
    if (!hidden)
        return (
            <div className="flex flex-col pb-4" data-timeline-message={m.id}>
                {list.map(render)}
                {planViews}
                {storedError}
                {trailingMeta}
            </div>
        );
    return (
        <div className="flex flex-col pb-4" data-timeline-message={m.id}>
            <TurnFold
                label={label}
                at={at}
                open={open}
                onToggle={() => setOpen(!open)}
                onUndo={hasEdits && turnId ? () => onUndoTurn(turnId) : undefined}
                usage={m.metadata?.usage}
            />
            <div className="pt-2">
                {list.filter((_, i) => open || !hidden.has(i)).map(render)}
                {/* A push plan stays in view under a folded turn (as the reference UI's proposed-plan card does). */}
                {!open && planPart && <PlanCard part={planPart} />}
                {planViews}
                {storedError}
                {trailingMeta}
            </div>
        </div>
    );
}

/**
 * Plans approved into this chat from another one ("Approve and build in a new chat"): no turn of this chat wrote
 * them, so their card leads the timeline.
 */
function HandedPlans() {
    const { plans, projectId, onBuild, busy } = React.useContext(ChatContext);
    const handed = (plans || []).filter((p) => p.turns.length === 0 && p.status !== 'superseded');
    if (!handed.length) return null;
    return (
        <div className="pb-4">
            {handed.map((p) => (
                <ProposedPlanCard
                    key={p.id}
                    plan={p}
                    projectId={projectId}
                    busy={!!busy}
                    onBuild={(r) => onBuild?.(r)}
                />
            ))}
        </div>
    );
}

/** "Working for 0:42" (plain; only compaction shimmers), while a run is active. */
function WorkingRow({ since }: { since: number }) {
    const [now, setNow] = React.useState(Date.now());
    React.useEffect(() => {
        const t = setInterval(() => setNow(Date.now()), 500);
        return () => clearInterval(t);
    }, []);
    return (
        <div className="border-b border-border/60 pt-1 pb-2">
            <div className="flex h-6 min-w-0 items-baseline gap-2 px-1 text-sm leading-relaxed text-muted-foreground tabular-nums">
                <span className="relative shrink-0 overflow-hidden whitespace-nowrap">
                    Working for {duration(now - since)}
                </span>
            </div>
        </div>
    );
}

/**
 * The scrollable timeline. It sticks to the bottom while new content streams, unless the user scrolled up.
 */
/** A compaction as the chat record keeps it (server store.ts `Compaction`). */
export interface CompactionInfo {
    upTo: string;
    summary: string;
    turns: number;
    before: number;
    after: number;
    model: { connectionId: string; model: string };
    cost: number | null;
}

/** "96k", "8.7k", "412" for token counts. */
export function fmtTokens(n: number): string {
    return n >= 1_000_000
        ? `${(n / 1_000_000).toFixed(1)}M`
        : n >= 10_000
          ? `${Math.round(n / 1000)}k`
          : n >= 1000
            ? `${(n / 1000).toFixed(1)}k`
            : String(n);
}

/**
 * The small row a turn shows when Forge restarted its Claude session because the agent's tools changed: one line,
 * and the tool names behind a toggle (on hover the names show as the row's title too).
 * @param data what changed
 */
function ToolsChangedRow({ data }: { data: ToolsChangedData }) {
    const [open, setOpen] = React.useState(false);
    const groups = (
        [
            ['Added', data.added],
            ['Changed', data.changed],
            ['Removed', data.removed],
        ] as const
    ).filter(([, names]) => names.length);
    const title = groups.map(([label, names]) => `${label}: ${names.join(', ')}`).join('\n');
    return (
        <div className="px-1 pb-2" data-tools-changed>
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground" title={title || undefined}>
                <RefreshCwIcon aria-hidden className="size-3 shrink-0" />
                <span className="min-w-0">{toolsChangedLabel(data)}</span>
                {groups.length > 0 && (
                    <button
                        onClick={() => setOpen(!open)}
                        aria-expanded={open}
                        className="shrink-0 underline-offset-4 hover:text-foreground hover:underline"
                    >
                        {open ? 'Hide tools' : 'Show tools'}
                    </button>
                )}
            </div>
            {open && (
                <div className="mt-1 ml-4.5 space-y-0.5 text-xs text-muted-foreground">
                    {groups.map(([label, names]) => (
                        <div key={label}>
                            <span className="text-foreground/80">{label}:</span> {names.join(', ')}
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

/** "$0.06", "$0.003", "<$0.001" for costs. */
export function fmtUsd(n: number): string {
    if (n === 0) return '$0.00';
    if (n < 0.001) return '<$0.001';
    return n < 0.1 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`;
}

/**
 * The compaction divider (design §3.5; the reference UI's context-compaction separator): hairlines on both sides of
 * "Compacted N earlier turns 96k → 8.7k tokens", the helper model and its cost, and "Show summary". While a compaction
 * runs, the label carries the activity shimmer.
 */
function CompactionDivider({ c, active }: { c?: CompactionInfo; active?: boolean }) {
    const [open, setOpen] = React.useState(false);
    const label = (
        <span className="flex min-w-0 items-center gap-1.5">
            <Minimize2Icon aria-hidden className="size-3 shrink-0" />
            {c ? (
                <>
                    Compacted {c.turns} earlier turn{c.turns === 1 ? '' : 's'} {fmtTokens(c.before)}
                    <ArrowRightIcon aria-hidden className="size-3" />
                    {fmtTokens(c.after)} tokens
                    <span className="opacity-80">
                        · {c.model.model}
                        {c.cost !== null ? ` · ${fmtUsd(c.cost)}` : ''}
                    </span>
                </>
            ) : (
                'Compacting earlier turns…'
            )}
        </span>
    );
    return (
        <div className="py-1">
            <div
                role="separator"
                aria-label={c ? `Compacted ${c.turns} earlier turns` : 'Compacting'}
                className="flex w-full items-center gap-3 py-1 text-xs text-muted-foreground"
            >
                <span className="h-px flex-1 bg-border/70" />
                <span className="relative min-w-0 overflow-hidden">
                    {label}
                    {active && <ActivityShimmerOverlay>{label}</ActivityShimmerOverlay>}
                </span>
                {c && (
                    <button
                        onClick={() => setOpen(!open)}
                        className="shrink-0 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                    >
                        {open ? 'Hide summary' : 'Show summary'}
                    </button>
                )}
                <span className="h-px flex-1 bg-border/70" />
            </div>
            {open && c && (
                <div className="mx-auto mt-1 mb-2 max-w-[40rem] rounded-lg border bg-muted/40 px-3 py-2">
                    <Markdown text={c.summary} />
                </div>
            )}
        </div>
    );
}

export function Timeline({
    messages: stored,
    running,
    runStarted,
    onApprove,
    error,
    compactions = [],
    compacting,
    miniPlayerInsets,
}: {
    messages: ForgeMessage[];
    running: boolean;
    runStarted: number;
    onApprove: (approvalId: string, approved: boolean, always?: boolean) => void;
    error?: string;
    /** The chat's compactions: a divider follows each one's last summarized message. */
    compactions?: CompactionInfo[];
    /** A compaction is running (a live divider at the end). */
    compacting?: boolean;
    /**
     * The padding the floating agent preview asks for (px; 0: the usual): on the right, moving the column clear of
     * it, and at the end, so the last rows scroll clear of a player covering the column.
     */
    miniPlayerInsets?: { end: number; bottom: number };
}) {
    // A Claude turn's steers show as user messages where they were sent, the turn split around them.
    const messages = React.useMemo(() => splitSteers(stored), [stored]);
    const ref = React.useRef<HTMLDivElement>(null);
    const stick = React.useRef(true);
    // Until this time, scroll events come from a minimap jump (a smooth scroll that starts near the bottom), so they
    // must not re-arm sticking to the end.
    const jumpUntil = React.useRef(0);
    React.useLayoutEffect(() => {
        const el = ref.current;
        if (el && stick.current) el.scrollTop = el.scrollHeight;
    });
    const last = messages[messages.length - 1];
    const mm = useMinimap(ref, messages);
    return (
        <div className="@container/chat relative flex min-h-0 flex-1 flex-col">
            <div
                ref={ref}
                onScroll={(e) => {
                    const el = e.currentTarget;
                    if (Date.now() > jumpUntil.current)
                        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
                    mm.schedule();
                }}
                className="fade-top min-h-0 flex-1 overflow-y-auto px-3 @min-[34rem]/chat:px-12"
                style={miniPlayerInsets?.end ? { paddingRight: miniPlayerInsets.end } : undefined}
            >
                <div
                    className="mx-auto w-full max-w-[var(--chat-max)] pt-4 pb-6"
                    style={miniPlayerInsets?.bottom ? { paddingBottom: miniPlayerInsets.bottom } : undefined}
                    data-timeline-root
                >
                    <HandedPlans />
                    {messages.map((m, i) => (
                        <React.Fragment key={m.id}>
                            {m.role === 'user' ? (
                                <UserMessage m={m} busy={running} />
                            ) : (
                                <AssistantMessage
                                    m={m}
                                    streaming={running && m === last}
                                    terminal={
                                        !(running && m === last) &&
                                        (i === messages.length - 1 || messages[i + 1]?.role === 'user')
                                    }
                                    onApprove={onApprove}
                                    turnId={
                                        [...messages.slice(0, i)]
                                            .reverse()
                                            .find((x) => x.role === 'user' && !x.metadata?.steer)?.id
                                    }
                                />
                            )}
                            {compactions
                                .filter((c) => c.upTo === m.id)
                                .map((c) => (
                                    <CompactionDivider key={`c${c.upTo}`} c={c} />
                                ))}
                        </React.Fragment>
                    ))}
                    {compacting && <CompactionDivider active />}
                    {running && <WorkingRow since={runStarted} />}
                    {error && (
                        <div
                            className={cn(
                                'mt-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-sm text-destructive-foreground'
                            )}
                        >
                            {error}
                        </div>
                    )}
                </div>
            </div>
            <Minimap
                items={mm.items}
                persistent={mm.persistent}
                hitStrip={mm.hitStrip}
                currentIndex={mm.current}
                atEnd={mm.atEnd}
                stripMap={mm.stripMap}
                onWheel={(e) => ref.current && forwardWheel(e, ref.current)}
                onSelect={(item) => {
                    stick.current = false;
                    jumpUntil.current = Date.now() + 1000;
                    mm.select(item.id);
                }}
            />
        </div>
    );
}

/**
 * The minimap's view of the timeline: its items, which turns are in view (written straight onto the strips, so
 * scrolling doesn't re-render the rail), the turn being read, whether the bottom is reached, and the gutter the rail
 * sits in. Measures message rows by their `data-timeline-message` attribute; refreshes once per frame on scroll,
 * on resize and when the messages change.
 * @param ref the timeline's scroll container
 * @param messages the chat's messages
 */
function useMinimap(ref: React.RefObject<HTMLDivElement | null>, messages: ForgeMessage[]) {
    const items = React.useMemo(() => deriveMinimapItems(messages as any), [messages]);
    const [stripMap] = React.useState(() => new Map<string, HTMLSpanElement>());
    const [current, setCurrent] = React.useState<number | null>(null);
    const [atEnd, setAtEnd] = React.useState(false);
    const [gutter, setGutter] = React.useState(0);
    const frame = React.useRef<number | null>(null);
    const itemsRef = React.useRef(items);
    itemsRef.current = items;

    const refresh = React.useCallback(() => {
        const el = ref.current;
        if (!el) return;
        const lane = el.querySelector<HTMLElement>('[data-timeline-root]');
        const box = el.getBoundingClientRect();
        if (lane) setGutter(Math.floor(lane.getBoundingClientRect().left - box.left));
        const list = itemsRef.current;
        if (!list.length) return;
        const rows = [...el.querySelectorAll<HTMLElement>('[data-timeline-message]')];
        /** Message indices overlapping the viewport, inset from the top by `inset` px. */
        const range = (inset: number) => {
            let start: number | null = null;
            let end: number | null = null;
            rows.forEach((row, i) => {
                const r = row.getBoundingClientRect();
                if (r.top < box.bottom && r.bottom > box.top + inset) {
                    start ??= i;
                    end = i;
                }
            });
            return { start, end };
        };
        const index = new Map(rows.map((row, i) => [row.dataset.timelineMessage, i]));
        const starts = list.map((item) => index.get(item.id) ?? item.rowIndex);
        const visible = range(0);
        // Strips shared by several turns are lit when any of them is in view.
        const lit = new Map<HTMLSpanElement, boolean>();
        list.forEach((item, i) => {
            const strip = stripMap.get(item.id);
            if (!strip) return;
            const on = minimapTurnVisible(starts[i]!, starts[i + 1], visible.start, visible.end);
            lit.set(strip, on || lit.get(strip) === true);
        });
        for (const [strip, on] of lit) if (strip.dataset.inView !== String(on)) strip.dataset.inView = String(on);
        // Rows ending inside the offset a jump leaves above its target don't count, or Next would retarget them.
        const reading = range(MINIMAP_TARGET_OFFSET + 1);
        const next = minimapCurrentIndex({ visibleStart: reading.start, visibleEnd: reading.end, rowIndices: starts });
        setCurrent((c) => (c === next ? c : next));
        setAtEnd(el.scrollHeight - el.scrollTop - el.clientHeight <= 1);
    }, [ref, stripMap]);

    const schedule = React.useCallback(() => {
        if (frame.current !== null) return;
        frame.current = requestAnimationFrame(() => {
            frame.current = null;
            refresh();
        });
    }, [refresh]);

    React.useEffect(() => {
        schedule();
    }, [messages, schedule]);
    React.useEffect(() => {
        const el = ref.current;
        if (!el) return;
        const ro = new ResizeObserver(schedule);
        ro.observe(el);
        const lane = el.querySelector('[data-timeline-root]');
        if (lane) ro.observe(lane);
        return () => {
            ro.disconnect();
            if (frame.current !== null) cancelAnimationFrame(frame.current);
        };
    }, [ref, schedule]);

    /** Scrolls a user message to just below the top of the timeline (smoothly, unless reduced motion). */
    const select = (id: string) => {
        const el = ref.current;
        const row = el?.querySelector<HTMLElement>(`[data-timeline-message="${CSS.escape(id)}"]`);
        if (!el || !row) return;
        const top =
            row.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - MINIMAP_TARGET_OFFSET;
        el.scrollTo({
            top,
            behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
        });
    };

    return {
        items,
        stripMap,
        current,
        atEnd,
        persistent: minimapPersistent(gutter),
        hitStrip: minimapHitStrip(gutter),
        schedule,
        select,
    };
}
