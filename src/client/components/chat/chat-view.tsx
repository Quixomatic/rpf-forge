import * as React from 'react';
import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport, lastAssistantMessageIsCompleteWithApprovalResponses } from 'ai';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { PanelBottomIcon, PanelLeftIcon, PanelRightIcon, UploadIcon, CircleCheckIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { setUi, useUi } from '@/lib/ui-state';
import { csrfToken, isMac } from '@/lib/utils';
import { Button } from '../ui/button';
import { WorkspaceBar } from '../workspace-bar';
import { Tip } from '../ui/primitives';
import { Composer, type ModelChoice, type PendingApproval, type SafetyState } from './composer';
import { Timeline, fmtTokens, fmtUsd, type ForgeMessage } from './timeline';
import { BrowserWrites } from './browser-writes';
import { ChatContext, describe, toolName, type ToolPart } from './work-rows';

/**
 * A chat: header with the workspace bar, the timeline, and the composer. Messages come from disk (tRPC) and runs
 * stream through the AI SDK's useChat against /api/chat. The server owns history, so only the newest message is
 * sent (a new user message, or the assistant message carrying the user's approval answers).
 */

/** First messages typed on a project's draft screen, handed to the chat view that opens next. */
const drafts = new Map<string, { text: string; model: ModelChoice | null }>();
/** Text to put back in a chat's composer when it opens (a rewound message). */
const prefills = new Map<string, string>();

export const queueDraft = (chatId: string, text: string, model: ModelChoice | null) =>
    drafts.set(chatId, { text, model });

/** Plain text of an approval for the composer line. */
function approvalSummary(p: ToolPart): string {
    const name = toolName(p);
    const i = p.input || {};
    if (name === 'delete_path') return `delete ${i.path}`;
    if (name === 'shell') return `run ${String(i.command || '').slice(0, 80)}`;
    return `${name.replace(/_/g, ' ')} ${i.path || ''}`.trim();
}

export function ChatView({ projectId, chatId }: { projectId: string; chatId: string }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const chat = useQuery(trpc.chats.get.queryOptions({ projectId, chatId }));
    const project = useQuery(trpc.projects.get.queryOptions({ id: projectId }));
    if (chat.isLoading) return <div className="flex-1" />;
    if (chat.error) return <div className="p-6 text-sm text-muted-foreground">{chat.error.message}</div>;
    return (
        <ChatInner
            key={chatId}
            projectId={projectId}
            chatId={chatId}
            title={chat.data!.title}
            projectName={project.data?.name || ''}
            initial={chat.data!.messages as ForgeMessage[]}
            initialModel={chat.data!.model}
            initialSafety={chat.data!.safety}
            serverRunning={chat.data!.running}
            onDone={() => qc.invalidateQueries({ queryKey: trpc.chats.get.queryKey({ projectId, chatId }) })}
        />
    );
}

function ChatInner({
    projectId,
    chatId,
    title,
    projectName,
    initial,
    initialModel,
    initialSafety,
    serverRunning,
    onDone,
}: {
    projectId: string;
    chatId: string;
    title: string;
    projectName: string;
    initial: ForgeMessage[];
    initialModel: ModelChoice | null;
    initialSafety?: SafetyState;
    serverRunning: boolean;
    onDone: () => void;
}) {
    const trpc = useTRPC();
    const [model, setModel] = React.useState<ModelChoice | null>(initialModel);
    const modelRef = React.useRef(model);
    modelRef.current = model;
    const setModelMut = useMutation(trpc.chats.setModel.mutationOptions());
    const stopMut = useMutation(trpc.chats.stop.mutationOptions());
    const rewindMut = useMutation(trpc.chats.rewind.mutationOptions());
    const undoTurnMut = useMutation(trpc.edits.undoTurn.mutationOptions());
    const navigate = useNavigate();
    const [prefill] = React.useState(() => {
        const t = prefills.get(chatId) || '';
        prefills.delete(chatId);
        return t;
    });
    const [safety, setSafety] = React.useState<SafetyState | undefined>(initialSafety);
    const safetyMut = useMutation(trpc.chats.setSafety.mutationOptions());
    const [runStarted, setRunStarted] = React.useState(Date.now());
    const [error, setError] = React.useState<string>();

    const transport = React.useMemo(
        () =>
            new DefaultChatTransport<ForgeMessage>({
                api: '/api/chat',
                headers: () => ({ 'x-forge-token': csrfToken() }),
                prepareSendMessagesRequest: ({ messages, id }) => ({
                    body: { projectId, chatId: id, message: messages[messages.length - 1], model: modelRef.current },
                }),
                // The server answers errors as JSON { code, message }: surface the message, not the raw body.
                fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
                    const r = await fetch(input, init);
                    if (!r.ok) {
                        let msg = `Request failed (${r.status})`;
                        try {
                            msg = (await r.clone().json()).message || msg;
                        } catch {
                            // not JSON
                        }
                        throw new Error(msg);
                    }
                    return r;
                }) as typeof fetch,
            }),
        [projectId]
    );
    const c = useChat<ForgeMessage>({
        id: chatId,
        messages: initial,
        transport,
        sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses,
        onError: (e) => setError(e.message),
        onFinish: () => onDone(),
    });
    const running = c.status === 'submitted' || c.status === 'streaming';

    // A message typed on the project's draft screen is sent once, when this chat opens.
    React.useEffect(() => {
        const d = drafts.get(chatId);
        if (!d) return;
        drafts.delete(chatId);
        if (d.model) setModel(d.model);
        modelRef.current = d.model;
        setRunStarted(Date.now());
        c.sendMessage({ text: d.text });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [chatId]);

    const pendingPart = React.useMemo(() => {
        const last = c.messages[c.messages.length - 1];
        if (!last || last.role !== 'assistant') return null;
        return (last.parts as any[]).find((p) => p.state === 'approval-requested') as ToolPart | undefined;
    }, [c.messages]);
    const pending: PendingApproval | null = pendingPart?.approval
        ? {
              id: pendingPart.approval.id,
              summary: approvalSummary(pendingPart),
              always: toolName(pendingPart) === 'shell' && /^command:/.test(pendingPart.approval.requestReason || ''),
          }
        : null;

    const sdkAnswer = useMutation(trpc.chats.answerSdk.mutationOptions());
    /**
     * Answers an approval; `always` asks the server to remember the command's prefix for this chat. Claude
     * subscription turns (approval ids `sdk:…`) are still running, parked in Forge's gate: the answer goes to the
     * server directly and the stream carries on, instead of re-sending the message as AI SDK approvals do.
     */
    const answer = (approvalId: string, approved: boolean, always?: boolean) => {
        setError(undefined);
        if (approvalId.startsWith('sdk:')) {
            sdkAnswer.mutate({ chatId, approvalId, approved, always: !!always });
            return;
        }
        setRunStarted(Date.now());
        c.addToolApprovalResponse({ id: approvalId, approved, ...(always ? { reason: 'always' } : {}) });
    };

    // The context the next run sends. BYOK runs: the newest finished run's input tokens (after any compaction).
    // Claude subscription turns: `usage.context`, the window the last model call filled (from `message_start`), since
    // a Claude turn's input total sums every call in the turn and overstates the context.
    const lastUsage = [...c.messages].reverse().find((m) => (m.metadata as any)?.usage)?.metadata as any;
    const contextTokens: number =
        (lastUsage?.runner === 'claude' ? lastUsage?.usage?.context : 0) || lastUsage?.usage?.input || 0;
    const chatRec = useQuery(trpc.chats.get.queryOptions({ projectId, chatId }));
    const usageQ = useQuery(trpc.chats.usage.queryOptions({ projectId, chatId }));
    const overlapsQ = useQuery(trpc.chats.overlaps.queryOptions({ projectId, chatId }));
    const compactMut = useMutation(trpc.chats.compact.mutationOptions());
    const t = usageQ.data?.totals;
    const priced = !!t && t.cost > 0;
    const costLabel = !t || !t.calls ? '' : priced ? fmtUsd(t.cost) : `${fmtTokens(t.input + t.output)} tokens`;
    const costTip = t
        ? `This chat: ${fmtTokens(t.input)} in (${fmtTokens(t.cachedInput)} cached) · ${fmtTokens(t.output)} out` +
          (t.unpricedTokens ? ` · ${fmtTokens(t.unpricedTokens)} tokens without a price (set one in Settings)` : '')
        : '';
    const overlapBanner = (overlapsQ.data || []).length
        ? (overlapsQ.data || [])
              .slice(0, 2)
              .map((o) => `${o.path.split('/').pop()} is also being changed by “${o.title}”`)
              .join(' · ')
        : undefined;
    // Claude subscription chats: the plan-limit notice from the SDK shows in the banner lane (as the reference app
    // shows usage limits), until the limit resets.
    const modelsQ = useQuery(trpc.models.queryOptions());
    const isClaude = modelsQ.data?.some(
        (g) => g.connectionId === model?.connectionId && g.kind === 'claude-subscription'
    );
    const claudeQ = useQuery({ ...trpc.claude.status.queryOptions(), enabled: !!isClaude });
    const limitBanner = isClaude && claudeQ.data?.limit ? claudeQ.data.limit.message : undefined;
    const compact = async () => {
        setError(undefined);
        try {
            await compactMut.mutateAsync({ projectId, chatId });
        } catch (e) {
            setError((e as Error).message);
        }
    };

    return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <ChatHeader title={title} projectName={projectName} projectId={projectId} />
            <ChatContext.Provider
                value={{
                    projectId,
                    chatId,
                    onRewind: async (messageId) => {
                        setError(undefined);
                        try {
                            const r = await rewindMut.mutateAsync({ projectId, chatId, messageId });
                            prefills.set(r.chatId, r.text);
                            navigate({ to: '/p/$projectId/c/$chatId', params: { projectId, chatId: r.chatId } });
                        } catch (e) {
                            setError((e as Error).message);
                        }
                    },
                    onUndoTurn: async (turnId) => {
                        const r = await undoTurnMut.mutateAsync({ projectId, chatId, turnId });
                        if (!r.ok && 'conflictPath' in r) setError(`Undo stopped at ${r.conflictPath}: ${r.message}`);
                    },
                    // The answer to an `ask` question becomes the tool's output; then the turn continues.
                    onAnswer: (toolCallId, answer) => {
                        setError(undefined);
                        // A Claude subscription turn waits inside Forge's ask tool: answer it there.
                        const lastMsg = c.messages[c.messages.length - 1];
                        if ((lastMsg?.metadata as any)?.runner === 'claude') {
                            sdkAnswer.mutate({ chatId, toolCallId, answer });
                            return;
                        }
                        setRunStarted(Date.now());
                        void Promise.resolve(
                            c.addToolOutput({ tool: 'ask', toolCallId, output: { answer } } as any)
                        ).then(() => c.sendMessage());
                    },
                }}
            >
                <Timeline
                    messages={c.messages}
                    running={running}
                    runStarted={runStarted}
                    onApprove={answer}
                    error={error}
                    compactions={(chatRec.data as any)?.compactions || []}
                    compacting={compactMut.isPending}
                />
            </ChatContext.Provider>
            <div className="px-3 pt-1.5 pb-3 sm:px-12 sm:pt-2 sm:pb-4">
                <BrowserWrites chatId={chatId} />
                <Composer
                    running={running}
                    model={model}
                    onModel={(m) => {
                        setModel(m);
                        setModelMut.mutate({ projectId, chatId, model: m });
                    }}
                    onSend={(text) => {
                        setError(undefined);
                        setRunStarted(Date.now());
                        c.sendMessage({ text });
                    }}
                    onStop={() => {
                        c.stop();
                        stopMut.mutate({ chatId });
                    }}
                    initialText={prefill}
                    safety={safety}
                    onSafety={(s) => {
                        setSafety(s);
                        safetyMut.mutate({ projectId, chatId, safety: s });
                    }}
                    pending={running && !pending?.id.startsWith('sdk:') ? null : pending}
                    onAnswer={(ok, always) => pending && answer(pending.id, ok, always)}
                    context={contextTokens ? fmtTokens(contextTokens) : ''}
                    onCompact={compact}
                    compacting={compactMut.isPending}
                    cost={costLabel}
                    costTip={costTip}
                    banner={
                        serverRunning && !running
                            ? 'This chat is still running from before a reload; it will appear when it finishes.'
                            : overlapBanner || limitBanner
                    }
                />
            </div>
        </div>
    );
}

