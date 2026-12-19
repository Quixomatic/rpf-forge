import { convertToModelMessages, isStepCount, streamText, tool, type ModelMessage, type ToolSet } from 'ai';
import { z } from 'zod';
import type { ForgeContext } from '#src/server/context.ts';
import { scrubSecrets, type Connection, type ModelSelection } from '#src/server/settings.ts';
import {
    titleFrom,
    type ChatContextState,
    type ChatRecord,
    type ForgeMessageMeta,
    type ForgeUIMessage,
} from '#src/server/store.ts';
import { fileTools } from './file-tools.ts';
import { askTool } from './ask.ts';
import { shellTool } from './shell.ts';
import { byokToolApproval, grantsFromAnswers, type ByokApprovalEnv } from './byok-approval.ts';
import { addGrant, debugPorts } from './grants.ts';
import { systemPrompt } from './prompt.ts';
import { effectiveModel, languageModel, modelInfo, needsKey } from './providers.ts';
import { existsSync, readFileSync } from 'node:fs';
import { sha } from '#src/server/ledger.ts';
import { costOf, priceFor, recordUsage, type Tokens } from '#src/server/usage.ts';
import { resolveInRoot } from './sandbox.ts';
import {
    applyCleared,
    CORE_TOOLS,
    dedupeReads,
    deferredTools,
    imageMode,
    loadToolsTool,
    markCacheTail,
    placeImages,
    imageFormatFor,
    readOutputTool,
    stripOldReasoning,
    trimTools,
    updateCleared,
    visibleFrom,
} from './context.ts';
import { compactChat, contextWindow, needsCompaction } from './compact.ts';
import { runClaudeTurn } from '#src/server/claude/turn.ts';
import { reissueExpiredApprovals } from '#src/server/approvals.ts';
import { expandSkillsInline, listSkills } from '#src/server/skills.ts';
import { proposePlanTool, todoTool, withPlanChecks } from './plan-tools.ts';
import { attachmentsDir, readAttachment, shapeUserMessages } from '#src/server/attachments.ts';
import { splitSteers } from '#src/shared/steers.ts';
import {
    ATTACHMENT_SCHEME,
    attachmentIdOf,
    attachmentLimitError,
    type AttachmentMeta,
} from '#src/shared/attachments.ts';
import {
    PLAN_CAPTURED,
    PLAN_MODE_INSTRUCTIONS,
    checkPlanText,
    notePlanWrite,
    saveCapturedPlan,
} from '#src/server/plans.ts';
import { childWriteGuard, delegateTools, subagentLayer, subagentOf } from '#src/server/subagents.ts';
import { behindWarning } from '#src/server/sync.ts';

/**
 * One agent run (design §4): the chat's history from disk plus the new message, `streamText` with the project's
 * tools, streamed to the browser as the AI SDK UI message stream and persisted after every step.
 *
 * The server owns the history. The browser sends only its newest message: a user message starts a turn; a copy of
 * the last assistant message carries the user's approval answers, and only those answers (for approval requests
 * this server issued and still has pending) are taken from it. Model text can never approve anything.
 */

/** What the chat says when an answered approval no longer verifies; the request is issued again with it. */
export const APPROVAL_EXPIRED = 'This approval expired. Approve the step again to run it.';

/** A runaway guard, not a budget (decision 10). */
export const STEP_CAP = 60;

export interface ChatRequest {
    projectId: string;
    chatId: string;
    message: ForgeUIMessage;
    /** The chat's picker, when the user changed it before sending. */
    model?: ModelSelection;
}

/** An error the endpoint returns as JSON with a code the UI turns into a banner. */
export class RunError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string
    ) {
        super(message);
    }
}

/**
 * Applies the user's answers to the agent's `ask` questions (from the browser's copy of the last assistant message).
 * @returns true when at least one open question was answered
 */
export function applyAnswers(stored: ForgeUIMessage, incoming: ForgeUIMessage): boolean {
    let answered = false;
    for (const part of stored.parts as any[]) {
        if (part.type !== 'tool-ask' || part.state !== 'input-available') continue;
        const match = (incoming.parts as any[]).find((p) => p.toolCallId === part.toolCallId);
        const answer = match?.state === 'output-available' ? match.output?.answer : undefined;
        if (typeof answer !== 'string') continue;
        part.state = 'output-available';
        part.output = { answer: answer.slice(0, 2000) };
        answered = true;
    }
    return answered;
}

/**
 * Applies the user's approval answers from the browser's copy of the last assistant message to the stored one.
 * @returns true when at least one pending approval was answered
 */
