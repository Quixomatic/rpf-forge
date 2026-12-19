import * as React from 'react';
import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport, lastAssistantMessageIsCompleteWithApprovalResponses } from 'ai';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
    ChevronDownIcon,
    PanelBottomIcon,
    PanelLeftIcon,
    PanelRightIcon,
    PencilIcon,
    Trash2Icon,
    UploadIcon,
    CircleCheckIcon,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { useTypingGuard } from '@/lib/use-typing-guard';
import { DEFAULT_APPROVAL_MODE, parseReason, type ApprovalMode, type ChatGrant } from '#src/shared/approval-modes';
import { setUi, useUi } from '@/lib/ui-state';
import { cn, csrfToken, isMac } from '@/lib/utils';
import { isDesktop } from '@/lib/desktop';
import { Button } from '#src/client/components/ui/button';
import { WorkspaceBar } from '#src/client/components/workspace-bar';
import { BehindBanner, BehindIndicator } from '#src/client/components/sync';
import { MenuContent, MenuItem, MenuRoot, MenuSeparator, MenuTrigger, Tip } from '#src/client/components/ui/primitives';
import { Composer, type InteractionMode, type ModelChoice, type PendingApproval, type SafetyState } from './composer';
import { Timeline, fmtTokens, fmtUsd, type ForgeMessage } from './timeline';
import { BrowserWrites } from './browser-writes';
import { ChildApprovals } from './subagents';
import { ChatContext, describe, type ToolPart } from './work-rows';
import type { AttachmentFilePart } from '@/lib/attachments';
import { approvalDetail } from '@/lib/approval-detail';
import { useAgentOpens } from '@/lib/agent-opens';
import { othersOpen } from '#src/shared/ask.ts';
import {
    dispatchMode,
    enqueue,
    enqueueFirst,
    holdQueue,
    moveToFront,
    noteSteer,
    readQueue,
    reclaimSteers,
    removeQueued,
    sentSteers,
    takeNext,
    updateQueued,
    useQueue,
    type QueuedMessage,
} from '@/lib/follow-ups';
import { QueuedMessages } from './queued-messages';
import { AgentMiniPlayer, type MiniPlayerInsets } from '#src/client/components/agent-tab';
import { Bone, boneWidth, LoadError, Loading } from '#src/client/components/ui/loading';

/**
 * The chat timeline while a session opens: a user bubble at the right and the agent's lines at the left, twice,
 * in the timeline's column width, with the composer's card at the bottom.
 */
function TimelineSkeleton() {
    return (
        <Loading label="Opening the chat…" className="flex min-h-0 flex-1 flex-col">
            <div className="mx-auto flex w-full max-w-(--chat-max) flex-1 flex-col gap-8 px-6 pt-16">
                {[0, 1].map((t) => (
                    <div key={t} className="flex flex-col gap-4">
                        <div className="ml-auto flex w-2/5 flex-col gap-2 rounded-2xl bg-foreground/4 p-3">
                            <Bone style={{ width: boneWidth(t + 2, 1.1) }} />
                            <Bone style={{ width: boneWidth(t + 5, 0.7) }} />
                        </div>
                        <div className="flex flex-col gap-2.5">
                            {[0, 1, 2, 3].map((i) => (
                                <Bone key={i} style={{ width: boneWidth(t * 4 + i, 1.15) }} />
                            ))}
                        </div>
                    </div>
                ))}
            </div>
            <div className="mx-auto mb-4 h-24 w-full max-w-(--chat-max) px-6">
                <Bone className="h-full w-full rounded-2xl" />
            </div>
        </Loading>
    );
}

/**
 * A chat: header with the workspace bar, the timeline, and the composer. Messages come from disk (tRPC) and runs
 * stream through the AI SDK's useChat against /api/chat. The server owns history, so only the newest message is
 * sent (a new user message, or the assistant message carrying the user's approval answers).
 */

/** First messages typed on a project's draft screen, handed to the chat view that opens next. */
const drafts = new Map<string, { text: string; model: ModelChoice | null; files?: AttachmentFilePart[] }>();
/** Text to put back in a chat's composer when it opens (a rewound message). */
const prefills = new Map<string, string>();

export const queueDraft = (chatId: string, text: string, model: ModelChoice | null, files: AttachmentFilePart[] = []) =>
    drafts.set(chatId, { text, model, files });

/**
 * A user message for useChat: the text and the stored attachments (file parts naming the store's ids).
 * @param text the prompt
 * @param files the attachments
 */
