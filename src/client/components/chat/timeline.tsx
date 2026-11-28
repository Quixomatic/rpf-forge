import * as React from 'react';
import type { UIMessage } from 'ai';
import {
    ArrowRightIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    CopyIcon,
    Minimize2Icon,
    RotateCcwIcon,
} from 'lucide-react';
import { ActivityShimmerOverlay } from '../ui/activity';
import { cn, clock, duration } from '@/lib/utils';
import { Markdown } from './markdown';
import {
    AskCard,
    ChatContext,
    PlanCard,
    ThinkingRow,
    ToolGroup,
    ToolRow,
    isReadTool,
    toolName,
    type ToolPart,
} from './work-rows';

/**
 * The chat timeline (design §3.4): centered at 46rem; user messages in a tinted bubble on the right; assistant text
 * as markdown; tool calls as work rows, consecutive reads folded; a "Working for 0:42" row while a run is active.
 */

type Meta = { createdAt?: string; finishedAt?: string; usage?: { input: number; output: number } };
export type ForgeMessage = UIMessage<Meta>;

/** One rendered block of an assistant message. */
type Block =
    | { kind: 'text'; key: string; text: string }
    | { kind: 'reasoning'; key: string; text: string; live: boolean }
    | { kind: 'tool'; key: string; part: ToolPart }
    | { kind: 'group'; key: string; parts: ToolPart[] };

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
        }
    });
    flush();
    return out;
}

/** The user's message bubble. */
function UserMessage({ m, canRewind }: { m: ForgeMessage; canRewind: boolean }) {
    const { onRewind } = React.useContext(ChatContext);
    const text = m.parts.map((p: any) => (p.type === 'text' ? p.text : '')).join('\n');
    return (
        <div className="group flex flex-col items-end gap-1 pb-4">
            <div className="max-w-[80%] rounded-2xl bg-message p-3 text-sm leading-relaxed whitespace-pre-wrap text-message-foreground ring-1 ring-[var(--bubble-ring)] ring-inset">
                {text}
            </div>
            <div className="flex w-full max-w-[80%] items-center justify-end gap-2 pe-1 text-xs text-muted-foreground tabular-nums opacity-0 transition-opacity duration-200 group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
                {clock(m.metadata?.createdAt)}
                <button
                    title="Copy"
                    onClick={() => navigator.clipboard.writeText(text)}
                    className="hover:text-foreground"
                >
                    <CopyIcon className="size-3" />
                </button>
                {canRewind && (
                    <button
                        title="Rewind to here: undo this turn and the ones after it, and continue from before this message"
                        onClick={() => onRewind(m.id)}
                        className="hover:text-foreground"
                    >
                        <RotateCcwIcon className="size-3" />
                    </button>
                )}
            </div>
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
}: {
    m: ForgeMessage;
    turnId?: string;
    streaming: boolean;
    onApprove: (approvalId: string, approved: boolean, always?: boolean) => void;
}) {
    const [open, setOpen] = React.useState(false);
    const { onUndoTurn } = React.useContext(ChatContext);
    const list = blocks(m, streaming);
    const hasEdits = (m.parts as any[]).some(
        (p) => ['tool-edit_file', 'tool-write_file', 'tool-delete_path'].includes(p.type) && p.output?.editId
    );
    const at = m.metadata?.createdAt;
    let lastText = -1;
    list.forEach((b, i) => {
        if (b.kind === 'text') lastText = i;
    });
    const pending = list.some(
        (b) =>
            b.kind === 'tool' &&
            (b.part.state === 'approval-requested' ||
                (toolName(b.part) === 'ask' && b.part.state === 'input-available'))
    );
    // Fold only a finished turn that did some work and ended with text (nothing waiting on the user).
    const foldable = !streaming && !pending && lastText >= 0 && list.some((b, i) => i !== lastText);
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

    const render = (b: Block) => {
        switch (b.kind) {
            case 'text':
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
        }
    };

    if (!foldable) return <div className="flex flex-col pb-4">{list.map(render)}</div>;
    return (
        <div className="flex flex-col pb-4">
            <TurnFold
                label={label}
                at={at}
                open={open}
                onToggle={() => setOpen(!open)}
                onUndo={hasEdits && turnId ? () => onUndoTurn(turnId) : undefined}
                usage={m.metadata?.usage}
            />
            <div className="pt-2">
                {open && list.filter((_, i) => i !== lastText).map(render)}
                {render(list[lastText]!)}
                {/* A push plan stays in view under a folded turn (as the reference UI's proposed-plan card does). */}
                {!open && planPart && <PlanCard part={planPart} />}
            </div>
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
    messages,
    running,
    runStarted,
    onApprove,
    error,
    compactions = [],
    compacting,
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
}) {
    const ref = React.useRef<HTMLDivElement>(null);
    const stick = React.useRef(true);
    React.useLayoutEffect(() => {
        const el = ref.current;
        if (el && stick.current) el.scrollTop = el.scrollHeight;
    });
    const last = messages[messages.length - 1];
    return (
        <div
            ref={ref}
            onScroll={(e) => {
                const el = e.currentTarget;
                stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            }}
            className="fade-top min-h-0 flex-1 overflow-y-auto px-3 sm:px-12"
        >
            <div className="mx-auto w-full max-w-[var(--chat-max)] pt-4 pb-6">
                {messages.map((m, i) => (
                    <React.Fragment key={m.id}>
                        {m.role === 'user' ? (
                            <UserMessage m={m} canRewind={!running} />
                        ) : (
                            <AssistantMessage
                                m={m}
                                streaming={running && m === last}
                                onApprove={onApprove}
                                turnId={[...messages.slice(0, i)].reverse().find((x) => x.role === 'user')?.id}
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
    );
}