export function applyApprovals(stored: ForgeUIMessage, incoming: ForgeUIMessage): boolean {
    let answered = false;
    for (const part of stored.parts as any[]) {
        if (part.state !== 'approval-requested' || !part.approval) continue;
        const match = (incoming.parts as any[]).find(
            (p) => p.toolCallId === part.toolCallId && p.approval?.id === part.approval.id
        );
        if (!match || match.state !== 'approval-responded' || typeof match.approval.approved !== 'boolean') continue;
        part.state = 'approval-responded';
        part.approval = {
            ...part.approval,
            approved: match.approval.approved,
            ...(match.approval.reason ? { reason: String(match.approval.reason).slice(0, 500) } : {}),
        };
        answered = true;
    }
    return answered;
}

/** Tool part states that already pair the call with a result the model request can carry. */
const SETTLED = new Set(['output-available', 'output-error', 'output-denied']);

/**
 * The synthetic result for a tool call that ended without one, by how it was left.
 * @param part the unsettled UI tool part
 */
function unsettledReason(part: any): string {
    if (part.type === 'tool-ask') return 'Not answered: the user sent a new message instead.';
    if (part.state === 'approval-requested')
        return 'Not run: the approval was never answered (the user sent a new message instead).';
    if (part.state === 'approval-responded')
        return 'Interrupted: the approved call never ran (the run stopped or Forge restarted). Run it again if it is still needed.';
    return 'Interrupted: the call never finished (the run stopped or Forge restarted). Check its effect before repeating it.';
}

/**
 * Gives every tool call that ended without a result a synthetic error result, so the history stays a valid model
 * request (the AI SDK refuses a request with a tool call and no result: "Tool result is missing"). A call is left
 * open when its run stopped or failed, Forge restarted mid-call, or an approval or question was never answered.
 * The reference app does the same with its turn items: unfinished ones become "interrupted" when the turn ends.
 * Denied approvals already carry a result (execution denied) and are left alone.
 * Runs on every request (mergeIncoming), so chats stored before this rule heal on the next send.
 * @param chat the stored chat (changed in place)
 * @param keepLast leave the newest message alone (it is the one whose approvals or answers are being applied)
 * @returns how many calls were settled
 */
export function settleOpenToolCalls(chat: ChatRecord, keepLast: boolean): number {
    let n = 0;
    const upTo = keepLast ? chat.messages.length - 1 : chat.messages.length;
    for (let i = 0; i < upTo; i++) {
        const m = chat.messages[i]!;
        if (m.role !== 'assistant') continue;
        for (const part of m.parts as any[]) {
            const isTool =
                typeof part.type === 'string' && (part.type.startsWith('tool-') || part.type === 'dynamic-tool');
            if (!isTool || SETTLED.has(part.state)) continue;
            if (part.state === 'approval-responded' && part.approval?.approved === false) continue;
            part.errorText = unsettledReason(part);
            part.state = 'output-error';
            // The request/answer pair would be replayed as a pending approval response; the error result replaces it.
            delete part.approval;
            if (part.input === undefined) part.input = {};
            n++;
        }
    }
    return n;
}

/**
 * The parts of a message the user sent (a new turn or a steer). Only text parts and stored attachments (file parts
 * naming a `forge-attachment:` this project's store has) come from the user; anything else, and bytes or URLs in a
 * file part, is dropped.
 * @param raw the message's parts as the browser sent them
 * @param attachment the project's attachment lookup
 * @returns the kept parts and the attachments they name
 * @throws RunError when the attachments go over the limits
 */
export function userParts(
    raw: any[],
    attachment: (id: string) => AttachmentMeta | null
): { parts: ForgeUIMessage['parts']; files: AttachmentMeta[] } {
    const files: AttachmentMeta[] = [];
    const parts = raw.flatMap((p: any): ForgeUIMessage['parts'] => {
        if (p?.type === 'text') return [{ type: 'text', text: String(p.text ?? '') }];
        if (p?.type !== 'file') return [];
        const id = attachmentIdOf(p.url);
        const a = id ? attachment(id) : null;
        if (!a) return [];
        files.push(a);
        return [{ type: 'file', mediaType: a.mimeType, filename: a.name, url: `${ATTACHMENT_SCHEME}${a.id}` }];
    });
    const limit = attachmentLimitError(files);
    if (limit) throw new RunError(400, 'attachments', limit);
    return { parts, files };
}

/**
 * Merges the browser's message into the stored chat.
 * @throws RunError for a message that is neither a new user turn nor an approval answer
 */