const userMessage = (text: string, files: AttachmentFilePart[] = []) =>
    files.length ? { text, files: files as any } : { text };

/** Plain text of an approval for the composer line: the request's first line (the row above shows the rest). */
function approvalSummary(p: ToolPart): string {
    return approvalDetail(p).text.split('\n')[0]!.slice(0, 160);
}

export function ChatView({ projectId, chatId }: { projectId: string; chatId: string }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const chat = useQuery(trpc.chats.get.queryOptions({ projectId, chatId }));
    const project = useQuery(trpc.projects.get.queryOptions({ id: projectId }));
    const visitMut = useMutation(trpc.chats.visit.mutationOptions());
    /** Marks the chat seen (the sidebar's Done and Failed clear), then refreshes the sidebar lists. */
    const visit = React.useCallback(() => {
        visitMut.mutate(
            { projectId, chatId },
            {
                onSuccess: () => {
                    qc.invalidateQueries({ queryKey: trpc.chats.list.queryKey({ projectId }) });
                    qc.invalidateQueries({ queryKey: trpc.chats.recent.pathKey() });
                },
            }
        );
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [projectId, chatId]);
    React.useEffect(() => visit(), [visit]);
    if (chat.isLoading) return <TimelineSkeleton />;
    if (chat.error)
        return (
            <div className="flex-1">
                <LoadError title="Couldn't open this chat" error={chat.error} onRetry={() => void chat.refetch()} />
            </div>
        );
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
            initialApprovalMode={chat.data!.approvalMode || DEFAULT_APPROVAL_MODE}
            grants={chat.data!.grants || []}
            initialMode={chat.data!.interactionMode || 'build'}
            serverRunning={chat.data!.running}
            onDone={() => {
                qc.invalidateQueries({ queryKey: trpc.chats.get.queryKey({ projectId, chatId }) });
                visit();
            }}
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
    initialApprovalMode,
    grants,
    initialMode,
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
    /** The chat's approval mode (shared/approval-modes.ts). */
    initialApprovalMode: ApprovalMode;
    /** The chat's "Allow for this chat" grants (refetched with the chat, so grants given mid-turn show). */
    grants: ChatGrant[];
    initialMode: InteractionMode;
    serverRunning: boolean;
    onDone: () => void;
}) {
    const trpc = useTRPC();
    const qc = useQueryClient();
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
    // The approval mode applies to the agent's next call (the gates read it per call), even mid-turn.
    const [approvalMode, setApprovalMode] = React.useState<ApprovalMode>(initialApprovalMode);
    const approvalMut = useMutation(trpc.chats.setApprovalMode.mutationOptions());
    const revokeMut = useMutation(
        trpc.chats.revokeGrant.mutationOptions({
            onSuccess: () => qc.invalidateQueries({ queryKey: trpc.chats.get.queryKey({ projectId, chatId }) }),
        })
    );
    // Build / Plan (the reference app's interaction mode): saved on the chat before the next send.
    const [mode, setMode] = React.useState<InteractionMode>(initialMode);
    const modeMut = useMutation(trpc.chats.setInteractionMode.mutationOptions());
    const plansQ = useQuery(trpc.plans.list.queryOptions({ projectId, chatId }));
    const nextMut = useMutation(trpc.plans.next.mutationOptions());
    // Why auto-continue failed ('' when it didn't). The server never heard of that stop, so it is shown on the plan
    // from here, which also brings the card's Build button up.
    const [stalled, setStalled] = React.useState('');
    const plans = React.useMemo(
        () =>
            stalled
                ? plansQ.data?.map((p) => (p.status === 'implementing' && !p.stopped ? { ...p, stopped: stalled } : p))
                : plansQ.data,
        [plansQ.data, stalled]
    );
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
                        let code = '';
                        try {
                            const j = await r.clone().json();
                            msg = j.message || msg;
                            code = j.code || '';
                        } catch {
                            // not JSON
                        }
                        throw Object.assign(new Error(msg), { code });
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
        onError: (e) => {
            setError(e.message);
            // The server issued the approval again (it was signed under a key it no longer has): show its stored
            // copy, which offers Approve / Decline once more, instead of the answered one in this tab.
            if ((e as Error & { code?: string }).code === 'approval_expired') void reloadMessages();
        },
        onFinish: ({ message, isAbort, isError, isDisconnect }) => {
            onDone();
            // Claude steers this turn never read go back to the front of the queue (held after a Stop, below).
            reclaimSteers(chatId, message);
            // A steer stopped this turn on purpose: its message goes next (the steer effect below sends it).
            if (steerRef.current) return;
            // A Stop or a failed turn holds the queue (the reference app's holdStoppedThread) until Resume.
            if (isAbort || isError || isDisconnect) {
                if (readQueue(chatId).items.length) holdQueue(chatId, true);
                return;
            }
            // A turn waiting on an approval hasn't ended yet.
            if ((message.parts as any[]).some((p) => p.state === 'approval-requested')) return;
            // Queued follow-ups go before the plan's next phase (one per turn end, in order).
            if (sendQueued()) return;
            void continuePlan();
        },
    });

    /** A steer waiting for the stopped turn to let go (BYOK interrupt and restart). */
    const steerRef = React.useRef<{ text: string; files: AttachmentFilePart[] } | null>(null);
    /**
     * Waits until the server has let go of the chat (a stopped run takes a moment to end there), then sends.
     * @param text the message
     * @param files its attachments
     */
    const sendWhenFree = async (text: string, files: AttachmentFilePart[] = []) => {
        for (let i = 0; i < 24; i++) {
            const fresh = await qc
                .fetchQuery({ ...trpc.chats.get.queryOptions({ projectId, chatId }), staleTime: 0 })
                .catch(() => null);
            if (!fresh?.running) break;
            await new Promise((r) => setTimeout(r, 250));
        }
        setError(undefined);
        setRunStarted(Date.now());
        c.sendMessage(userMessage(text, files));
    };
    /**
     * Sends the first queued message, unless the queue is empty or held.
     * @returns true when one was sent
     */
    const sendQueued = () => {
        const m = takeNext(chatId);
        if (!m) return false;
        void sendWhenFree(m.text, m.files);
        return true;
    };

    /**
     * Auto-continue (.plans/forge-portal-builder.md §6.6): after a build turn, the server decides whether the next
     * phase starts (its items done, nothing waiting, the plan unchanged since approval, no pause); its message is sent
     * from here so the phase streams in this chat. The run may still be closing: ask again a few times.
     */
    const continuePlan = async () => {
        setStalled('');
        /** Says in the chat and on the plan's card that the build stopped here, and why. */
        const planStalled = (why: string) => {
            setStalled(`Forge could not start the next phase: ${why}`);
            setError(`The build stopped here because Forge could not start the next phase: ${why}`);
        };
        for (let i = 0; i < 6; i++) {
            await new Promise((r) => setTimeout(r, 250 + i * 250));
            let r;
            try {
                r = await nextMut.mutateAsync({ projectId, chatId });
            } catch (e) {
                return planStalled((e as Error).message || 'no answer from Forge');
            }
            qc.invalidateQueries({ queryKey: trpc.plans.list.pathKey() });
            if (r.action === 'none' && r.running) continue;
            if (r.action === 'continue') {
                setRunStarted(Date.now());
                c.sendMessage({ text: r.text });
            }
            return;
        }
        // A turn started by hand meanwhile owns the chat now: nothing to report.
        if (!runningRef.current) planStalled('the finished turn is still closing');
    };

    /** A plan card's build message: sent here, or the new chat opens and sends it (Approve and build in a new chat). */
    const onBuild = (r: { chatId: string; text: string }) => {
        setError(undefined);
        setStalled('');
        qc.invalidateQueries({ queryKey: trpc.plans.list.pathKey() });
        if (r.chatId === chatId) {
            // The server switched the chat to Build mode for the build.
            setMode('build');
            setRunStarted(Date.now());
            c.sendMessage({ text: r.text });
            return;
        }
        queueDraft(r.chatId, r.text, modelRef.current);
        navigate({ to: '/p/$projectId/c/$chatId', params: { projectId, chatId: r.chatId } });
    };
    /** Replaces this tab's messages with the stored chat (after the server changed it outside a stream). */
    const reloadMessages = async () => {
        const fresh = await qc.fetchQuery({ ...trpc.chats.get.queryOptions({ projectId, chatId }), staleTime: 0 });
        c.setMessages(fresh.messages as ForgeMessage[]);
    };
    const running = c.status === 'submitted' || c.status === 'streaming';
    const runningRef = React.useRef(running);
    runningRef.current = running;
    const serverRunningRef = React.useRef(serverRunning);
    /**
     * Claude steers whose turn ended without this tab's stream seeing the end (opened mid-turn, or the steer's answer
     * came after the turn): checked against the stored turn; unread ones go back to the queue, which then sends.
     */
    const reclaimFromServer = async () => {
        if (!sentSteers(chatId).length) return;
        const fresh = await qc
            .fetchQuery({ ...trpc.chats.get.queryOptions({ projectId, chatId }), staleTime: 0 })
            .catch(() => null);
        if (!fresh || fresh.running || runningRef.current) return;
        const turn = [...(fresh.messages as ForgeMessage[])].reverse().find((m) => m.role === 'assistant');
        if (reclaimSteers(chatId, turn)) sendQueued();
    };
    React.useEffect(() => {
        const was = serverRunningRef.current;
        serverRunningRef.current = serverRunning;
        // On open with no turn running, and when a turn this tab didn't stream ends.
        if ((was && !serverRunning) || (!serverRunning && was === serverRunning)) void reclaimFromServer();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [serverRunning]);

    // A message typed on the project's draft screen is sent once, when this chat opens.
    React.useEffect(() => {
        const d = drafts.get(chatId);
        if (!d) return;
        drafts.delete(chatId);
        if (d.model) setModel(d.model);
        modelRef.current = d.model;
        setRunStarted(Date.now());
        c.sendMessage(userMessage(d.text, d.files));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [chatId]);

    const pendingPart = React.useMemo(() => {
        const last = c.messages[c.messages.length - 1];
        if (!last || last.role !== 'assistant') return null;
        return (last.parts as any[]).find((p) => p.state === 'approval-requested') as ToolPart | undefined;
    }, [c.messages]);
    // The typing guard (lib/typing-guard.ts): an approval that arrives while the person types stays out of the
    // composer until typing pauses, so finishing a sentence can't decline a request they never saw.
    const pendingId: string = pendingPart?.approval?.id || '';
    const guard = useTypingGuard(chatId, pendingId ? [pendingId] : []);
    const pending: PendingApproval | null =
        pendingPart?.approval && !guard.held.has(pendingId)
            ? {
                  id: pendingPart.approval.id,
                  summary: approvalSummary(pendingPart),
                  // "Allow for this chat" when the gate offered a grant (the reason names it).
                  always: parseReason(pendingPart.approval.requestReason).grant || undefined,
                  // Claude approvals take a sent message as the decline's feedback ("decline and redirect").
                  feedback: String(pendingPart.approval.id).startsWith('sdk:'),
              }
            : null;

    // A Claude answer nobody is waiting for (the turn ended, or Forge restarted) settles on the server; show that.
    const sdkAnswer = useMutation(
        trpc.chats.answerSdk.mutationOptions({
            onError: (e) => {
                setError(e.message);
                void reloadMessages();
            },
        })
    );
    /**
     * Answers an approval; `always` asks the server to remember the command's prefix for this chat. Claude
     * subscription turns (approval ids `sdk:…`) are still running, parked in Forge's gate: the answer goes to the
     * server directly and the stream carries on, instead of re-sending the message as AI SDK approvals do.
     */
    const answer = (approvalId: string, approved: boolean, always?: boolean, feedback?: string) => {
        setError(undefined);
        if (approvalId.startsWith('sdk:')) {
            sdkAnswer.mutate({
                chatId,
                projectId,
                approvalId,
                approved,
                always: !!always,
                ...(feedback ? { feedback } : {}),
            });
            return;
        }
        setRunStarted(Date.now());
        c.addToolApprovalResponse({ id: approvalId, approved, ...(always ? { reason: 'always' } : {}) });
    };

    // The context the next run sends, as the reference app's chip counts it: `usage.context`, the last model call's
    // input + output. A run's input total sums every step (a 20-step run counts its history 20 times), so runs
    // recorded before `context` existed show no chip rather than that sum.
    const lastUsage = [...c.messages].reverse().find((m) => (m.metadata as any)?.usage)?.metadata as any;
    const contextTokens: number = lastUsage?.usage?.context || 0;
    const chatRec = useQuery(trpc.chats.get.queryOptions({ projectId, chatId }));
    const usageQ = useQuery(trpc.chats.usage.queryOptions({ projectId, chatId }));
    const overlapsQ = useQuery(trpc.chats.overlaps.queryOptions({ projectId, chatId }));
    const compactMut = useMutation(trpc.chats.compact.mutationOptions());
    const t = usageQ.data?.totals;
    const priced = !!t && t.cost > 0;
    // Subscription turns cost nothing per token: their API-equivalent estimate is added and marked with "~" (the
    // reference app shows subscription usage at list prices too), even when the chat also has priced turns.
    const estimate = !!t && (t.apiEquivalent || 0) > 0;
    const costLabel =
        !t || !t.calls
            ? ''
            : estimate
              ? `~${fmtUsd(t.cost + t.apiEquivalent)}`
              : priced
                ? fmtUsd(t.cost)
                : `${fmtTokens(t.input + t.output)} tokens`;
    const costTip = t
        ? `This chat: ${fmtTokens(t.input)} in (${fmtTokens(t.cachedInput)} cached) · ${fmtTokens(t.output)} out` +
          (estimate
              ? ` · ~${fmtUsd(t.apiEquivalent)} API-equivalent estimate (subscription: no per-token charge)` +
                (priced ? ` + ${fmtUsd(t.cost)} priced` : '')
              : '') +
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
    // The chat's own Claude connection: each connection is its own account with its own limits.
    const claudeQ = useQuery({
        ...trpc.claude.status.queryOptions({ connectionId: model?.connectionId }),
        enabled: !!isClaude,
    });
    // Follow-ups while a turn runs (lib/follow-ups.ts). Claude turns steer natively (into the live query), BYOK runs
    // by interrupt and restart, as in the reference app. A Stop already sent or a compaction can't take a steer.
    const ui = useUi();
    const queue = useQueue(chatId);
    const busy = running || !!serverRunning;
    const canSteer = busy && !compactMut.isPending && !stopMut.isPending;
    const steerMut = useMutation(trpc.chats.steer.mutationOptions());
    const [editing, setEditing] = React.useState<QueuedMessage | null>(null);
    const [loadText, setLoadText] = React.useState<{ text: string; id: number } | null>(null);
    /**
     * Steers the running turn: stop it, then send the message once the server lets go.
     * @param text the message
     * @param files its attachments
     */
    const steer = (text: string, files: AttachmentFilePart[]) => {
        if (isClaude) return steerClaude(text, files);
        steerRef.current = { text, files };
        c.stop();
        stopMut.mutate({ chatId });
    };
    /**
     * Steers a running Claude turn natively: the message goes into the live query and shows in the turn. When the
     * turn can't take it any more (it was ending), it goes first in the queue, so it becomes the next turn.
     * @param text the message
     * @param files its attachments
     */
    const steerClaude = (text: string, files: AttachmentFilePart[]) => {
        const fallback = () => {
            enqueueFirst(chatId, text, files);
            // The turn may have ended (and sent its queue) before the answer came: send it now.
            if (!runningRef.current) sendQueued();
        };
        steerMut.mutate(
            { projectId, chatId, text, files: files as any[] },
            {
                onSuccess: (r) => {
                    if (!r.steered || !r.id) return fallback();
                    noteSteer(chatId, { id: r.id, text, files });
                    // The turn ended before the answer came (its end already reclaimed): check it now.
                    if (!runningRef.current && !serverRunningRef.current) void reclaimFromServer();
                },
                onError: fallback,
            }
        );
    };
    // The steer's message goes as soon as the stopped stream has closed.
    React.useEffect(() => {
        if (running || !steerRef.current) return;
        const s = steerRef.current;
        steerRef.current = null;
        void sendWhenFree(s.text, s.files);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [running]);
    /**
     * The composer's send: a normal send when idle; while a turn runs, steer or queue (Ctrl/Cmd flips the default).
     * Sending while an approval waits declines it first (the reference app's "decline and redirect").
     */
    const onComposerSend = (text: string, files: AttachmentFilePart[], alternate?: boolean) => {
        setError(undefined);
        if (editing) {
            updateQueued(chatId, editing.id, text, files);
            setEditing(null);
            return;
        }
        guard.onSent();
        if (pending) {
            // A Claude approval: the message is the decline's feedback, so Claude gets the refusal and the redirect
            // together and carries on in the same turn (no separate steer). Attachments can't ride with a refusal,
            // so a message with files declines plainly and goes as a steer, as before.
            if (pending.feedback && text.trim() && !files.length) {
                answer(pending.id, false, false, text.trim());
                return;
            }
            answer(pending.id, false);
        }
        const mode = dispatchMode({ running: busy || !!pending, canSteer, behavior: ui.followUpBehavior, alternate });
        if (mode === 'queue') {
            enqueue(chatId, text, files);
            return;
        }
        if (mode === 'steer') {
            steer(text, files);
            return;
        }
        // Sending by hand restarts a held queue's flow after this turn.
        if (queue.held) holdQueue(chatId, false);
        setRunStarted(Date.now());
        c.sendMessage(userMessage(text, files));
    };
    /** A queued message's "Send now": start a turn, steer the running one, or (unsteerable) go first. */
    const sendNow = (m: QueuedMessage) => {
        holdQueue(chatId, false);
        if (!busy) {
            removeQueued(chatId, m.id);
            void sendWhenFree(m.text, m.files);
        } else if (canSteer) {
            removeQueued(chatId, m.id);
            steer(m.text, m.files);
        } else moveToFront(chatId, m.id);
    };
    // The agent's browser in a floating player when it opens a page while the Agent tab isn't in view (the reference
    // app's auto-shown floating preview): the right panel stays on whatever tab you're using.
    const [mini, setMini] = React.useState(false);
    const agentInView = ui.panelOpen && ui.panelTab === 'agent';
    const opens = useAgentOpens(chatId);
    // Opens from before this chat was shown are the baseline, and each later one is looked at once: showing the Agent
    // tab or changing the setting afterwards doesn't bring an old one back.
    const seenOpens = React.useRef(opens);
    React.useEffect(() => {
        if (opens === seenOpens.current) return;
        seenOpens.current = opens;
        if (ui.agentMiniPlayer && !agentInView) setMini(true);
    }, [opens, ui.agentMiniPlayer, agentInView]);
    // The turn that opened it is over: the player closes, so it never sits over the plan card's actions afterwards
    // (B9 hr2). The next turn's first page opens it again.
    const wasBusy = React.useRef(busy);
    React.useEffect(() => {
        if (wasBusy.current && !busy) setMini(false);
        wasBusy.current = busy;
    }, [busy]);
    // The padding the timeline takes for the player: on the right so its column clears it, at the end so the newest
    // rows scroll clear of a player covering them (0: its own padding).
    const [miniInsets, setMiniInsets] = React.useState<MiniPlayerInsets>({ end: 0, bottom: 0 });
    /** Loads a queued message into the composer for editing. */
    const editQueued = (m: QueuedMessage) => {
        setEditing(m);
        setLoadText({ text: m.text, id: Date.now() });
    };
    const limitBanner = isClaude && claudeQ.data?.limit ? claudeQ.data.limit.message : undefined;
    // A chat with a Claude session continues only on Claude connections sharing its config folder (the reference
    // app's rule). Chats saved before the key existed fall back to their current connection's key.
    const rec = chatRec.data as { sdkSessionId?: string; sdkContinuationKey?: string } | undefined;
    const claudeLock = rec?.sdkSessionId
        ? rec.sdkContinuationKey ||
          modelsQ.data?.find((g) => g.connectionId === model?.connectionId && g.kind === 'claude-subscription')
              ?.continuationKey
        : undefined;
    const compact = async () => {
        setError(undefined);
        try {
            await compactMut.mutateAsync({ projectId, chatId });
        } catch (e) {
            setError((e as Error).message);
        }
    };

    return (
        // The column's own width sets its side padding: the sidebar and right panel can leave a wide window little of it.
        <div className="@container/chat flex min-h-0 min-w-0 flex-1 flex-col">
            <ChatHeader title={title} projectName={projectName} projectId={projectId} chatId={chatId} />
            <ChatContext.Provider
                value={{
                    projectId,
                    chatId,
                    plans,
                    onBuild,
                    busy: running || !!serverRunning,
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
                            sdkAnswer.mutate({ chatId, projectId, toolCallId, answer });
                            return;
                        }
                        // One step may ask several things: their answers go back together, with the last one.
                        const last = !othersOpen(lastMsg?.parts || [], toolCallId);
                        if (last) setRunStarted(Date.now());
                        void Promise.resolve(
                            c.addToolOutput({ tool: 'ask', toolCallId, output: { answer } } as any)
                        ).then(() => (last ? c.sendMessage() : undefined));
                    },
                }}
            >
                <div className="relative flex min-h-0 flex-1 flex-col">
                    <Timeline
                        messages={c.messages}
                        running={running}
                        runStarted={runStarted}
                        onApprove={answer}
                        error={error}
                        compactions={(chatRec.data as any)?.compactions || []}
                        compacting={compactMut.isPending}
                        miniPlayerInsets={mini && !agentInView ? miniInsets : undefined}
                    />
                    {mini && !agentInView && (
                        <AgentMiniPlayer
                            key={chatId}
                            projectId={projectId}
                            chatId={chatId}
                            onClose={() => setMini(false)}
                            onInsets={setMiniInsets}
                        />
                    )}
                </div>
            </ChatContext.Provider>
            <div
                className="px-3 pt-1.5 pb-3 sm:pt-2 sm:pb-4 @min-[34rem]/chat:px-12"
                // The composer lane moves aside with the chat column (T3's composer lane takes the same inset).
                style={mini && !agentInView && miniInsets.end ? { paddingRight: miniInsets.end } : undefined}
            >
                <BehindBanner projectId={projectId} />
                <BrowserWrites chatId={chatId} />
                <ChildApprovals projectId={projectId} chatId={chatId} />
                <QueuedMessages
                    items={queue.items}
                    running={busy}
                    canSteer={canSteer}
                    editingId={editing?.id || null}
                    onSendNow={sendNow}
                    onEdit={editQueued}
                    onCancelEdit={() => {
                        setEditing(null);
                        setLoadText({ text: '', id: Date.now() });
                    }}
                    onRemove={(m) => {
                        if (editing?.id === m.id) setEditing(null);
                        removeQueued(chatId, m.id);
                    }}
                />
                <Composer
                    // A run started before a reload (or in another tab) still shows Stop, which always frees the chat.
                    running={running || !!serverRunning}
                    model={model}
                    claudeLock={claudeLock}
                    onModel={(m) => {
                        setModel(m);
                        setModelMut.mutate({ projectId, chatId, model: m });
                    }}
                    onSend={onComposerSend}
                    onTyped={guard.onTyped}
                    onFocusChange={(focused) => (focused ? guard.onFocus() : guard.onBlur())}
                    followUp={{ canSteer, behavior: ui.followUpBehavior }}
                    loadText={loadText}
                    editingQueued={!!editing}
                    onResume={queue.held && queue.items.length && !busy ? () => sendNow(queue.items[0]!) : undefined}
                    onSteerQueued={queue.items.length ? () => sendNow(queue.items[0]!) : undefined}
                    onEditLastQueued={
                        queue.items.length ? () => editQueued(queue.items[queue.items.length - 1]!) : undefined
                    }
                    onStop={() => {
                        c.stop();
                        stopMut.mutate({ chatId });
                    }}
                    initialText={prefill}
                    safety={safety}
                    approval={{ mode: approvalMode, grants }}
                    onApprovalMode={(m) => {
                        setApprovalMode(m);
                        approvalMut.mutate({ projectId, chatId, mode: m });
                    }}
                    onRevokeGrant={(key) => revokeMut.mutate({ projectId, chatId, ...(key ? { key } : {}) })}
                    onSafety={(s) => {
                        setSafety(s);
                        safetyMut.mutate({ projectId, chatId, safety: s });
                    }}
                    mode={mode}
                    onMode={(m) => {
                        setMode(m);
                        modeMut.mutate({ projectId, chatId, mode: m });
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
                            ? 'This chat is still running from before a reload. It appears when it finishes, or Stop it.'
                            : overlapBanner || limitBanner
                    }
                />
            </div>
        </div>
    );
}

/** The chat header: title, project crumb, Check / Push and panel toggles. */
/**
 * The chat's title in the header breadcrumb, as the reference app's: a click opens the chat menu (a chevron shows on
 * hover), a double-click renames in place (Enter or leaving the field saves, Esc cancels; an empty or unchanged title
 * changes nothing).
 */
function ChatTitle({ title, projectId, chatId }: { title: string; projectId: string; chatId: string }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const nav = useNavigate();
    const [renaming, setRenaming] = React.useState(false);
    const [confirmDelete, setConfirmDelete] = React.useState(false);
    const [menuOpen, setMenuOpen] = React.useState(false);
    const done = React.useRef(false);
    const openTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const rename = useMutation(
        trpc.chats.rename.mutationOptions({
            onSettled: () => qc.invalidateQueries({ queryKey: trpc.chats.get.queryKey({ projectId, chatId }) }),
        })
    );
    const del = useMutation(trpc.chats.delete.mutationOptions());
    const commit = (value: string) => {
        setRenaming(false);
        const next = value.trim();
        if (next && next !== title) rename.mutate({ projectId, chatId, title: next });
    };
    if (renaming)
        return (
            <input
                autoFocus
                dir="auto"
                aria-label="Chat title"
                defaultValue={title}
                onFocus={(e) => e.currentTarget.select()}
                onBlur={(e) => {
                    if (!done.current) commit(e.currentTarget.value);
                }}
                onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Enter') {
                        done.current = true;
                        commit(e.currentTarget.value);
                    } else if (e.key === 'Escape') {
                        e.preventDefault();
                        done.current = true;
                        setRenaming(false);
                    }
                }}
                className="w-72 max-w-full min-w-0 rounded-sm bg-transparent px-1 text-sm font-medium text-foreground ring-1 ring-ring/50 outline-none ring-inset focus:ring-ring"
            />
        );
    const startRename = () => {
        if (openTimer.current) clearTimeout(openTimer.current);
        done.current = false;
        setMenuOpen(false);
        setRenaming(true);
    };
    return (
        <MenuRoot
            open={menuOpen}
            onOpenChange={(o) => {
                // Opening is the click handler's call (so a double-click renames instead); closing is the menu's.
                if (o) return;
                setMenuOpen(false);
                setConfirmDelete(false);
            }}
        >
            <MenuTrigger
                render={
                    <button
                        type="button"
                        title={title}
                        aria-label={`Chat actions for ${title}`}
                        onClick={(e) => {
                            // The second click of a double-click doesn't toggle the menu (the reference app skips
                            // trailing double-clicks); a mouse click waits a beat for it, a keyboard press opens now.
                            if (e.detail > 1) return;
                            if (openTimer.current) clearTimeout(openTimer.current);
                            if (e.detail === 0) return setMenuOpen(true);
                            openTimer.current = setTimeout(() => setMenuOpen(true), 220);
                        }}
                        onDoubleClick={(e) => {
                            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                            startRename();
                        }}
                        className="group/title inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-sm text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden focus-visible:ring-inset"
                    />
                }
            >
                <h2 className="min-w-0 truncate text-foreground">{title}</h2>
                <ChevronDownIcon
                    aria-hidden
                    className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/title:opacity-100 group-focus-visible/title:opacity-100"
                />
            </MenuTrigger>
            <MenuContent align="start" sideOffset={4}>
                <MenuItem onClick={startRename}>
                    <PencilIcon /> Rename
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                    closeOnClick={confirmDelete}
                    onClick={() => {
                        if (!confirmDelete) return setConfirmDelete(true);
                        del.mutate(
                            { projectId, chatId },
                            { onSuccess: () => nav({ to: '/p/$projectId', params: { projectId } }) }
                        );
                    }}
                    className="text-destructive data-[highlighted]:text-destructive"
                >
                    <Trash2Icon /> {confirmDelete ? 'Click again to delete' : 'Delete chat'}
                </MenuItem>
            </MenuContent>
        </MenuRoot>
    );
}

