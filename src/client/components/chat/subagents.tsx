import * as React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import { ArrowUpLeftIcon, BotIcon, ChevronDownIcon, ChevronRightIcon, ShieldIcon, SquareIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { openSubagentTab } from '@/lib/ui-state';
import { cn } from '@/lib/utils';
import { Button } from '#src/client/components/ui/button';
import { Tip } from '#src/client/components/ui/primitives';
import { ProviderIcon } from '#src/client/components/provider-icons';
import { ChatContext, toolName, type ToolPart } from './work-rows';

/**
 * Parallel agents in the timeline and the right panel (.plans/forge-portal-builder.md §8.4), the reference app's UI:
 *
 * - `SubagentRows`: one sub-agent as its lifecycle row (V2LifecycleRow's SubagentTimelineLink), several as
 *   V2SubagentGroup ("3 subagents", avatars, live status, elapsed), each row opening the child;
 * - `SubagentPane`: the child chat as a right panel tab (SideThreadPane) with ProviderSubagentBar where the composer
 *   would be ("Runs on its own", Open parent, and Forge's Stop);
 * - `ChildApprovals`: a child's pending approval above the parent's composer (ChildThreadApprovals);
 * - `SubagentResultsRow`: the wake turn's results as a system row instead of a user bubble.
 */

/** The reference app's sub-agent statuses. */
export type SubagentStatus =
    | 'idle'
    | 'pending'
    | 'running'
    | 'waiting'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'interrupted';

/** A sub-agent record as the server sends it (store.ts SubagentRecord). */
export interface Subagent {
    id: string;
    parentNodeId: string;
    origin: 'provider_native' | 'app_owned';
    childChatId: string;
    prompt: string;
    title: string;
    role: 'research' | 'build';
    owns?: string[];
    model: string;
    executedModel?: string;
    status: SubagentStatus;
    progress?: string;
    result?: string;
    pageKey: string;
    startedAt: string;
    completedAt?: string;
}

/** The reference app's status visuals (V2LifecycleRow STATUS_VISUALS). */
export const STATUS_VISUALS: Record<SubagentStatus, { dot: string; label: string }> = {
    pending: { dot: 'bg-info', label: 'Queued' },
    running: { dot: 'bg-info', label: 'Running' },
    waiting: { dot: 'bg-info', label: 'Waiting' },
    idle: { dot: 'bg-muted-foreground/50', label: 'Idle · resumable' },
    completed: { dot: 'bg-success', label: 'Completed' },
    failed: { dot: 'bg-destructive', label: 'Failed' },
    cancelled: { dot: 'bg-muted-foreground/60', label: 'Stopped' },
    interrupted: { dot: 'bg-muted-foreground/60', label: 'Stopped' },
};

const ACTIVE = new Set<SubagentStatus>(['pending', 'running', 'waiting']);
const SETTLED = new Set<SubagentStatus>(['completed', 'failed', 'cancelled', 'interrupted']);

/** Tool names whose rows are sub-agent launches (Claude's Agent / Task, BYOK's delegate). */
export const SUBAGENT_TOOLS = new Set(['subagent', 'delegate']);

/**
 * "2 working · 1 done" (the reference app's summarizeSubagentStatuses).
 * @param statuses the members' statuses
 */
export function summarizeStatuses(statuses: SubagentStatus[]): string {
    const c = { working: 0, done: 0, failed: 0, stopped: 0, idle: 0 };
    for (const s of statuses) {
        if (ACTIVE.has(s)) c.working++;
        else if (s === 'completed') c.done++;
        else if (s === 'failed') c.failed++;
        else if (s === 'idle') c.idle++;
        else c.stopped++;
    }
    return (Object.keys(c) as (keyof typeof c)[])
        .filter((k) => c[k] > 0)
        .map((k) => `${c[k]} ${k}`)
        .join(' · ');
}

/**
 * A live elapsed time ("12s", "1m 04s"): ticking while active, fixed once settled.
 * @param props.agent its status and times
 */
export function SubagentElapsed({ agent }: { agent: Pick<Subagent, 'status' | 'startedAt' | 'completedAt'> }) {
    const live = ACTIVE.has(agent.status);
    const [now, setNow] = React.useState(Date.now());
    React.useEffect(() => {
        if (!live) return;
        const t = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(t);
    }, [live]);
    const start = Date.parse(agent.startedAt || '');
    if (!start) return null;
    const end = agent.completedAt ? Date.parse(agent.completedAt) : live ? now : start;
    const s = Math.max(0, Math.round((end - start) / 1000));
    return <>{s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`}</>;
}

/**
 * The connection kind of a model selection (the avatar's provider mark).
 * @param connectionId the connection
 */
function useConnectionKind(connectionId: string | undefined): string | undefined {
    const trpc = useTRPC();
    const models = useQuery(trpc.models.queryOptions());
    return ((models.data || []) as any[]).find((g) => g.connectionId === connectionId)?.kind;
}

/**
 * A sub-agent's avatar: its provider's mark in a circle, with a status dot (the reference app's SubagentAvatar).
 * @param props.kind the connection kind
 * @param props.status shows the dot when given
 */
export function SubagentAvatar({ kind, status }: { kind?: string; status?: SubagentStatus }) {
    return (
        <span
            aria-hidden
            className="relative inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted ring-2 ring-background"
        >
            {kind ? (
                <ProviderIcon kind={kind} className="size-3.5" />
            ) : (
                <BotIcon className="size-3.5 text-muted-foreground" />
            )}
            {status && (
                <span
                    className={cn(
                        'absolute -right-px -bottom-px size-2 rounded-full ring-2 ring-background',
                        STATUS_VISUALS[status].dot
                    )}
                />
            )}
        </span>
    );
}

/**
 * The parent chat's sub-agents (its record list; refreshed by `subagent` events).
 * @param projectId the project
 * @param chatId the parent chat
 */
export function useSubagents(projectId: string, chatId: string): Subagent[] {
    const trpc = useTRPC();
    const chat = useQuery({
        ...trpc.chats.get.queryOptions({ projectId, chatId }),
        enabled: !!projectId && !!chatId,
    });
    return (((chat.data as any)?.subagents as Subagent[]) || []).slice();
}

/** A one-line detail: the latest progress while it runs, the report's first line once settled. */
function detailOf(a: Subagent): string | null {
    const result = a.result?.trim();
    const progress = a.progress?.trim();
    const raw = SETTLED.has(a.status) ? result || progress : progress || result;
    if (!raw) return null;
    const line = raw.split('\n').find((l) => l.trim()) || '';
    return line.length > 160 ? `${line.slice(0, 157)}…` : line;
}

/**
 * One sub-agent's row (the reference app's SubagentTimelineLink): avatar with status, title, the latest progress or
 * the report's first line, status, elapsed, and a chevron: a click opens the child in the right panel.
 * @param props.agent the record
 * @param props.kind the connection kind for the avatar
 */
export function SubagentLink({ agent, kind }: { agent: Subagent; kind?: string }) {
    const detail = detailOf(agent);
    const visual = STATUS_VISUALS[agent.status];
    const failed = agent.status === 'failed';
    const tip = (
        <div className="flex max-w-72 flex-col gap-1 py-0.5">
            <div className="font-medium">{agent.title}</div>
            <div className="text-muted-foreground">
                {agent.role === 'build' ? 'Builder' : 'Researcher'} ·{' '}
                {agent.executedModel || agent.model || 'parent model'} ·{' '}
                {agent.origin === 'provider_native' ? 'Claude sub-agent' : 'Forge delegate'}
            </div>
            {agent.owns?.length ? <div className="font-mono text-[11px]">{agent.owns.join(', ')}</div> : null}
            <div className="text-muted-foreground">
                {visual.label} · <SubagentElapsed agent={agent} />
            </div>
        </div>
    );
    return (
        <Tip label={tip} side="top">
            <button
                type="button"
                data-v2-item-type="subagent"
                aria-label={`Open ${agent.title}`}
                aria-description={visual.label}
                onClick={() => openSubagentTab(agent.childChatId)}
                className="group/subagent flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent/20 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset"
            >
                <SubagentAvatar kind={kind} status={agent.status} />
                <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-foreground">{agent.title}</span>
                    <span
                        className={cn(
                            'block truncate text-2xs leading-relaxed',
                            failed ? 'text-destructive' : 'text-muted-foreground'
                        )}
                    >
                        {detail ?? visual.label}
                    </span>
                </span>
                {detail !== null && agent.status !== 'completed' && (
                    <span className={cn('shrink-0 text-xs', failed ? 'text-destructive' : 'text-muted-foreground')}>
                        {visual.label}
                    </span>
                )}
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    <SubagentElapsed agent={agent} />
                </span>
                <ChevronRightIcon
                    aria-hidden
                    className="size-3.5 shrink-0 text-muted-foreground/60 transition-colors group-hover/subagent:text-foreground"
                />
            </button>
        </Tip>
    );
}

/**
 * Several sub-agents started together (the reference app's V2SubagentGroup): "2 subagents", the first three avatars,
 * the status summary, the group's elapsed time; expands to their rows.
 * @param props.agents the members
 * @param props.kind the connection kind for the avatars
 */
export function SubagentGroup({ agents, kind }: { agents: Subagent[]; kind?: string }) {
    const [open, setOpen] = React.useState(false);
    const active = agents.some((a) => ACTIVE.has(a.status));
    const failed = agents.some((a) => a.status === 'failed');
    const label = `${agents.length} subagent${agents.length === 1 ? '' : 's'}`;
    const summary = summarizeStatuses(agents.map((a) => a.status));
    // The group's timing: from the first start to the last end (live while any member runs).
    const timing = {
        status: active ? ('running' as const) : ('completed' as const),
        startedAt: agents.map((a) => a.startedAt).sort()[0] || '',
        completedAt: active
            ? undefined
            : agents
                  .map((a) => a.completedAt || a.startedAt)
                  .sort()
                  .at(-1),
    };
    return (
        <div data-subagent-group>
            <button
                type="button"
                aria-label={label}
                aria-description={summary}
                aria-expanded={open}
                onClick={() => setOpen(!open)}
                className={cn(
                    'flex w-full min-w-0 cursor-pointer items-center gap-2.5 py-2 pr-3 pl-1 text-left transition-opacity hover:opacity-100',
                    open || active ? 'text-foreground opacity-100' : 'text-muted-foreground opacity-55'
                )}
            >
                <span className="flex shrink-0 items-center -space-x-1.5" aria-hidden>
                    {agents.slice(0, 3).map((a) => (
                        <SubagentAvatar key={a.id} kind={kind} />
                    ))}
                    {agents.length > 3 && (
                        <span className="relative inline-flex size-6 items-center justify-center rounded-full bg-muted text-[10px] font-medium text-muted-foreground ring-2 ring-background">
                            +{agents.length - 3}
                        </span>
                    )}
                </span>
                <span className="min-w-0 flex-1">
                    <span className="block text-xs font-semibold">{label}</span>
                    <span
                        className={cn(
                            'block truncate text-[10px] text-muted-foreground',
                            active ? 'text-info-foreground' : failed && 'text-destructive'
                        )}
                    >
                        {summary}
                    </span>
                </span>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    <SubagentElapsed agent={timing} />
                </span>
                <ChevronDownIcon
                    aria-hidden
                    className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')}
                />
            </button>
            {open && (
                <div className="mt-1 mb-1 rounded-lg border border-border/60 bg-card/30 p-1">
                    {agents.map((a) => (
                        <SubagentLink key={a.id} agent={a} kind={kind} />
                    ))}
                </div>
            )}
        </div>
    );
}

/**
 * The sub-agent rows of consecutive launch calls in a turn: the records matched by their launch call
 * (`parentNodeId`); one alone is its lifecycle row, several the group. A launch whose record isn't there yet (the
 * call is still being checked, or was refused) shows as a starting row, or its error.
 * @param props.parts the launch tool parts (Agent / Task / delegate)
 */
export function SubagentRows({ parts }: { parts: ToolPart[] }) {
    const { projectId, chatId } = React.useContext(ChatContext);
    const all = useSubagents(projectId, chatId);
    const trpc = useTRPC();
    const chat = useQuery({ ...trpc.chats.get.queryOptions({ projectId, chatId }), enabled: !!projectId && !!chatId });
    const kind = useConnectionKind((chat.data as any)?.model?.connectionId);
    const ids = new Set(parts.map((p) => p.toolCallId));
    const agents = all.filter((a) => ids.has(a.parentNodeId));
    const refused = parts.filter(
        (p) =>
            !agents.some((a) => a.parentNodeId === p.toolCallId) &&
            (p.state === 'output-error' || (p.output as any)?.refused)
    );
    return (
        <div className="py-0.5">
            {agents.length > 1 ? (
                <SubagentGroup agents={agents} kind={kind} />
            ) : agents.length === 1 ? (
                <SubagentLink agent={agents[0]!} kind={kind} />
            ) : null}
            {refused.map((p) => (
                <div key={p.toolCallId} className="flex items-center gap-2.5 px-2 py-1.5 text-xs">
                    <SubagentAvatar kind={kind} status="failed" />
                    <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">
                            {String((p.input as any)?.title || 'Sub-agent')}
                        </span>
                        <span className="block truncate text-2xs text-destructive">
                            {String((p as any).errorText || (p.output as any)?.message || 'Not started')}
                        </span>
                    </span>
                </div>
            ))}
            {!agents.length &&
                !refused.length &&
                parts.map((p) => (
                    <div
                        key={p.toolCallId}
                        className="flex items-center gap-2.5 px-2 py-1.5 text-xs text-muted-foreground"
                    >
                        <SubagentAvatar kind={kind} status="pending" />
                        <span className="truncate">Starting {String((p.input as any)?.title || 'a sub-agent')}…</span>
                    </div>
                ))}
        </div>
    );
}

/** Whether a tool part launches a sub-agent. */
export const isSubagentPart = (p: ToolPart) => SUBAGENT_TOOLS.has(toolName(p));

/**
 * A child's pending approvals above the parent's composer (the reference app's ChildThreadApprovals): "Approval
 * needed from <title>", what it wants to run, Decline and Approve.
 * @param props.projectId the project
 * @param props.chatId the parent chat
 */
export function ChildApprovals({ projectId, chatId }: { projectId: string; chatId: string }) {
    const trpc = useTRPC();
    const list = useQuery(trpc.chats.childApprovals.queryOptions({ projectId, chatId }));
    const answer = useMutation(trpc.chats.answerChild.mutationOptions());
    const [error, setError] = React.useState('');
    const items = (list.data || []) as any[];
    if (!items.length) return null;
    return (
        <div className="mx-auto mb-2 flex max-h-80 w-full max-w-[var(--chat-max)] flex-col gap-2 overflow-auto">
            {items.map((a) => (
                <section
                    key={a.approvalId}
                    aria-label={`Approval from ${a.title}`}
                    className="rounded-lg border bg-background p-3 text-xs shadow-xs/5"
                >
                    <p className="mb-1.5 flex items-center gap-1.5 font-medium">
                        <BotIcon className="size-3.5 text-icon-muted" />
                        Approval needed from {a.title}
                    </p>
                    <div className="font-mono text-[11.5px] break-all text-foreground/85">
                        {approvalText(a.toolName, a.input)}
                    </div>
                    {a.reason && <p className="mt-1 text-muted-foreground">{a.reason}</p>}
                    <div className="mt-2.5 flex items-center gap-2">
                        <ShieldIcon className="size-3 text-warning-foreground" />
                        <span className="text-warning-foreground">Waiting for approval</span>
                        <button
                            type="button"
                            onClick={() => openSubagentTab(a.childChatId)}
                            className="text-muted-foreground hover:text-foreground"
                        >
                            · Open
                        </button>
                        <span className="ms-auto" />
                        <Button
                            size="xs"
                            variant="outline"
                            disabled={answer.isPending}
                            onClick={() =>
                                answer.mutate(
                                    {
                                        projectId,
                                        chatId,
                                        childChatId: a.childChatId,
                                        approvalId: a.approvalId,
                                        approved: false,
                                    },
                                    { onError: (e) => setError(e.message) }
                                )
                            }
                        >
                            Decline
                        </Button>
                        <Button
                            size="xs"
                            disabled={answer.isPending}
                            onClick={() =>
                                answer.mutate(
                                    {
                                        projectId,
                                        chatId,
                                        childChatId: a.childChatId,
                                        approvalId: a.approvalId,
                                        approved: true,
                                    },
                                    { onError: (e) => setError(e.message) }
                                )
                            }
                        >
                            Approve
                        </Button>
                    </div>
                </section>
            ))}
            {error && (
                <p role="alert" className="text-xs text-destructive">
                    {error}
                </p>
            )}
        </div>
    );
}

/**
 * What a child's approval is about, in one line.
 * @param name Forge's tool name
 * @param input its input
 */
function approvalText(name: string, input: any): string {
    if (name === 'shell') return `$ ${String(input?.command || '')}`;
    if (name === 'delete_path') return `delete ${String(input?.path || '')}`;
    if (input?.path) return `${name} ${String(input.path)}`;
    return name;
}

/**
 * The wake turn's results (a `<subagent_results>` message Forge sent for the parent): a system row with the
 * sub-agents' titles and statuses, the reports behind "Show".
 * @param props.text the message text
 */
export function SubagentResultsRow({ text }: { text: string }) {
    const [open, setOpen] = React.useState(false);
    const items = [
        ...text.matchAll(/<subagent id="[^"]*" title="([^"]*)" status="([^"]*)">\n([\s\S]*?)\n<\/subagent>/g),
    ];
    return (
        <div className="flex flex-col gap-1 pb-4 text-xs text-muted-foreground">
            <button
                type="button"
                onClick={() => setOpen(!open)}
                className="flex items-center gap-1.5 self-start rounded-md px-1 hover:text-foreground"
            >
                <BotIcon className="size-3.5" />
                {items.length === 1
                    ? `${items[0]![1]} finished (${STATUS_VISUALS[items[0]![2] as SubagentStatus]?.label || items[0]![2]})`
                    : `${items.length} sub-agents finished`}
                {open ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />}
            </button>
            {open && (
                <div className="ms-6 flex flex-col gap-2 border-s ps-3">
                    {items.map((m, i) => (
                        <div key={i}>
                            <div className="font-medium text-foreground">{m[1]}</div>
                            <div className="whitespace-pre-wrap">{m[3]}</div>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

/**
 * The child chat as a right panel tab (the reference app's SideThreadPane): its timeline, read-only, and
 * ProviderSubagentBar where the composer would be.
 * @param props.projectId the project
 * @param props.childChatId the child chat (`<parentChatId>:<id>`)
 * @param props.timeline renders a read-only timeline of messages (the chat's own Timeline, passed in to avoid a cycle)
 */
export function SubagentPane({
    projectId,
    childChatId,
    timeline,
}: {
    projectId: string;
    childChatId: string;
    timeline: (messages: any[], running: boolean) => React.ReactNode;
}) {
    const trpc = useTRPC();
    const parentChatId = childChatId.split(':')[0]!;
    const child = useQuery(trpc.chats.get.queryOptions({ projectId, chatId: childChatId }));
    const agents = useSubagents(projectId, parentChatId);
    const agent = agents.find((a) => a.childChatId === childChatId);
    const stop = useMutation(trpc.chats.stopSubagent.mutationOptions());
    const kind = useConnectionKind((child.data as any)?.model?.connectionId);
    const nav = useNavigate();
    // Open parent only where the parent isn't the chat beside the pane already (the reference app's onOpenParent).
    const { chatId: routeChat } = useParams({ strict: false }) as { chatId?: string };
    if (child.error) return <p className="p-3 text-xs text-muted-foreground">This thread is no longer available.</p>;
    if (!child.data) return null;
    const live = !!agent && ACTIVE.has(agent.status);
    const status = agent ? STATUS_VISUALS[agent.status].label : '';
    const model = agent?.executedModel || (child.data as any).model?.model || 'Sub-agent';
    return (
        <div data-testid="side-thread-pane" className="flex h-full min-h-0 flex-col">
            <ChatContext.Provider
                value={{ projectId, chatId: childChatId, onAnswer: () => {}, onRewind: () => {}, onUndoTurn: () => {} }}
            >
                <div className="min-h-0 flex-1 overflow-hidden">
                    {timeline((child.data as any).messages || [], live)}
                </div>
            </ChatContext.Provider>
            {/* ProviderSubagentBar: what stands where the composer would. */}
            <div className="px-3 pt-1.5 pb-3">
                <div className="flex min-h-12 items-center gap-3 rounded-2xl border bg-card py-2 ps-5 pe-2 text-sm">
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex min-w-0 items-center gap-2">
                            <ProviderIcon kind={kind} className="size-4" />
                            <span className="min-w-0 truncate font-medium text-foreground">{model}</span>
                            {agent && (
                                <span className="shrink-0 text-muted-foreground">
                                    {agent.role === 'build' ? 'builder' : 'researcher'}
                                </span>
                            )}
                        </span>
                        <span className="min-w-0 truncate text-xs text-muted-foreground tabular-nums">
                            {agent ? (
                                <>
                                    {status} · <SubagentElapsed agent={agent} />
                                    {agent.owns?.length ? ` · ${agent.owns.join(', ')}` : ''}
                                </>
                            ) : null}
                        </span>
                    </div>
                    <span role="status" className="sr-only">
                        {model} subagent: {status}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground max-[640px]:sr-only">Runs on its own</span>
                    {live && agent && (
                        <Button
                            size="sm"
                            variant="ghost"
                            disabled={stop.isPending}
                            onClick={() => stop.mutate({ projectId, chatId: parentChatId, subagentId: agent.id })}
                        >
                            <SquareIcon className="fill-current" />
                            Stop
                        </Button>
                    )}
                    {routeChat !== parentChatId && (
                        <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                                void nav({ to: '/p/$projectId/c/$chatId', params: { projectId, chatId: parentChatId } })
                            }
                        >
                            <ArrowUpLeftIcon />
                            Open parent
                        </Button>
                    )}
                </div>
            </div>
        </div>
    );
}
