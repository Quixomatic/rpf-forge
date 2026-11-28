import { convertToModelMessages, isStepCount, streamText, tool, type ModelMessage, type ToolSet } from 'ai';
import { z } from 'zod';
import type { ForgeContext } from '../context.ts';
import { scrubSecrets, type Connection, type ModelSelection } from '../settings.ts';
import {
    titleFrom,
    type ChatContextState,
    type ChatRecord,
    type ForgeMessageMeta,
    type ForgeUIMessage,
} from '../store.ts';
import { fileTools } from './file-tools.ts';
import { askTool } from './ask.ts';
import { shellApproval, shellTool } from './shell.ts';
import { classifyCommand } from './commands.ts';
import { systemPrompt } from './prompt.ts';
import { effectiveModel, languageModel, modelInfo, needsKey } from './providers.ts';
import { existsSync, readFileSync } from 'node:fs';
import { sha } from '../ledger.ts';
import { costOf, priceFor, recordUsage, type Tokens } from '../usage.ts';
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
    readOutputTool,
    stripOldReasoning,
    trimTools,
    updateCleared,
    visibleFrom,
} from './context.ts';
import { compactChat, contextWindow, needsCompaction } from './compact.ts';
import { runClaudeTurn } from '../claude/turn.ts';

/**
 * One agent run (design §4): the chat's history from disk plus the new message, `streamText` with the project's
 * tools, streamed to the browser as the AI SDK UI message stream and persisted after every step.
 *
 * The server owns the history. The browser sends only its newest message: a user message starts a turn; a copy of
 * the last assistant message carries the user's approval answers, and only those answers (for approval requests
 * this server issued and still has pending) are taken from it. Model text can never approve anything.
 */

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

/**
 * Merges the browser's message into the stored chat.
 * @throws RunError for a message that is neither a new user turn nor an approval answer
 */
