import * as React from 'react';
import {
    BrainIcon,
    ChevronRightIcon,
    EyeIcon,
    FolderOpenIcon,
    PencilLineIcon,
    SearchIcon,
    ShieldIcon,
    SquarePenIcon,
    Trash2Icon,
    WrenchIcon,
    XIcon,
    type LucideIcon,
} from 'lucide-react';
import { cn, clock } from '@/lib/utils';

/**
 * Work rows (design §3.5): one line per tool call (icon, label, trailing timestamp, a chevron when expandable), no
 * boxes; expanding shows the details under the row. Consecutive reads and searches fold into one group row.
 */

/** A tool part as the AI SDK UI stream delivers it (`tool-<name>` parts). */
export interface ToolPart {
    type: string;
    toolCallId: string;
    state:
        | 'input-streaming'
        | 'input-available'
        | 'approval-requested'
        | 'approval-responded'
        | 'output-available'
        | 'output-error'
        | 'output-denied';
    input?: any;
    output?: any;
    errorText?: string;
    approval?: { id: string; approved?: boolean; reason?: string };
}

/** The tool name of a tool part (`tool-read_file` → `read_file`). */
export const toolName = (p: ToolPart) => p.type.replace(/^tool-/, '');

/** Tools whose rows fold together into one "Read 3 files, searched 2" group. */
const READ_TOOLS = new Set(['read_file', 'list_dir', 'glob', 'grep']);
export const isReadTool = (p: ToolPart) => READ_TOOLS.has(toolName(p));

interface RowView {
    icon: LucideIcon;
    label: React.ReactNode;
    /** Short trailing detail (counts). */
    meta?: React.ReactNode;
    /** +/− diff stat. */
    stat?: { added: number; removed: number };
}

/** How one tool call reads in the timeline. */
export function describe(p: ToolPart): RowView {
    const i = p.input || {};
    const o = p.output || {};
    const running = p.state === 'input-streaming' || p.state === 'input-available';
    const path = (s: unknown) => <span className="font-mono text-[12.5px]">{String(s ?? '')}</span>;
    switch (toolName(p)) {
        case 'read_file':
            return {
                icon: EyeIcon,
                label: (
                    <>
                        {running ? 'Reading' : 'Read'} {path(i.path)}
                    </>
                ),
                meta: o.totalLines ? `${o.totalLines} lines` : o.error,
            };
        case 'list_dir':
            return {
                icon: FolderOpenIcon,
                label: (
                    <>
                        {running ? 'Listing' : 'Listed'} {path(i.path || '.')}
                    </>
                ),
                meta: o.entries ? `${o.entries.length} entries` : o.error,
            };
        case 'glob':
            return {
                icon: SearchIcon,
                label: <>Found files {path(i.pattern)}</>,
                meta: o.files ? `${o.files.length} files` : undefined,
            };
        case 'grep':
            return {
                icon: SearchIcon,
                label: <>Searched “{i.pattern}”</>,
                meta: o.matches ? `${o.matches.length} matches in ${o.files} files` : o.error,
            };
        case 'write_file':
            return {
                icon: SquarePenIcon,
                label: (
                    <>
                        {running ? 'Writing' : o.created ? 'Created' : 'Wrote'} {path(i.path)}
                    </>
                ),
                stat: o.added !== undefined ? { added: o.added, removed: o.removed } : undefined,
            };
        case 'edit_file':
            return {
                icon: SquarePenIcon,
                label: (
                    <>
                        {running ? 'Editing' : o.error ? 'Edit' : 'Edited'} {path(i.path)}
                    </>
                ),
                stat: o.added !== undefined ? { added: o.added, removed: o.removed } : undefined,
                meta: o.error,
            };
        case 'rename_path':
            return {
                icon: PencilLineIcon,
                label: (
                    <>
                        Renamed {path(i.from)} → {path(i.to)}
                    </>
                ),
                meta: o.error,
            };
        case 'delete_path':
            return {
                icon: Trash2Icon,
                label: (
                    <>
                        {o.deleted ? 'Deleted' : 'Delete'} {path(i.path)}
                    </>
                ),
                stat: o.removed ? { added: 0, removed: o.removed } : undefined,
                meta: p.state === 'output-denied' ? 'declined' : o.error,
            };
        default:
            return { icon: WrenchIcon, label: toolName(p).replace(/_/g, ' ') };
    }
}

/** True when a tool call ended in an error (thrown, or an `error` field in its result). */
export const failed = (p: ToolPart) => p.state === 'output-error' || !!p.output?.error;