export function mergeIncoming(
    chat: ChatRecord,
    msg: ForgeUIMessage,
    attachment: (id: string) => AttachmentMeta | null = () => null
): void {
    // Calls left open in earlier messages (or in the newest one, when a new turn starts) get a result first.
    settleOpenToolCalls(chat, msg.role !== 'user');
    const last = chat.messages[chat.messages.length - 1];
    if (msg.role === 'user') {
        if (chat.messages.some((m) => m.id === msg.id))
            throw new RunError(409, 'duplicate', 'That message was already sent');
        const { parts, files } = userParts(msg.parts as any[], attachment);
        chat.messages.push({ id: msg.id, role: 'user', parts, metadata: { createdAt: new Date().toISOString() } });
        if (chat.title === 'New chat') {
            const t = parts.find((p) => p.type === 'text');
            chat.title = titleFrom(t && 'text' in t ? t.text : files[0]?.name || '');
        }
        return;
    }
    if (msg.role === 'assistant' && last && last.id === msg.id && last.role === 'assistant') {
        const approvals = applyApprovals(last, msg);
        const answers = applyAnswers(last, msg);
        if (!approvals && !answers) throw new RunError(409, 'no_pending_approval', 'Nothing is waiting for approval');
        return;
    }
    throw new RunError(400, 'bad_message', 'Expected a user message or an approval answer');
}

/**
 * The attachment lookup mergeIncoming checks file parts against: this project's store.
 * @param ctx the server context
 * @param projectId the project
 */
export function attachmentLookup(ctx: ForgeContext, projectId: string): (id: string) => AttachmentMeta | null {
    return (id) => readAttachment(ctx.core.home, projectId, id);
}

/**
 * Handles POST /api/chat: validates, merges, runs, and returns the UI message stream response.
 * @param ctx the server context
 * @param body the parsed request body
 */