/** The chat header: title, project crumb, Check / Push and panel toggles. */
export function ChatHeader({
    title,
    projectName,
    projectId,
}: {
    title: string;
    projectName: string;
    projectId: string;
}) {
    const ui = useUi();
    return (
        <header className="flex h-[var(--topbar-h)] shrink-0 items-center gap-2 px-3 sm:px-5">
            {!ui.sidebarOpen && (
                <Tip label="Show sidebar">
                    <Button variant="ghost" size="icon-sm" onClick={() => setUi({ sidebarOpen: true })}>
                        <PanelLeftIcon />
                    </Button>
                </Tip>
            )}
            <div className="flex min-w-0 items-center gap-2 text-sm font-medium sm:gap-3">
                <span className="truncate text-muted-foreground">{projectName}</span>
                <span className="text-icon-muted">/</span>
                <span className="truncate text-foreground">{title}</span>
            </div>
            <div className="ms-2 min-w-0 flex-1">
                <WorkspaceBar projectId={projectId} />
            </div>
            <div className="flex shrink-0 items-center gap-1">
                <Tip label="Check the workspace (Push plan tab)">
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Check"
                        onClick={() => setUi({ panelOpen: true, panelTab: 'plan' })}
                    >
                        <CircleCheckIcon />
                    </Button>
                </Tip>
                <Tip label="Push to the instance (review the plan first)">
                    <Button variant="ghost" size="icon-sm" aria-label="Push" onClick={() => setUi({ pushOpen: true })}>
                        <UploadIcon />
                    </Button>
                </Tip>
                <span className="mx-1 h-4 w-px bg-border" aria-hidden />
                <Tip label={`Terminal (${isMac ? '⌘' : 'Ctrl'}+\`)`}>
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Toggle terminal"
                        aria-pressed={ui.drawerOpen}
                        onClick={() => setUi({ drawerOpen: !ui.drawerOpen })}
                        className={ui.drawerOpen ? 'bg-accent [&_svg]:text-foreground' : ''}
                    >
                        <PanelBottomIcon />
                    </Button>
                </Tip>
                <Tip label="Toggle the right panel">
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-pressed={ui.panelOpen}
                        onClick={() => setUi({ panelOpen: !ui.panelOpen })}
                        className={ui.panelOpen ? 'bg-accent [&_svg]:text-foreground' : ''}
                    >
                        <PanelRightIcon />
                    </Button>
                </Tip>
            </div>
        </header>
    );
}

/** Opens a new chat in a project with a first message (the draft screen's send). */
export function useStartChat(projectId: string) {
    const trpc = useTRPC();
    const nav = useNavigate();
    const create = useMutation(trpc.chats.create.mutationOptions());
    return async (text: string, model: ModelChoice | null) => {
        const chat = await create.mutateAsync({ projectId });
        queueDraft(chat.id, text, model);
        nav({ to: '/p/$projectId/c/$chatId', params: { projectId, chatId: chat.id } });
    };
}

export { describe };