/** The +N −M stat in diff colors. */
export function DiffStat({ added, removed }: { added: number; removed: number }) {
    return (
        <span className="font-mono text-xs tabular-nums">
            <span className="text-success-foreground">+{added}</span>{' '}
            <span className="text-destructive-foreground">−{removed}</span>
        </span>
    );
}

/** The keyboard focus ring every interactive row shares. */
const focusRing =
    'rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70';

/** Rows inside an expanded group drop their vertical padding. */
const Grouped = React.createContext(false);

/**
 * The trailing timestamp: hidden (and out of the layout) until the row is hovered or focused; it then takes label
 * space rather than moving the controls after it.
 */
function RowTime({ at }: { at?: string }) {
    if (!at) return null;
    return (
        <span
            title={new Date(at).toLocaleString()}
            className="pointer-events-none absolute me-1 shrink-0 rounded-md text-xs whitespace-nowrap text-muted-foreground tabular-nums opacity-0 group-focus-within/timeline-row:pointer-events-auto group-focus-within/timeline-row:static group-focus-within/timeline-row:opacity-100 group-hover/timeline-row:pointer-events-auto group-hover/timeline-row:static group-hover/timeline-row:opacity-100"
        >
            {clock(at)}
        </span>
    );
}

/**
 * One work-log line: a 24px icon slot aligned to the text's cap height, the label in the secondary-label color
 * (truncated), then trailing items (time, failure mark, chevron). The whole row toggles its details.
 */
function RowLine({
    icon: Icon,
    label,
    meta,
    stat,
    at,
    live,
    error,
    open,
    expandable,
    onToggle,
    children,
}: RowView & {
    at?: string;
    live?: boolean;
    error?: boolean;
    open?: boolean;
    expandable?: boolean;
    onToggle?: () => void;
    children?: React.ReactNode;
}) {
    const grouped = React.useContext(Grouped);
    return (
        <div
            onClick={expandable ? onToggle : undefined}
            className={cn(
                'group/timeline-row relative w-full min-w-0 rounded-md px-0.5 text-left transition-colors',
                grouped ? 'py-0' : 'py-0.5',
                expandable && 'cursor-pointer'
            )}
        >
            <div
                role={expandable ? 'button' : undefined}
                tabIndex={expandable ? 0 : undefined}
                aria-expanded={expandable ? !!open : undefined}
                onKeyDown={(e) => {
                    if (expandable && e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        onToggle?.();
                    }
                }}
                className={cn(
                    'flex min-h-6 min-w-0 items-center gap-1.5 text-sm leading-relaxed select-none',
                    expandable && focusRing
                )}
            >
                <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
                    <span className="relative w-6 shrink-0 leading-0">
                        <span className="inline-block size-6 overflow-hidden align-[calc(0.5cap_-_0.75rem)]">
                            <span className="flex size-full items-center justify-center">
                                <span
                                    className={cn(
                                        'flex size-4 items-center justify-center',
                                        error ? 'text-tool-error-icon/40' : 'text-icon-muted'
                                    )}
                                >
                                    <Icon className={cn('block size-4 shrink-0 stroke-2', !error && 'opacity-70')} />
                                </span>
                            </span>
                        </span>
                    </span>
                    <div className="min-w-0 flex-1 truncate text-secondary-label [&_*]:whitespace-nowrap">
                        <span className="flex min-w-0 items-baseline gap-1.5">
                            <span className={cn('min-w-0 truncate', live && 'live-tool-shine')}>{label}</span>
                            {stat && <DiffStat {...stat} />}
                            {meta && <span className="shrink-0 text-xs text-muted-foreground">{meta}</span>}
                        </span>
                    </div>
                </div>
                <RowTime at={at} />
                {error && <XIcon aria-hidden className="size-3 shrink-0 text-tool-error-icon/40" />}
                {expandable && (
                    <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden>
                        <ChevronRightIcon
                            className={cn(
                                'size-3 shrink-0 text-icon-muted opacity-70 transition-transform duration-200',
                                open && 'rotate-90'
                            )}
                        />
                    </span>
                )}
            </div>
            {children}
        </div>
    );
}