export async function runChat(ctx: ForgeContext, body: ChatRequest): Promise<Response> {
    const project = ctx.store.project(body.projectId);
    if (!project) throw new RunError(404, 'no_project', 'Unknown project');
    const chat = ctx.store.chat(project.id, body.chatId);
    if (!chat) throw new RunError(404, 'no_chat', 'Unknown chat');
    if (ctx.runs.has(chat.id)) throw new RunError(409, 'running', 'This chat is already running');

    const selection = body.model || chat.model || ctx.settings.defaultChatModel(project.id);
    if (!selection) throw new RunError(400, 'no_model', 'Connect a provider in Settings to start chatting');
    const settings = ctx.settings.read();
    const conn = settings.connections.find((c) => c.id === selection.connectionId && c.enabled);
    if (!conn) throw new RunError(400, 'no_connection', 'The chat’s connection is missing or turned off');
    if (conn.kind === 'mock' && !ctx.devMock)
        throw new RunError(400, 'no_connection', 'The replay model is for development only');
    const apiKey = ctx.settings.key(conn.id);
    if (needsKey(conn.kind) && !apiKey) throw new RunError(400, 'no_key', `Add a key for ${conn.name} in Settings`);

    // Claude subscription turns answer approvals inside the running stream (chats.answerSdk), so only a new user
    // message starts one.
    if (conn.kind === 'claude-subscription') {
        if (body.message.role !== 'user')
            throw new RunError(409, 'no_pending_approval', 'Claude approvals are answered while the turn runs');
        const limit = ctx.claude.limitFor(conn.id);
        if (limit?.blocked) throw new RunError(429, 'usage_limit', limit.message);
        // A chat's Claude session lives in the config folder it started in: it continues only on a connection that
        // shares that folder (the reference app's rule), never under another account.
        if (
            chat.sdkSessionId &&
            chat.sdkContinuationKey &&
            chat.sdkContinuationKey !== ctx.claude.continuationKey(conn)
        )
            throw new RunError(
                409,
                'claude_account_mismatch',
                `This chat's Claude session belongs to another Claude account (config folder). Pick a Claude connection that shares it, or start a new chat to use ${conn.name}.`
            );
        mergeIncoming(chat, body.message, attachmentLookup(ctx, project.id));
        chat.model = selection;
        ctx.store.saveChat(project.id, chat);
        ctx.bus.emit({ type: 'chats', projectId: project.id });
        return runClaudeTurn(ctx, project, chat, conn, selection);
    }
    mergeIncoming(chat, body.message, attachmentLookup(ctx, project.id));
    // An approval signed under a key this server no longer has (the key file was removed or replaced) would fail
    // inside streamText with a raw signature error. Issue it again instead and ask for a fresh answer.
    if (body.message.role === 'assistant' && reissueExpiredApprovals(ctx.approvalSecret, chat.messages.at(-1))) {
        ctx.store.saveChat(project.id, chat);
        ctx.bus.emit({ type: 'chats', projectId: project.id });
        throw new RunError(409, 'approval_expired', APPROVAL_EXPIRED);
    }
    // The approval policy (byok-approval.ts) for this run: the chat's mode and grants, the rpf tools' classes, the
    // agent browser's debugging port.
    // A sub-agent's chat follows its parent's mode and grants (as Claude sub-agents share the parent's gate).
    const owner = (chat.lineage && ctx.store.chat(project.id, chat.lineage.parentChatId)) || chat;
    const approvalEnv: ByokApprovalEnv = {
        ctx,
        project,
        chat: owner,
        hosts: instanceHosts(ctx.core.workspaceFacts(project.path)),
        debugPorts: debugPorts(await ctx.browsers.endpoint(project.id).catch(() => '')),
        mcpReadOnly: await mcpReadOnlyLookup(ctx, project.id),
    };
    // "Allow for this chat" on an approval: the grant is worked out again from the call (never taken from the browser).
    for (const key of await grantsFromAnswers(approvalEnv, (chat.messages.at(-1)?.parts || []) as any[]))
        if (owner === chat) {
            if (!(chat.grants || []).some((g) => g.key === key))
                chat.grants = [...(chat.grants || []), { key, at: new Date().toISOString() }];
        } else addGrant(ctx, project.id, owner.id, key);
    chat.model = selection;
    ctx.store.saveChat(project.id, chat);
    ctx.bus.emit({ type: 'chats', projectId: project.id });

    // Compaction at 70% of the window (design §4.1), before the run. A failure leaves the history as it is: the run
    // still goes ahead, and the provider's own limit error says so if it really doesn't fit.
    if (needsCompaction(chat, contextWindow(conn, selection.model)))
        await compactChat(ctx, project.id, chat, selection).catch(() => null);

    const req = await modelRequest(ctx, project, chat, conn, selection);
    const { tools } = req;
    const abort = new AbortController();
    ctx.runs.set(chat.id, abort);
    ctx.bus.emit({ type: 'run', projectId: project.id, chatId: chat.id, state: 'running' });

    // The run's error, kept until the end: the final persist would otherwise drop the metadata done() wrote, and an
    // approval continuation that failed at once left an empty bubble with no reason (2026-11-28, GLM 5.3 Flash).
    let runError = '';
    const done = (state: 'idle' | 'error', error?: string) => {
        if (state === 'error' && error) runError = error.slice(0, 500);
        ctx.runs.delete(chat.id);
        // Keep the failure on the turn's message, so the sidebar can say Failed after the stream is gone.
        if (state === 'error' && error) {
            const fresh = ctx.store.chat(project.id, chat.id);
            const last = fresh?.messages.at(-1);
            if (fresh && last?.role === 'assistant') {
                last.metadata = { ...(last.metadata || {}), error: error.slice(0, 500) };
                ctx.store.saveChat(project.id, fresh);
            }
        }
        ctx.bus.emit({ type: 'run', projectId: project.id, chatId: chat.id, state, error });
    };
    /** Persists the messages the stream produced so far (after each step and at the end). */
    const persist = (messages: ForgeUIMessage[]) => {
        const fresh = ctx.store.chat(project.id, chat.id);
        if (!fresh) return; // deleted mid-run
        const last = messages.at(-1);
        if (runError && last?.role === 'assistant')
            last.metadata = { ...(last.metadata || {}), error: runError } as ForgeMessageMeta;
        fresh.messages = messages;
        fresh.model = selection;
        // What the model's context looked like (cleared outputs, loaded tools), so the next turn sends the same prefix.
        fresh.context = req.state();
        ctx.store.saveChat(project.id, fresh);
    };
    // An approval answer continues the same assistant message in a new stream (a "segment"): the message keeps the
    // turn's first start time and sums every segment's usage (usage.jsonl gets one row per segment).
    const prior =
        body.message.role === 'assistant'
            ? (chat.messages.at(-1)?.metadata as ForgeMessageMeta | undefined)
            : undefined;
    const startedAt = prior?.createdAt || new Date().toISOString();
    /** Parts the message had before this segment (an empty segment adds none). */
    const partsBefore = body.message.role === 'assistant' ? chat.messages.at(-1)?.parts.length || 0 : 0;
    // The context the next run sends, as the reference app's chip counts it: the last model call's input + output
    // (a run's input total sums every step and overstates it many times over).
    let lastContext = 0;
    let finalUsage: (Tokens & { cost: number | null }) | null = null;
    const price = priceFor(settings, conn.kind, selection.model);

    const result = streamText({
        model: languageModel(conn, selection.model, apiKey),
        system: req.system,
        messages: req.messages,
        prepareStep: req.prepareStep,
        tools,
        activeTools: req.activeTools() as any,
        // OpenAI caches stable prefixes automatically; a per-chat key keeps a chat's requests on the same cache.
        ...(conn.kind === 'openai' ? { providerOptions: { openai: { promptCacheKey: `forge-${chat.id}` } } } : {}),
        stopWhen: isStepCount(STEP_CAP),
        // The approval policy (agent/approval-policy.ts): the chat's mode and grants decide shell commands, deletes
        // and rpf tools; rpf push is refused; the never-automatic list always asks.
        toolApproval: byokToolApproval(approvalEnv) as any,
        abortSignal: abort.signal,
        // Approval requests are signed, so an approval replayed from the browser must be one this server issued.
        experimental_toolApprovalSecret: ctx.approvalSecret,
        onError: ({ error }) => done('error', scrubSecrets(String((error as Error)?.message || error), [apiKey])),
    });
    // Runs to the end even if the tab closes or reloads: the messages are on disk when it comes back.
    result.consumeStream();

    return result.toUIMessageStreamResponse<ForgeUIMessage>({
        originalMessages: chat.messages,
        generateMessageId: () => crypto.randomUUID(),
        sendReasoning: true,
        messageMetadata: ({ part }): ForgeMessageMeta | undefined => {
            if (part.type === 'start') return { model: selection, createdAt: startedAt };
            if (part.type === 'finish-step') {
                const u: any = (part as any).usage;
                const step = (u?.inputTokens ?? 0) + (u?.outputTokens ?? 0);
                if (step) lastContext = step;
                return undefined;
            }
            if (part.type === 'finish') {
                const u = part.totalUsage;
                const tokens: Tokens = {
                    input: u.inputTokens ?? 0,
                    cachedInput: u.inputTokenDetails?.cacheReadTokens ?? 0,
                    output: u.outputTokens ?? 0,
                    reasoning: u.outputTokenDetails?.reasoningTokens ?? 0,
                };
                finalUsage = { ...tokens, cost: costOf(tokens, price) };
                return {
                    model: selection,
                    createdAt: startedAt,
                    finishedAt: new Date().toISOString(),
                    usage: {
                        ...sumUsage(prior?.usage, finalUsage),
                        context: lastContext || tokens.input + tokens.output,
                    },
                };
            }
            return undefined;
        },
        onStepEnd: ({ messages }) => persist(messages),
        onFinish: ({ messages }) => {
            const tail = messages[messages.length - 1];
            // Plan mode: a plan the model proposed is saved to .plans/ and its call answered before the save below.
            if (tail?.role === 'assistant') captureProposedPlans(ctx, project, chat.id, tail);
            // A run that ended without adding anything and without an error would show an empty bubble: say so.
            if (!runError && tail?.role === 'assistant' && !abort.signal.aborted && !hasContent(tail, partsBefore))
                runError = 'The model returned an empty response. Send your message again to retry.';
            persist(messages);
            const last = messages[messages.length - 1];
            const fu = finalUsage as (Tokens & { cost: number | null }) | null;
            if (fu && last?.role === 'assistant')
                recordUsage(ctx.core.home, {
                    at: new Date().toISOString(),
                    projectId: project.id,
                    chatId: chat.id,
                    // A sub-agent's run: its row carries the parent, whose cost includes it.
                    ...(chat.lineage ? { parentChatId: chat.lineage.parentChatId } : {}),
                    messageId: last.id,
                    kind: 'run',
                    connectionId: conn.id,
                    connectionKind: conn.kind,
                    model: selection.model,
                    ...fu,
                });
            if (ctx.runs.get(chat.id) === abort) done(runError ? 'error' : 'idle', runError || undefined);
        },
        onError: (e) => scrubSecrets(String((e as Error)?.message || e), [apiKey]),
    });
}

