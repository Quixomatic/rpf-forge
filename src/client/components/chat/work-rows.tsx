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
    XIcon,
    ActivityIcon,
    BookOpenIcon,
    CameraIcon,
    Code2Icon,
    DatabaseIcon,
    DiamondIcon,
    GitCompareIcon,
    GlobeIcon,
    HammerIcon,
    HourglassIcon,
    MessageCircleQuestionIcon,
    MousePointerClickIcon,
    ScanSearchIcon,
    UploadIcon,
    TerminalIcon,
    RotateCcwIcon,
    UsersIcon,
    LayoutTemplateIcon,
    PackageSearchIcon,
    NetworkIcon,
    SigmaIcon,
    BracesIcon,
    TableIcon,
    MapPinIcon,
    ListTodoIcon,
    FileTextIcon,
    GitCompareArrowsIcon,
    ListChecksIcon,
    RecycleIcon,
    CodeXmlIcon,
    ListTreeIcon,
    type LucideIcon,
} from 'lucide-react';
import { cn, clock } from '@/lib/utils';
import { setUi } from '@/lib/ui-state';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTRPC, type PlanRow } from '@/lib/trpc';
import { approvalDetail } from '@/lib/approval-detail';
import { pushPlanWrites, type PushPlanWrites } from '@/lib/push-plan';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '#src/client/components/ui/primitives';

const DiffView = React.lazy(() => import('#src/client/components/diff-view'));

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
    approval?: { id: string; approved?: boolean; reason?: string; requestReason?: string };
    /** An output the tool is still adding to (a running command's output so far). */
    preliminary?: boolean;
}

/**
 * Whether a tool call is still running: its input is streaming or waiting for the result, or its output so far is
 * preliminary (a command streaming its output).
 * @param p the tool part
 */