export function ChatHeader({
    title,
    projectName,
    projectId,
    chatId,
}: {
    title: string;
    projectName: string;
    projectId: string;
    /** The open chat (absent on the new-chat screen, whose title isn't a chat yet). */
    chatId?: string;
}) {
    const ui = useUi();
    return (
        <header
            className={cn(
                'flex h-[var(--topbar-h)] shrink-0 items-center gap-2 px-3 sm:px-5',
                // The desktop app: the top bar drags the window (lib/desktop.ts); it keeps clear of macOS's traffic
                // lights when it's the leftmost bar, and of the window controls when it's the rightmost.
                isDesktop && 'drag-region',
                !ui.sidebarOpen &&
                    'ps-[max(0.75rem,var(--desktop-leading-inset))] sm:ps-[max(1.25rem,var(--desktop-leading-inset))]',
                isDesktop && !ui.panelOpen && 'wco:pr-[var(--workspace-native-controls-inset)]'
            )}
        >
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
                {chatId ? (
                    <ChatTitle title={title} projectId={projectId} chatId={chatId} />
                ) : (
                    <span className="truncate text-foreground">{title}</span>
                )}
            </div>
            <div className="ms-2 min-w-0 flex-1">
                <WorkspaceBar projectId={projectId} />
            </div>
            <div className="flex shrink-0 items-center gap-1">
                {/* Behind the instance: next to Push, where T3 puts Pull when a branch is behind (sync.tsx). */}
                <BehindIndicator projectId={projectId} />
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
    return async (text: string, model: ModelChoice | null, files: AttachmentFilePart[] = []) => {
        const chat = await create.mutateAsync({ projectId });
        queueDraft(chat.id, text, model, files);
        nav({ to: '/p/$projectId/c/$chatId', params: { projectId, chatId: chat.id } });
    };
}

export { describe };