/**
 * Saves the plans a plan-mode run proposed (`propose_plan` calls, which have no execute: the run stopped at them) to
 * `.plans/<slug>.md`, records them, and answers each call with where it went and the reference app's "captured" text,
 * so the history stays a valid request for the next turn.
 * @param ctx the server context
 * @param project the project
 * @param chatId the chat
 * @param m the run's assistant message (changed in place)
 * @returns how many plans were saved
 */
export function captureProposedPlans(
    ctx: ForgeContext,
    project: { id: string; path: string },
    chatId: string,
    m: ForgeUIMessage
): number {
    const chat = ctx.store.chat(project.id, chatId);
    const turnId = chat ? [...chat.messages].reverse().find((x) => x.role === 'user')?.id || '' : '';
    let n = 0;
    for (const part of m.parts as any[]) {
        if (part.type !== 'tool-propose_plan' || part.state !== 'input-available') continue;
        const markdown = String(part.input?.markdown || '').trim();
        if (!markdown) {
            part.state = 'output-error';
            part.errorText = 'The plan was empty.';
            continue;
        }
        const saved = saveCapturedPlan(ctx, project, chatId, turnId, markdown);
        part.state = 'output-available';
        part.output = { path: saved.path, captured: true, message: PLAN_CAPTURED };
        n++;
    }
    return n;
}