export function mergeIncoming(chat: ChatRecord, msg: ForgeUIMessage): void {
    const last = chat.messages[chat.messages.length - 1];
    if (msg.role === 'user') {
        if (chat.messages.some((m) => m.id === msg.id))
            throw new RunError(409, 'duplicate', 'That message was already sent');
        // Only text and file parts come from the user; anything else in a user message is dropped.
        const parts = msg.parts.filter((p) => p.type === 'text' || p.type === 'file');
        chat.messages.push({ id: msg.id, role: 'user', parts, metadata: { createdAt: new Date().toISOString() } });
        if (chat.title === 'New chat') {
            const t = parts.find((p) => p.type === 'text');
            chat.title = titleFrom(t && 'text' in t ? t.text : '');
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
        if (ctx.claude.limit?.blocked) throw new RunError(429, 'usage_limit', ctx.claude.limit.message);
        mergeIncoming(chat, body.message);
        chat.model = selection;
        ctx.store.saveChat(project.id, chat);
        ctx.bus.emit({ type: 'chats', projectId: project.id });
        return runClaudeTurn(ctx, project, chat, conn, selection);
    }
    mergeIncoming(chat, body.message);
    // "Always allow this session" on a command approval: remember its prefix for this chat (never for commands that
    // reach the instance; the rules decide that, not the browser).
    for (const part of (chat.messages[chat.messages.length - 1]?.parts || []) as any[]) {
        if (part.type !== 'tool-shell' || part.state !== 'approval-responded' || !part.approval?.approved) continue;
        if (part.approval.reason !== 'always') continue;
        const v = classifyCommand(String(part.input?.command || ''), project.path);
        if (v.kind === 'command' && !(chat.allowPrefixes || []).includes(v.prefix))
            chat.allowPrefixes = [...(chat.allowPrefixes || []), v.prefix];
    }
    chat.model = selection;
    ctx.store.saveChat(project.id, chat);
    ctx.bus.emit({ type: 'chats', projectId: project.id });

    // Compaction at 70% of the window (design §4.1), before the run. A failure leaves the history as it is: the run
    // still goes ahead, and the provider's own limit error says so if it really doesn't fit.
    if (needsCompaction(chat, contextWindow(conn, selection.model)))
        await compactChat(ctx, project.id, chat, selection).catch(() => null);

    const req = await modelRequest(ctx, project, chat, conn, selection);
    const { tools } = req;
    const facts = ctx.core.workspaceFacts(project.path);
    const hosts = (facts?.instances || []).map((u) => {
        try {
            return new URL(u).hostname;
        } catch {
            return u;
        }
    });
    const abort = new AbortController();
    ctx.runs.set(chat.id, abort);
    ctx.bus.emit({ type: 'run', projectId: project.id, chatId: chat.id, state: 'running' });

    const done = (state: 'idle' | 'error', error?: string) => {
        ctx.runs.delete(chat.id);
        ctx.bus.emit({ type: 'run', projectId: project.id, chatId: chat.id, state, error });
    };
    /** Persists the messages the stream produced so far (after each step and at the end). */
    const persist = (messages: ForgeUIMessage[]) => {
        const fresh = ctx.store.chat(project.id, chat.id);
        if (!fresh) return; // deleted mid-run
        fresh.messages = messages;
        fresh.model = selection;
        // What the model's context looked like (cleared outputs, loaded tools), so the next turn sends the same prefix.
        fresh.context = req.state();
        ctx.store.saveChat(project.id, fresh);
    };
    const startedAt = new Date().toISOString();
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
        // The command rules (design §5.3): read-only commands run, allowed prefixes run, rpf push is refused, the rest ask.
        toolApproval: { shell: shellApproval(project.path, hosts, chat.allowPrefixes || []) },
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
                    usage: { ...finalUsage, context: lastContext || tokens.input + tokens.output },
                };
            }
            return undefined;
        },
        onStepEnd: ({ messages }) => persist(messages),
        onFinish: ({ messages }) => {
            persist(messages);
            const last = messages[messages.length - 1];
            const fu = finalUsage as (Tokens & { cost: number | null }) | null;
            if (fu && last?.role === 'assistant')
                recordUsage(ctx.core.home, {
                    at: new Date().toISOString(),
                    projectId: project.id,
                    chatId: chat.id,
                    messageId: last.id,
                    kind: 'run',
                    connectionId: conn.id,
                    connectionKind: conn.kind,
                    model: selection.model,
                    ...fu,
                });
            if (ctx.runs.get(chat.id) === abort) done('idle');
        },
        onError: (e) => scrubSecrets(String((e as Error)?.message || e), [apiKey]),
    });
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
export async function modelRequest(
    ctx: ForgeContext,
    project: { id: string; path: string },
    chat: ChatRecord,
    conn: Connection,
    selection: ModelSelection
): Promise<ModelRequest> {
    const facts = ctx.core.workspaceFacts(project.path);
    const safety = chat.safety || { remoteWrites: false, browserWrites: false };
    const mcp = await ctx.mcp.tools(project.id, safety, chat.id);
    // Cleared tool outputs and loaded tools carry over between turns, so the request prefix stays stable.
    const cleared = new Set(chat.context?.cleared || []);
    const loaded = new Set(chat.context?.tools || []);
    // Every file write of this turn goes into the edit ledger (undo, diffs), keyed by the turn's user message.
    const turnId = [...chat.messages].reverse().find((m) => m.role === 'user')?.id || '';
    const onWrite = (rel: string, before: string | null, after: string | null) =>
        ctx.ledger.record(project.id, { chatId: chat.id, turnId, path: rel, kind: 'agent' }, before, after).editId;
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
                ...fileTools(project.path, onWrite),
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
    const systemText =
        systemPrompt(project.path, facts, ctx.core.agentGuide(), { deferred }) +
        (mcp.error ? `\n\nInstance tools are unavailable in this run (${mcp.error}). Work with the files only.` : '') +
        // Layer 5 (design §4): the summary of compacted turns, last so the stable layers above stay cacheable.
        (summary ? `\n\n# Summary of earlier turns (compacted)\n\n${summary}` : '');
    const stored = conn.models.find((m) => m.id === selection.model);
    const info = stored ? effectiveModel(conn.kind, stored) : modelInfo(conn.kind, selection.model);
    const images = imageMode(conn, info);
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
        messages: await convertToModelMessages(chat.messages.slice(visibleFrom(chat)), { tools }),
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