export function isLive(p: ToolPart): boolean {
    return (
        p.state === 'input-streaming' ||
        p.state === 'input-available' ||
        (p.state === 'output-available' && (p.preliminary === true || p.output?.running === true))
    );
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

/** One step of the agent's working list (the reference app's todo_list step). */
export interface TodoStep {
    text: string;
    status: 'pending' | 'running' | 'completed';
}

/**
 * The steps of a todo call: BYOK's `todo { todos: [{ text, status }] }` or Claude's TodoWrite
 * `{ todos: [{ content, status: pending | in_progress | completed }] }` (the reference app's claudeTodoSteps).
 * @param input the call's input
 */
export function todoSteps(input: any): TodoStep[] {
    const list = Array.isArray(input?.todos) ? input.todos : [];
    return list.flatMap((t: any) => {
        const text = String(t?.text ?? t?.content ?? '').trim();
        if (!text) return [];
        const s = t?.status;
        return [
            {
                text,
                status:
                    s === 'completed' ? 'completed' : s === 'running' || s === 'in_progress' ? 'running' : 'pending',
            },
        ];
    });
}

/**
 * The todo row's label, as the reference app words it (session-logic.ts): "Tasks 3/7 · current step", or
 * "Tasks 7/7" when nothing is left.
 * @param steps the list
 */
export function todoLabel(steps: TodoStep[]): string {
    const done = steps.filter((s) => s.status === 'completed').length;
    const current = steps.find((s) => s.status === 'running') ?? steps.find((s) => s.status === 'pending');
    return current ? `Tasks ${done}/${steps.length} · ${current.text}` : `Tasks ${done}/${steps.length}`;
}

/** The plan check summary a plan-file write carries ("plan: 2 errors"). */
function planMeta(o: any): string | undefined {
    if (!o?.plan) return undefined;
    const { errors = 0, warnings = 0 } = o.plan;
    if (!errors && !warnings) return 'plan checks passed';
    return `plan: ${errors ? `${errors} error${errors === 1 ? '' : 's'}` : `${warnings} warning${warnings === 1 ? '' : 's'}`}`;
}

/** How one tool call reads in the timeline. */
export function describe(p: ToolPart): RowView {
    const i = p.input || {};
    const o = p.output || {};
    const running = isLive(p);
    const path = (s: unknown) => <span className="font-mono text-[12.5px]">{String(s ?? '')}</span>;
    switch (toolName(p)) {
        case 'todo':
            return { icon: ListTodoIcon, label: todoLabel(todoSteps(i)) };
        case 'propose_plan':
            return {
                icon: FileTextIcon,
                label: (
                    <>
                        {running ? 'Proposing a plan' : 'Proposed a plan'}
                        {o.path ? <> {path(o.path)}</> : null}
                    </>
                ),
                meta: o.captured ? 'saved for review' : undefined,
            };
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
                meta: planMeta(o),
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
                meta: o.error || planMeta(o),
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
        case 'shell': {
            const secs =
                typeof o.durationMs === 'number'
                    ? ` · ${(o.durationMs / 1000).toFixed(o.durationMs < 10_000 ? 1 : 0)}s`
                    : '';
            return {
                icon: TerminalIcon,
                label: (
                    <>
                        {p.state === 'approval-requested'
                            ? 'Run'
                            : running
                              ? 'Running'
                              : p.state === 'output-denied'
                                ? 'Not run:'
                                : 'Ran'}{' '}
                        <span className="font-mono text-[12.5px]">{String(i.command || '').slice(0, 120)}</span>
                    </>
                ),
                meta:
                    p.state === 'output-denied'
                        ? p.approval?.reason || 'declined'
                        : o.timedOut
                          ? 'timed out'
                          : typeof o.exitCode === 'number'
                            ? `exit ${o.exitCode}${secs}`
                            : undefined,
            };
        }
        default:
            return describeMcp(p, running);
    }
}

/** Display names and icons for rpf's MCP tools (the instance, the docs, the agent browser). */
const MCP_ICONS: Record<string, LucideIcon> = {
    dev_open: GlobeIcon,
    dev_act: MousePointerClickIcon,
    dev_screenshot: CameraIcon,
    dev_inspect: ScanSearchIcon,
    dev_snapshot: ListTreeIcon,
    dev_eval: Code2Icon,
    dev_wait_idle: HourglassIcon,
    dev_status: ActivityIcon,
    search_docs: BookOpenIcon,
    read_doc: BookOpenIcon,
    lookup_api: BookOpenIcon,
    describe_table: DatabaseIcon,
    data_find_tables: DatabaseIcon,
    data_query: TableIcon,
    data_sample: TableIcon,
    data_table_api: TableIcon,
    data_relations: NetworkIcon,
    data_stats: SigmaIcon,
    data_graphql: BracesIcon,
    find_pattern: LayoutTemplateIcon,
    show_example: LayoutTemplateIcon,
    search_catalog: PackageSearchIcon,
    list_components: PackageSearchIcon,
    where_used: MapPinIcon,
    check_component: HammerIcon,
    workspace_check: HammerIcon,
    workspace_status: GitCompareIcon,
    workspace_diff: GitCompareIcon,
    workspace_push: UploadIcon,
    ref_compare: GitCompareArrowsIcon,
    ref_facts: CodeXmlIcon,
    plan_check: ListChecksIcon,
    reuse_report: RecycleIcon,
};

/** Past tense of the agent browser's actions. */
const ACTED: Record<string, string> = {
    click: 'Clicked',
    dblclick: 'Double-clicked',
    hover: 'Hovered',
    type: 'Typed',
    press: 'Pressed',
    scroll: 'Scrolled',
    select: 'Selected',
    fill: 'Filled',
    check: 'Checked',
    uncheck: 'Unchecked',
};

/**
 * The row meta of a failed MCP call: a coded rpf error (`{"error":{"code","message"}}`, e.g. dev_act's `covered`)
 * reads as "covered: <button#save> is covered by …"; anything else is its first line.
 * @param error the call's error text
 * @returns at most 80 characters
 */
function errorMeta(error: unknown): string {
    const text = String(error);
    try {
        const e = JSON.parse(text)?.error;
        if (e && typeof e.code === 'string') return `${e.code}: ${String(e.message || '')}`.slice(0, 80);
    } catch {
        // Not JSON: plain text.
    }
    return text.split('\n')[0]!.slice(0, 80);
}

/**
 * The rows of the parity tools (.plans/forge-portal-builder.md §9): "Compared esc-home with /cases" with the result's
 * counts as meta, "Recorded C1: pass", "Read the reuse report" with the reuse share, "Read source facts of …".
 */
function describeParity(name: string, i: any, o: any, running: boolean, icon: LucideIcon): RowView {
    const r = o.result || {};
    const mono = (t: string) => <span className="font-mono text-[12.5px]">{t}</span>;
    const error = o.error ? String(o.error).split('\n')[0]!.slice(0, 80) : o.refused ? 'refused' : undefined;
    if (name === 'ref_compare') {
        const bits: string[] = [];
        if (Array.isArray(r.sourceMismatches)) bits.push(`${r.sourceMismatches.length} source`);
        if (Array.isArray(r.styleMismatches)) bits.push(`${r.styleMismatches.length} style`);
        if (r.pixels) bits.push(`${r.pixels.percent}% pixels`);
        return {
            icon,
            label: (
                <>
                    {running ? 'Comparing' : 'Compared'} {mono(String(i.ref || ''))} with {mono(`/${i.route || ''}`)}
                </>
            ),
            meta: error || (bits.length ? bits.join(' · ') : undefined),
        };
    }
    if (name === 'plan_check')
        return {
            icon,
            label: (
                <>
                    {running ? 'Recording' : 'Recorded'} {mono(String(i.item || ''))}: {String(i.status || '')}
                </>
            ),
            meta:
                error ||
                (r.gate?.blocking?.length ? `phase ${r.gate.phase} waits on ${r.gate.blocking.length}` : undefined),
        };
    if (name === 'reuse_report')
        return {
            icon,
            label: <>{running ? 'Reading the reuse report' : 'Read the reuse report'}</>,
            meta: error || (r.placements ? `${r.placements.reusePercent}% reuse` : undefined),
        };
    return {
        icon,
        label: (
            <>
                {running ? 'Reading source facts of' : 'Read source facts of'} {mono(String(i.id || ''))}
            </>
        ),
        meta: error || (r.files ? `${r.files} files` : undefined),
    };
}

/** One MCP tool call's row: an icon by tool, a label from its most telling argument. */
function describeMcp(p: ToolPart, running: boolean): RowView {
    const name = toolName(p);
    const i = p.input || {};
    const o = p.output || {};
    const icon = MCP_ICONS[name] || (name.startsWith('dev_') ? GlobeIcon : DiamondIcon);
    // The data tools name their table (the work row shows which tables were read or sampled); data_graphql's query
    // is a document, not a label.
    // The parity tools: what was compared (reference vs route) or recorded (item and status), with the result's numbers.
    if (name === 'ref_compare' || name === 'plan_check' || name === 'reuse_report' || name === 'ref_facts')
        return describeParity(name, i, o, running, icon);
    const arg = name.startsWith('data_')
        ? name === 'data_graphql'
            ? ''
            : i.table || i.query || ''
        : i.intent ||
          i.pattern ||
          i.route ||
          i.path ||
          i.query ||
          i.selector ||
          i.component ||
          i.table ||
          i.portal ||
          i.page ||
          i.key ||
          i.name ||
          '';
    const verb: Record<string, [string, string]> = {
        dev_open: ['Opening', 'Opened'],
        dev_act: ['Acting', ACTED[i.action as string] || 'Acted'],
        dev_screenshot: ['Taking a screenshot', 'Took a screenshot'],
        dev_inspect: ['Inspecting the page', 'Inspected the page'],
        dev_snapshot: ['Reading the page', 'Read the page'],
        search_docs: ['Searching the docs', 'Searched the docs'],
        find_pattern: ['Finding patterns for', 'Found patterns for'],
        show_example: ['Opening the example', 'Opened the example'],
        search_catalog: ['Searching the catalog for', 'Searched the catalog for'],
        where_used: ['Finding where it is used:', 'Found where it is used:'],
        data_find_tables: ['Finding tables', 'Found tables'],
        describe_table: ['Reading the table', 'Read the table'],
        data_relations: ['Reading relations of', 'Read relations of'],
        data_query: ['Querying', 'Queried'],
        data_sample: ['Sampling', 'Sampled'],
        data_stats: ['Counting', 'Counted'],
        data_graphql: ['Running a GraphQL query', 'Ran a GraphQL query'],
        data_table_api: ['Reading rows of', 'Read rows of'],
        workspace_push: ['Planning a push', 'Planned a push'],
    };
    const v = verb[name];
    const base = v ? (running ? v[0] : v[1]) : name.replace(/_/g, ' ');
    const label = (
        <>
            {base}
            {arg && <span className="font-mono text-[12.5px]"> {String(arg).slice(0, 80)}</span>}
        </>
    );
    const meta = o.refused
        ? 'refused'
        : o.error
          ? errorMeta(o.error)
          : p.state === 'output-denied'
            ? 'declined'
            : pageMeta(name, o.result);
    return { icon, label, meta };
}

/**
 * The short result of the page-reading tools for a row's meta: a snapshot's refs (or its delta), an act's
 * observation ("3 changes", "no change").
 * @param name the tool
 * @param r its result
 * @returns the meta text, or undefined
 */
export function pageMeta(name: string, r: any): string | undefined {
    if (!r || typeof r !== 'object') return undefined;
    if (name === 'dev_snapshot') {
        if (r.delta === 'unchanged') return 'unchanged';
        if (r.delta === 'changed') return `${r.changes} change${r.changes === 1 ? '' : 's'}`;
        const bits = [`${r.refs ?? 0} refs`];
        if (r.modal) bits.push('dialog');
        if (r.cut) bits.push('cut');
        return bits.join(' · ');
    }
    if (name === 'dev_act') {
        if (r.observe === 'unchanged') return 'no change';
        if (Array.isArray(r.observe)) {
            if (r.observe.length === 1 && /^navigated to /.test(String(r.observe[0]))) return 'navigated';
            return `${r.observe.length} change${r.observe.length === 1 ? '' : 's'}`;
        }
    }
    return undefined;
}

/**
 * The page text a row shows when expanded: a snapshot's lines, or an act's change lines.
 * @param part the tool call
 * @returns the text, or ''
 */
export function pageText(part: ToolPart): string {
    const r = part.output?.result;
    if (!r || typeof r !== 'object') return '';
    if (typeof r.snapshot === 'string') return r.snapshot || (r.delta === 'unchanged' ? 'unchanged' : '');
    if (Array.isArray(r.observe)) return r.observe.join('\n');
    return '';
}

/** A command's output under its row (the reference app's command block): the tail of the output, and a link to its live terminal. */
function CommandOutput({ part }: { part: ToolPart }) {
    const o = part.output || {};
    const live = isLive(part);
    const box = React.useRef<HTMLPreElement>(null);
    // Follows the newest output while the reader stays at the bottom (the reference app's 8px slack); scrolling up
    // stops following until they return.
    const follow = React.useRef(true);
    const text = o.output ? String(o.output).slice(-6000) : '';
    React.useLayoutEffect(() => {
        const el = box.current;
        if (el && follow.current) el.scrollTop = el.scrollHeight;
    }, [text]);
    return (
        <div onClick={(e) => e.stopPropagation()} className="ms-7 mt-0.5 mb-1.5 flex cursor-auto flex-col gap-1.5">
            {text ? (
                <pre
                    ref={box}
                    onScroll={(e) => {
                        const el = e.currentTarget;
                        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 8;
                    }}
                    className="max-h-80 overflow-auto rounded-lg border bg-muted px-3 py-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap text-muted-foreground select-text"
                >
                    {o.truncated || String(o.output).length > 6000 ? (
                        <span className="block italic">Earlier output not shown</span>
                    ) : null}
                    {text}
                </pre>
            ) : live ? null : part.state === 'output-available' && !o.error ? (
                <div className="text-xs text-muted-foreground italic">No output.</div>
            ) : null}
            {o.sessionId && (
                <button
                    className="self-start text-xs text-muted-foreground hover:text-foreground hover:underline"
                    onClick={() => setUi({ drawerOpen: true, activeTerminal: o.sessionId })}
                >
                    Open in terminal
                </button>
            )}
        </div>
    );
}

/**
 * The agent's push plan (design §3.5): a card with the plan's counts and hash, and "Review and push…", which opens the
 * push dialog. The dialog runs its own dry run: what the agent planned is a hint, the dialog's plan is what's pushed.
 * The card's frame follows the reference UI's proposed-plan card (rounded-2xl, border/80, card/70).
 */
export function PlanCard({ part }: { part: ToolPart }) {
    const r = part.output?.result || {};
    if (part.output?.refused || part.output?.error) return null;
    const chunks: any[] = r.chunks || [];
    // Each record once: the dry run lists a deactivation as an update too (lib/push-plan.ts).
    const writes = chunks.map(pushPlanWrites);
    const n = (k: keyof PushPlanWrites) => writes.reduce((a, w) => a + w[k].length, 0);
    const compiles = chunks.reduce((a, c) => a + (c.compile?.components?.length || 0), 0);
    const reprocess = chunks.some((c) => c.compile?.finalize?.reprocess);
    const counts = [
        n('creates') && `${n('creates')} create${n('creates') === 1 ? '' : 's'}`,
        n('updates') && `${n('updates')} update${n('updates') === 1 ? '' : 's'}`,
        n('deactivates') && `${n('deactivates')} deactivation${n('deactivates') === 1 ? '' : 's'}`,
        n('deletes') && `${n('deletes')} file deletion${n('deletes') === 1 ? '' : 's'}`,
        compiles && `${compiles} compile${compiles === 1 ? '' : 's'}`,
        reprocess && '1 reprocess',
    ].filter(Boolean);
    const records = chunks.flatMap((c) => [...(c.creates || []), ...(c.updates || [])]).map((x: any) => x.display);
    const warnings = [...new Set(chunks.flatMap((c) => c.warnings || []))] as string[];
    return (
        <div
            onClick={(e) => e.stopPropagation()}
            className="ms-7 mt-1 mb-2 cursor-auto rounded-2xl border border-border/80 bg-card/70 p-4 text-sm"
        >
            <div className="flex min-w-0 items-center gap-2">
                <span className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-sm bg-foreground/8 px-1.5 text-xs font-medium whitespace-nowrap">
                    <UploadIcon className="size-3" /> Push plan
                </span>
                <span className="truncate font-medium">
                    {[r.portal?.slug, r.app].filter(Boolean).join(' · ') || 'Workspace'}
                    {r.updateSet ? ` · ${r.updateSet}` : ''}
                </span>
                {r.planHash && (
                    <span className="ms-auto shrink-0 font-mono text-xs text-muted-foreground">{r.planHash}</span>
                )}
            </div>
            <div className="mt-2 text-xs text-muted-foreground">
                {r.refused
                    ? `Refused: ${r.reason}`
                    : r.nothingToPush
                      ? 'Nothing to push: the instance has everything.'
                      : counts.join(' · ') || 'Planned changes'}
            </div>
            {records.length > 0 && (
                <div className="mt-1 truncate font-mono text-xs text-foreground/80">
                    {records.slice(0, 4).join(', ')}
                    {records.length > 4 ? ` +${records.length - 4}` : ''}
                </div>
            )}
            {warnings.slice(0, 2).map((w) => (
                <div key={w} className="mt-1 truncate text-xs text-warning-foreground">
                    ⚠ {w}
                </div>
            ))}
            {!r.nothingToPush && !r.refused && (
                <div className="mt-3 flex items-center gap-1.5 text-xs">
                    <ShieldIcon className="size-3.5 text-warning-foreground" />
                    <span className="text-warning-foreground">Waiting for your review</span>
                    <span className="text-icon-muted">·</span>
                    <button
                        className="font-medium text-foreground underline-offset-4 hover:underline"
                        onClick={() => setUi({ pushOpen: true })}
                    >
                        Review and push…
                    </button>
                </div>
            )}
        </div>
    );
}

/** Screenshot thumbnails of a tool result (blob ids served by the Forge server). */
function Shots({ ids }: { ids: string[] }) {
    const { projectId } = React.useContext(ChatContext);
    return (
        <div className="ms-7 flex gap-2 pt-1 pb-1.5">
            {ids.slice(0, 3).map((id) => (
                <a
                    key={id}
                    href={`/api/blob/${projectId}/${id}`}
                    target="_blank"
                    rel="noreferrer"
                    onClick={(e) => e.stopPropagation()}
                >
                    <img
                        src={`/api/blob/${projectId}/${id}`}
                        alt="Screenshot from the agent's browser"
                        className="h-28 w-auto rounded-lg border bg-muted object-cover object-top shadow-xs/5"
                    />
                </a>
            ))}
        </div>
    );
}

/** The chat a row belongs to (blob URLs) and how to answer the agent's questions. */
export const ChatContext = React.createContext<{
    projectId: string;
    chatId: string;
    onAnswer: (toolCallId: string, answer: string) => void;
    /** Rewind to before a user message (undo its turn and later ones, fork the chat). */
    onRewind: (messageId: string) => void;
    /** Undo every edit of a turn (the turn's user message id). */
    onUndoTurn: (turnId: string) => void;
    /** The chat's plans (cards under the turns that wrote them). */
    plans?: PlanRow[];
    /** Sends a build message from a plan card (Approve and build, Build phase N): here or in a new chat. */
    onBuild?: (r: { chatId: string; text: string }) => void;
    /** The chat is running (plan actions wait). */
    busy?: boolean;
}>({ projectId: '', chatId: '', onAnswer: () => {}, onRewind: () => {}, onUndoTurn: () => {} });

/** Tools whose rows are file edits (diff stat, View diff, Undo). */
const EDIT_TOOLS = new Set(['edit_file', 'write_file', 'delete_path']);

/**
 * An edit row's actions and inline diff: "View diff" (the Diff tab at this file), Undo (through the ledger; a
 * conflicting undo says so instead of writing), and when the row is expanded, the edit's own diff.
 */
function useEdit(part: ToolPart) {
    const { projectId, chatId } = React.useContext(ChatContext);
    const trpc = useTRPC();
    const editId: string | undefined = part.output?.editId;
    const undone = useQuery({ ...trpc.edits.undone.queryOptions({ projectId }), enabled: !!editId && !!projectId });
    const undo = useMutation(trpc.edits.undo.mutationOptions());
    // Parallel chats (design §4.2): the same query as the composer's banner, so this costs no extra request.
    const overlapsQ = useQuery({
        ...trpc.chats.overlaps.queryOptions({ projectId, chatId }),
        enabled: !!editId && !!projectId && !!chatId,
    });
    const [msg, setMsg] = React.useState('');
    if (!editId || !EDIT_TOOLS.has(toolName(part))) return null;
    const isUndone = !!undone.data?.includes(editId);
    const others = (overlapsQ.data || []).filter((o) => o.path === part.output?.path);
    const overlap = !isUndone && others.length > 0 && (
        <span
            className="inline-flex shrink-0 items-center gap-1 text-xs text-warning-foreground"
            title={`Also changed by ${others.map((o) => `“${o.title}”`).join(', ')}. Undo merges around their edits.`}
        >
            <UsersIcon aria-hidden className="size-3" />
            <span className="sr-only">Also changed by another chat</span>
        </span>
    );
    const actions = (
        <>
            {overlap}
            <span className="flex shrink-0 items-center gap-2 text-xs opacity-0 transition-opacity group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:opacity-100">
                <button
                    className="text-muted-foreground hover:text-foreground hover:underline"
                    onClick={(e) => {
                        e.stopPropagation();
                        setUi({ panelOpen: true, panelTab: 'diff', diffScope: 'session', diffPath: part.output?.path });
                    }}
                >
                    View diff
                </button>
                {!isUndone && (
                    <button
                        className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
                        title="Undo this edit"
                        onClick={async (e) => {
                            e.stopPropagation();
                            const r = await undo.mutateAsync({ projectId, chatId, editId });
                            setMsg(r.ok ? '' : r.message || 'Undo failed');
                        }}
                    >
                        <RotateCcwIcon className="size-3" /> Undo
                    </button>
                )}
            </span>
        </>
    );
    return { editId, isUndone, actions, msg };
}

/** The diff of one edit, from the ledger (expanded edit rows). */
function EditDiff({ editId }: { editId: string }) {
    const { projectId } = React.useContext(ChatContext);
    const trpc = useTRPC();
    const d = useQuery(trpc.edits.diff.queryOptions({ projectId, editId }));
    if (!d.data) return null;
    return (
        <div
            onClick={(e) => e.stopPropagation()}
            className="ms-7 mt-0.5 mb-1.5 max-h-96 cursor-auto overflow-auto rounded-lg border"
        >
            <React.Suspense fallback={<div className="h-10" />}>
                <DiffView path={d.data.path} oldText={d.data.old} newText={d.data.new} />
            </React.Suspense>
        </div>
    );
}

/** The agent's question (`ask`): the question, its choices, a free answer; read-only once answered. */
export function AskCard({ part }: { part: ToolPart }) {
    const { onAnswer } = React.useContext(ChatContext);
    const [text, setText] = React.useState('');
    const i = part.input || {};
    const answered = part.state === 'output-available' ? String(part.output?.answer ?? '') : '';
    if (part.state === 'input-streaming') return null;
    return (
        <div className="my-1 rounded-xl border bg-card/60 p-3 text-sm">
            <div className="flex items-start gap-2">
                <MessageCircleQuestionIcon className="mt-0.5 size-4 shrink-0 text-indigo-600 dark:text-indigo-300" />
                <div className="min-w-0 flex-1">
                    <div className="leading-relaxed">{i.question}</div>
                    {answered ? (
                        <div className="mt-1.5 text-xs text-muted-foreground">
                            You answered: <span className="text-foreground">{answered}</span>
                        </div>
                    ) : (
                        <div className="mt-2 flex flex-col gap-2">
                            {Array.isArray(i.choices) && i.choices.length > 0 && (
                                <div className="flex flex-wrap gap-1.5">
                                    {i.choices.map((c: string) => (
                                        <button
                                            key={c}
                                            onClick={() => onAnswer(part.toolCallId, c)}
                                            className="h-7 rounded-[var(--control-radius)] border border-input bg-popover px-2.5 text-xs font-medium shadow-xs/5 hover:bg-accent/50"
                                        >
                                            {c}
                                        </button>
                                    ))}
                                </div>
                            )}
                            <form
                                onSubmit={(e) => {
                                    e.preventDefault();
                                    if (text.trim()) onAnswer(part.toolCallId, text.trim());
                                }}
                                className="flex gap-1.5"
                            >
                                <input
                                    value={text}
                                    onChange={(e) => setText(e.target.value)}
                                    placeholder="Or type an answer"
                                    className="h-7 min-w-0 flex-1 rounded-[var(--control-radius)] border border-input bg-transparent px-2 text-xs outline-none focus:ring-2 focus:ring-ring/40"
                                />
                                <button
                                    type="submit"
                                    disabled={!text.trim()}
                                    className="h-7 rounded-[var(--control-radius)] bg-primary px-2.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
                                >
                                    Answer
                                </button>
                            </form>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

/** True when a tool call ended in an error (thrown, an `error` field in its result, or a command's non-zero exit). */
export const failed = (p: ToolPart) =>
    p.state === 'output-error' ||
    !!p.output?.error ||
    (toolName(p) === 'shell' && typeof p.output?.exitCode === 'number' && p.output.exitCode !== 0);

/** The +N −M stat in diff colors. */
export function DiffStat({ added, removed }: { added: number; removed: number }) {
    return (
        <span className="font-mono text-xs tabular-nums">
            <span className="text-diff-addition-foreground">+{added}</span>{' '}
            <span className="text-diff-deletion-foreground">−{removed}</span>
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
    actions,
    children,
}: RowView & {
    actions?: React.ReactNode;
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
                {actions}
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
    // A page snapshot reads as its lines (the JSON would escape every quote); an act's change lines come first.
    const page = part.errorText ? '' : pageText(part);
    const snapshot = toolName(part) === 'dev_snapshot' && !!page;
    const out =
        part.errorText || (snapshot ? page : part.output !== undefined ? JSON.stringify(part.output, null, 2) : '');
    return (
        <div
            onClick={(e) => e.stopPropagation()}
            className="ms-7 flex max-h-96 cursor-auto flex-col gap-3 overflow-auto px-0.5 py-1 select-text"
        >
            <pre className="font-mono text-2xs leading-relaxed whitespace-pre-wrap text-secondary-label">
                {JSON.stringify(part.input, null, 2)}
            </pre>
            {page && !snapshot && (
                <pre className="font-mono text-2xs leading-relaxed whitespace-pre-wrap text-secondary-label">
                    {page}
                </pre>
            )}
            {out && (
                <pre className="max-h-64 overflow-auto font-mono text-2xs leading-relaxed whitespace-pre-wrap text-secondary-label">
                    {out.length > 6000 ? out.slice(0, 6000) + '\n…' : out}
                </pre>
            )}
        </div>
    );
}

/** A todo call's list under its row (the reference app's ✓ ◉ ○ list, V2ItemInspector.tsx). */
function TodoList({ steps }: { steps: TodoStep[] }) {
    return (
        <ul
            onClick={(e) => e.stopPropagation()}
            className="ms-7 flex cursor-auto flex-col gap-0.5 py-1 text-sm select-text"
        >
            {steps.map((s, i) => (
                <li
                    key={i}
                    className={cn(
                        'flex min-w-0 items-baseline gap-2',
                        s.status === 'completed'
                            ? 'text-muted-foreground line-through decoration-muted-foreground/40'
                            : 'text-secondary-label'
                    )}
                >
                    <span aria-hidden className="w-3 shrink-0 text-center font-mono text-xs">
                        {s.status === 'completed' ? '✓' : s.status === 'running' ? '◉' : '○'}
                    </span>
                    <span className="min-w-0">{s.text}</span>
                </li>
            ))}
        </ul>
    );
}

/**
 * What a pending approval will do (the reference app's approval row): the request in a scrolling monospace box, a
 * sentence on what it writes or runs and where, and the gate's reason when it adds something.
 */
export function ApprovalBody({ part }: { part: ToolPart }) {
    const d = approvalDetail(part);
    return (
        <div className="flex cursor-auto flex-col gap-1 select-text" data-approval-detail>
            <span className="sr-only">{d.title}</span>
            {d.text && (
                <code
                    tabIndex={0}
                    aria-label={d.title}
                    className="block max-h-40 overflow-auto rounded-md border border-border/70 bg-muted/50 px-2 py-1.5 font-mono text-[12px] leading-relaxed break-all whitespace-pre-wrap text-foreground"
                >
                    {d.text}
                </code>
            )}
            <p className="text-muted-foreground">{d.summary}</p>
            {d.reason && <p className="text-muted-foreground">{d.reason}</p>}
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
    onApprove?: (approved: boolean, always?: boolean) => void;
}) {
    const [open, setOpen] = React.useState(false);
    const view = describe(part);
    // "Always allow this session" is offered only for ordinary commands, never for instance-reaching ones.
    const canAlways = toolName(part) === 'shell' && /^command:/.test(part.approval?.requestReason || '');
    const live = isLive(part);
    const ed = useEdit(part);
    return (
        <RowLine
            {...view}
            meta={ed?.isUndone ? 'undone' : ed?.msg || view.meta}
            actions={ed?.actions}
            at={at}
            live={live}
            error={failed(part)}
            open={open}
            expandable
            onToggle={() => setOpen(!open)}
        >
            {part.state === 'approval-requested' && (
                <div className="ms-7.5 flex flex-col gap-1 pb-1 text-xs" onClick={(e) => e.stopPropagation()}>
                    <ApprovalBody part={part} />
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
                        {canAlways && (
                            <>
                                <span className="text-muted-foreground">·</span>
                                {/* The reference app's inline row keeps extra answers under a "More" text button. */}
                                <MenuRoot>
                                    <MenuTrigger
                                        render={
                                            <button
                                                className="text-muted-foreground hover:text-foreground"
                                                aria-label="More approval options"
                                            />
                                        }
                                    >
                                        More
                                    </MenuTrigger>
                                    <MenuContent align="start">
                                        <MenuItem onClick={() => onApprove?.(true, true)}>
                                            Always allow this session
                                        </MenuItem>
                                    </MenuContent>
                                </MenuRoot>
                            </>
                        )}
                    </div>
                </div>
            )}
            {toolName(part) === 'shell' && (open || isLive(part)) && <CommandOutput part={part} />}
            {toolName(part) === 'workspace_push' && part.state === 'output-available' && <PlanCard part={part} />}
            {Array.isArray(part.output?.screenshots) && part.output.screenshots.length > 0 && (
                <Shots ids={part.output.screenshots} />
            )}
            {open && ed && !ed.isUndone && <EditDiff editId={ed.editId} />}
            {open && toolName(part) === 'todo' && <TodoList steps={todoSteps(part.input)} />}
            {open && part.output?.plan?.report && (
                <div className="ms-7 py-1 text-xs whitespace-pre-wrap text-muted-foreground select-text">
                    {part.output.plan.report}
                </div>
            )}
            {open && !['shell', 'todo', 'propose_plan'].includes(toolName(part)) && !ed && <Details part={part} />}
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
    const live = parts.some(isLive);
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