/**
 * A message's usage after one more segment: tokens and cost added to what earlier segments of the same message
 * recorded. Cost stays null when neither segment has a price.
 * @param before the message's stored usage (undefined for its first segment)
 * @param seg this segment's tokens and cost
 * @returns the summed usage (without `context`, which is always the latest call's)
 */
export function sumUsage(
    before: ForgeMessageMeta['usage'] | undefined,
    seg: Tokens & { cost: number | null }
): Tokens & { cost: number | null } {
    if (!before) return { ...seg };
    const cost = before.cost == null && seg.cost == null ? null : Number(before.cost || 0) + Number(seg.cost || 0);
    return {
        input: (before.input || 0) + seg.input,
        cachedInput: (before.cachedInput || 0) + seg.cachedInput,
        output: (before.output || 0) + seg.output,
        reasoning: (before.reasoning || 0) + seg.reasoning,
        cost,
    };
}

/**
 * Whether a segment added anything the user can see: text, reasoning or a tool call past the parts the message
 * already had (step markers don't count).
 * @param m the assistant message
 * @param from how many parts it had before the segment
 */
export function hasContent(m: ForgeUIMessage, from: number): boolean {
    return (m.parts as any[])
        .slice(from)
        .some((p) => p.type !== 'step-start' && !(p.type === 'text' && !p.text?.trim()));
}

/** What one run sends the model, before the provider package turns it into its own request body. */
export interface ModelRequest {
    system: string | { role: 'system'; content: string; providerOptions?: any };
    messages: ModelMessage[];
    tools: ToolSet;
    /** The tools sent on the next step (core tools plus the ones `load_tools` loaded). */
    activeTools: () => string[];
    /** The per-step pass over the history (images, cleared outputs, old reasoning, cache marks). */
    prepareStep: (o: { messages: ModelMessage[]; stepNumber: number }) => {
        messages: ModelMessage[];
        activeTools: string[];
    };
    /** The chat's context state to persist with its messages. */
    state: () => ChatContextState;
}

/**
 * Assembles everything that shapes the model request of one run: the system layers, the tool set (file tools, rpf's
 * MCP tools, ask, shell, read_output, load_tools) with its output shaping, the visible history, and the per-step pass.
 * Exported so the context budget replay (test/budget.ts) measures exactly what a run would send.
 * @param ctx the server context
 * @param project the project (id and folder)
 * @param chat the chat, with the new user message already merged
 * @param conn the connection the run uses
 * @param selection the chat's model
 */
/**
 * The user messages with their `$skill` mentions followed by the skills' instructions (BYOK models have no skill
 * loader; the reference app's providers all load skills natively). The stored chat keeps the text as typed.
 * @param messages the visible history
 * @param projectPath the project folder (its .claude/skills)
 * @param bundledDir rpf's bundled skills folder
 * @returns new message objects where a mention was expanded, the same ones elsewhere
 */
function withSkillsInline(
    messages: ForgeUIMessage[],
    projectPath: string,
    bundledDir: string | undefined
): ForgeUIMessage[] {
    // Cheap check first: listing skills reads folders, and most prompts mention none.
    const anyMention = messages.some(
        (m) => m.role === 'user' && m.parts.some((p: any) => p.type === 'text' && /\p{Sc}[a-zA-Z]/u.test(p.text))
    );
    if (!anyMention) return messages;
    const skills = listSkills(projectPath, bundledDir);
    if (!skills.length) return messages;
    return messages.map((m) =>
        m.role !== 'user'
            ? m
            : {
                  ...m,
                  parts: m.parts.map((p: any) =>
                      p.type === 'text' ? { ...p, text: expandSkillsInline(p.text, skills) } : p
                  ),
              }
    );
}