/** The raw details of a tool call: its input and (trimmed) output. */
function Details({ part }: { part: ToolPart }) {
    const out = part.errorText || (part.output !== undefined ? JSON.stringify(part.output, null, 2) : '');
    return (
        <div
            onClick={(e) => e.stopPropagation()}
            className="ms-7 flex max-h-96 cursor-auto flex-col gap-3 overflow-auto px-0.5 py-1 select-text"
        >
            <pre className="font-mono text-2xs leading-relaxed whitespace-pre-wrap text-secondary-label">
                {JSON.stringify(part.input, null, 2)}
            </pre>
            {out && (
                <pre className="max-h-64 overflow-auto font-mono text-2xs leading-relaxed whitespace-pre-wrap text-secondary-label">
                    {out.length > 6000 ? out.slice(0, 6000) + '\n…' : out}
                </pre>
            )}
        </div>
    );
}

/** One tool call row (non-grouped), with its approval line when one is pending. */
export function ToolRow({
    part,
    at,
    onApprove,
}: {
    part: ToolPart;
    at?: string;
    onApprove?: (approved: boolean) => void;
}) {
    const [open, setOpen] = React.useState(false);
    const view = describe(part);
    const live = part.state === 'input-streaming' || part.state === 'input-available';
    return (
        <RowLine
            {...view}
            at={at}
            live={live}
            error={failed(part)}
            open={open}
            expandable
            onToggle={() => setOpen(!open)}
        >
            {part.state === 'approval-requested' && (
                <div className="ms-7.5 flex flex-col gap-1 pb-1 text-xs">
                    <div className="flex items-center gap-1.5">
                        <ShieldIcon className="size-3 text-warning-foreground" />
                        <span className="text-warning-foreground">Waiting for approval</span>
                        <span className="text-muted-foreground">·</span>
                        <button
                            className="text-muted-foreground hover:text-foreground"
                            onClick={() => onApprove?.(false)}
                        >
                            Decline
                        </button>
                        <span className="text-muted-foreground">·</span>
                        <button
                            className="font-medium text-foreground hover:underline"
                            onClick={() => onApprove?.(true)}
                        >
                            Approve
                        </button>
                    </div>
                </div>
            )}
            {open && <Details part={part} />}
        </RowLine>
    );
}

/** A folded group of consecutive reads and searches. */
export function ToolGroup({ parts, at }: { parts: ToolPart[]; at?: string }) {
    const [open, setOpen] = React.useState(false);
    const n = (names: string[]) => parts.filter((p) => names.includes(toolName(p))).length;
    const reads = n(['read_file']);
    const lists = n(['list_dir']);
    const searches = n(['grep', 'glob']);
    const bits = [
        reads && `Read ${reads} file${reads > 1 ? 's' : ''}`,
        lists && `listed ${lists} folder${lists > 1 ? 's' : ''}`,
        searches && `searched ${searches} pattern${searches > 1 ? 's' : ''}`,
    ].filter(Boolean) as string[];
    const label = bits.join(', ').replace(/^./, (c) => c.toUpperCase());
    const live = parts.some((p) => p.state === 'input-streaming' || p.state === 'input-available');
    return (
        <RowLine
            icon={EyeIcon}
            label={label}
            at={at}
            live={live}
            error={parts.some(failed)}
            open={open}
            expandable
            onToggle={() => setOpen(!open)}
        >
            {open && (
                <div className="flex flex-col pb-1 ps-7" onClick={(e) => e.stopPropagation()}>
                    <Grouped.Provider value={true}>
                        {parts.map((p) => (
                            <ToolRow key={p.toolCallId} part={p} />
                        ))}
                    </Grouped.Provider>
                </div>
            )}
        </RowLine>
    );
}

/** The thinking row: live "Thinking" with a shimmer, then "Thought for Ns", expandable to the reasoning text. */
export function ThinkingRow({ text, live, seconds }: { text: string; live: boolean; seconds?: number }) {
    const [open, setOpen] = React.useState(false);
    const label = live ? 'Thinking' : seconds ? `Thought for ${seconds}s` : 'Thought';
    // The collapsed row previews the reasoning's latest line.
    const preview = text.trim().split('\n').filter(Boolean).pop()?.slice(0, 160) || '';
    return (
        <RowLine
            icon={BrainIcon}
            label={
                <>
                    {label}
                    {!open && preview && <span className="text-muted-foreground"> · {preview}</span>}
                </>
            }
            live={live}
            expandable={!!text}
            open={open}
            onToggle={() => setOpen(!open)}
        >
            {open && (
                <div
                    onClick={(e) => e.stopPropagation()}
                    className="ms-7 flex max-h-96 cursor-auto flex-col overflow-auto px-0.5 py-1 text-sm leading-relaxed whitespace-pre-wrap text-secondary-label select-text"
                >
                    {text}
                </div>
            )}
        </RowLine>
    );
}