export async function modelRequest(
    ctx: ForgeContext,
    project: { id: string; path: string },
    chat: ChatRecord,
    conn: Connection,
    selection: ModelSelection
): Promise<ModelRequest> {
    const facts = ctx.core.workspaceFacts(project.path);
    const safety = chat.safety || { remoteWrites: false, browserWrites: false };
    // Plan mode (the reference app's interaction mode): read-only tools, propose_plan, and the plan-mode layer.
    const planMode = chat.interactionMode === 'plan';
    // Cleared tool outputs and loaded tools carry over between turns, so the request prefix stays stable.
    const cleared = new Set(chat.context?.cleared || []);
    const loaded = new Set(chat.context?.tools || []);
    // A sub-agent's chat (§8): its role's tools, its ownership guard, its own browser page and its layer.
    const sub = chat.lineage ? subagentOf(ctx, project.id, chat) : null;
    // Every file write of this turn goes into the edit ledger (undo, diffs), keyed by the turn's user message. A
    // sub-agent's writes are keyed by its parent's turn and carry the parent, so the parent's undo covers them.
    const turnId = chat.lineage
        ? chat.lineage.parentTurnId
        : [...chat.messages].reverse().find((m) => m.role === 'user')?.id || '';
    const onWrite = (rel: string, before: string | null, after: string | null) => {
        const id = ctx.ledger.record(
            project.id,
            {
                chatId: chat.id,
                turnId,
                path: rel,
                kind: 'agent',
                ...(chat.lineage ? { parentChatId: chat.lineage.parentChatId } : {}),
            },
            before,
            after
        ).editId;
        // A plan file (.plans/*.md with the marker) gets its record on this chat.
        notePlanWrite(ctx, project.id, chat.id, turnId, rel, after);
        return id;
    };
    // The model's vision decides how images reach it (attachments, screenshots, ref_view).
    const stored = conn.models.find((m) => m.id === selection.model);
    const info = stored ? effectiveModel(conn.kind, stored) : modelInfo(conn.kind, selection.model);
    const images = imageMode(conn, info);
    // rpf's local creates (scaffold_component) land in the same ledger as creations.
    const mcp = await ctx.mcp.tools(
        project.id,
        safety,
        chat.id,
        (rel, text) => {
            onWrite(rel, null, text);
        },
        planMode,
        {
            vision: images !== 'none',
            imageFormat: imageFormatFor(conn),
            chatModel: selection,
            ...(sub ? { child: { pageKey: sub.pageKey, role: sub.role, owns: sub.owns } } : {}),
        }
    );
    // The current content hash of a project file (for "unchanged since your last read").
    const fileHash = (rel: string) => {
        try {
            const { abs } = resolveInRoot(project.path, rel);
            return existsSync(abs) ? sha(readFileSync(abs, 'utf8')) : null;
        } catch {
            return null;
        }
    };
    const tools: ToolSet = trimTools(
        dedupeReads(
            {
                // The chat attachment store is readable too (T3 hands agents attachment paths to read). A sub-agent's
                // writes pass its ownership guard.
                ...fileTools(
                    project.path,
                    onWrite,
                    [attachmentsDir(ctx.core.home, project.id)],
                    sub ? childWriteGuard(sub) : undefined,
                    // Behind the instance: the write's result tells the model (the last check only, no instance call).
                    (rel) => behindWarning(ctx.sync?.last(project.id), rel)
                ),
                ...mcp.tools,
                ask: askTool,
                shell: shellTool(ctx, project.id),
            },
            chat,
            fileHash,
            sha,
            cleared
        ),
        ctx.ledger,
        project.id
    );
    tools.read_output = readOutputTool(ctx.ledger, project.id);
    tools.todo = todoTool;
    // A research sub-agent's tool set has no writes at all (the guard would refuse them anyway).
    if (sub?.role === 'research')
        for (const name of ['write_file', 'edit_file', 'rename_path', 'delete_path']) delete tools[name];
    // The parent's delegation tools (BYOK app-owned sub-agents); sub-agents do the work themselves.
    const delegating = !planMode && !chat.lineage;
    if (delegating) Object.assign(tools, delegateTools(ctx, project, chat.id, turnId, selection));
    if (planMode) {
        // Read-only: the file tools that write go, and propose_plan is how the turn ends (Claude: ExitPlanMode).
        for (const name of ['write_file', 'edit_file', 'rename_path', 'delete_path']) delete tools[name];
        tools.propose_plan = proposePlanTool;
    } else
        withPlanChecks(tools, async (rel) => {
            const { abs } = resolveInRoot(project.path, rel);
            if (!existsSync(abs)) return null;
            const id = ctx.store.chat(project.id, chat.id)?.plans?.find((p) => p.path === rel)?.id;
            if (!id) return null;
            return { id, problems: await checkPlanText(ctx, project, chat.id, readFileSync(abs, 'utf8')) };
        });
    // Development only (replay model + the scripted workspace engine): a dry-run-only workspace_push with the MCP
    // wrapper's result shape, so the push plan card can be shown and tested without an instance.
    if (
        conn.kind === 'mock' &&
        !tools.workspace_push &&
        ctx.core.workspace &&
        process.env.FORGE_DEV_MOCK_PUSH === '1'
    ) {
        const engine = ctx.core.workspace;
        tools.workspace_push = tool({
            description: 'Dry-run a push of the workspace (development engine).',
            inputSchema: z.object({ dryRun: z.literal(true).default(true) }),
            execute: async () => ({ result: await engine.push(project.path, { dryRun: true }) }),
        });
    }
    const deferred = deferredTools(tools);
    tools.load_tools = loadToolsTool(
        deferred.map((t) => t.name),
        loaded
    );
    const activeTools = () => Object.keys(tools).filter((n) => CORE_TOOLS.has(n) || loaded.has(n));

    const summary = chat.compactions?.filter((x) => x.source !== 'claude').at(-1)?.summary;
    // Layer 2 (rpf's orientation): cached by rpf per workspace, so it is byte-identical across runs unless the
    // instance or the catalog changed.
    const orientation = ctx.core.orientation ? await ctx.core.orientation(project.path).catch(() => '') : '';
    const systemText =
        systemPrompt(project.path, facts, ctx.core.agentGuide(), {
            deferred,
            orientation,
            ...(delegating ? { subagents: 'byok' as const } : {}),
        }) +
        // A sub-agent's own layer (role, paths, page, the ownership rules, the final report): after the stable layers.
        (sub ? `\n\n---\n\n${subagentLayer(sub)}` : '') +
        (mcp.error ? `\n\nInstance tools are unavailable in this run (${mcp.error}). Work with the files only.` : '') +
        // Plan mode's instruction (the reference app's, for providers without a native plan mode): after the stable
        // layers, so a mode change only changes the tail.
        (planMode ? `\n\n---\n\n${PLAN_MODE_INSTRUCTIONS}` : '') +
        // Layer 5 (design §4): the summary of compacted turns, last so the stable layers above stay cacheable.
        (summary ? `\n\n# Summary of earlier turns (compacted)\n\n${summary}` : '');
    const store = (full: string) => ctx.ledger.putText(project.id, full)!;
    return {
        // Anthropic caches explicitly: a breakpoint after the system layers, and one on the newest message each step
        // (markCacheTail). Other providers cache stable prefixes on their own, which the fixed layer order, batched
        // clearing and the deterministic image pass keep stable.
        system:
            conn.kind === 'anthropic'
                ? {
                      role: 'system',
                      content: systemText,
                      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
                  }
                : systemText,
        messages: await convertToModelMessages(
            // Attachments (saved-path lines, images where the model sees them) and `@ref:` context envelopes. A Claude
            // turn's steers become user messages where they were sent (a chat can move from Claude to BYOK).
            shapeUserMessages(
                withSkillsInline(
                    splitSteers(chat.messages.slice(visibleFrom(chat))),
                    project.path,
                    ctx.core.skillsDir?.()
                ),
                { home: ctx.core.home, projectId: project.id, dir: project.path, vision: images !== 'none' }
            ),
            { tools }
        ),
        prepareStep: ({ messages }) => {
            updateCleared(messages, cleared);
            let shaped = stripOldReasoning(applyCleared(messages, cleared, store));
            // Only the newest screenshot stays an image, placed the way the provider can carry it.
            shaped = placeImages(shaped, images);
            if (conn.kind === 'anthropic') shaped = markCacheTail(shaped);
            return { messages: shaped, activeTools: activeTools() };
        },
        tools,
        activeTools,
        state: () => ({ cleared: [...cleared], tools: [...loaded] }),
    };
}

/**
 * The instance host names of a workspace (commands and requests naming them reach the instance).
 * @param facts the workspace facts (null: none)
 */
function instanceHosts(facts: { instances?: string[] } | null): string[] {
    return (facts?.instances || []).map((u) => {
        try {
            return new URL(u).hostname;
        } catch {
            return u;
        }
    });
}

/**
 * rpf tool name → its readOnlyHint, from the project's MCP listing (undefined for names that aren't rpf tools).
 * @param ctx the server context
 * @param projectId the project
 */
async function mcpReadOnlyLookup(ctx: ForgeContext, projectId: string): Promise<(name: string) => boolean | undefined> {
    const defs = await ctx.mcp.definitions(projectId).catch(() => null);
    const info = new Map((defs || []).map((d) => [d.name, d.readOnly] as const));
    return (name) => info.get(name);
}
