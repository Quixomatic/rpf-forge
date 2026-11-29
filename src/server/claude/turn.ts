import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createUIMessageStream, createUIMessageStreamResponse, type UIMessageStreamWriter } from 'ai';
import type { HookCallback, SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ForgeContext } from '../context.ts';
import type { Connection, ModelSelection } from '../settings.ts';
import type { ChatRecord, ForgeMessageMeta, ForgeUIMessage, ProjectEntry } from '../store.ts';
import { lineStat } from '../agent/file-tools.ts';
import { resolveInRoot } from '../agent/sandbox.ts';
import { attachmentsDir, claudeAttachmentContent } from '../attachments.ts';
import { systemPrompt } from '../agent/prompt.ts';
import { recordUsage } from '../usage.ts';
import { CLAUDE_TOOLS, DISALLOWED_TOOLS, RPF_SERVER, WRITE_TOOLS, claudePlanTools, makeGate, uiTool } from './gate.ts';
import { PLAN_CAPTURED, checkPlanText, notePlanWrite, saveCapturedPlan } from '../plans.ts';
import { problemsText } from '../../../../forge-core/src/plans.ts';
import { LOCAL_CREATE_TOOLS, recordCreated, rpfEnv } from '../agent/mcp.ts';
import { compileEffort } from './model-catalog.ts';
import { expandSkillsForClaude, listSkills } from '../skills.ts';
import type { ChatSession } from './provider.ts';
import { contextTokens, outcomeOf, readRateLimit, turnCost, turnTokens, type UsageLimit } from './usage.ts';

/**
 * One Claude subscription turn (design §10a), the reference app's Claude adapter mapped onto Forge's timeline:
 *
 * - The chat's long-lived query session gets the user's prompt (streaming input); its messages are read until the
 *   turn's `result` and written to the browser as the same UI message stream a BYOK run produces, so the timeline,
 *   work rows, diffs and approvals look the same. `stream_event` deltas become text and reasoning; `tool_use`
 *   blocks become tool parts under Forge's tool names (`uiTool`); `tool_result`s their outputs.
 * - Every tool call passes Forge's gate (`canUseTool`, gate.ts). Calls that need the user are parked: the stream
 *   carries a tool approval request with an `sdk:` id, the composer answers through `chats.answerSdk`, and the turn
 *   carries on in the same stream (no resend, unlike BYOK approvals). Claude's `AskUserQuestion` becomes Forge's
 *   `ask` card the same way.
 * - Write / Edit / MultiEdit are bracketed by PreToolUse / PostToolUse hooks that record the edit in the ledger, so
 *   diffs and undo work as for Forge's own file tools.
 * - Claude Code's compaction (`compact_boundary`) becomes the chat's compaction divider; plan limits
 *   (`rate_limit_event`) the composer banner; the result's usage a usage row with the API-equivalent cost.
 *
 * - Plan mode (the chat's interaction mode 'plan', the reference app's): the session runs with permission mode 'plan'
 *   and ExitPlanMode; the gate captures the plan from ExitPlanMode, saves it to `.plans/<slug>.md` and denies the call
 *   with the reference app's text, so Claude stops and waits. A mode change reopens the session (as a Safety change
 *   does), so the next turn runs in the chat's mode again.
 * - A write to a plan file (`.plans/*.md` with the marker) records the plan on the chat, and its check problems go
 *   back to Claude as the PostToolUse hook's additional context (the BYOK write's result carries the same text).
 *
 * Isolation: `settingSources: []` (no user, project or local Claude settings, no CLAUDE.md, no hooks or plugins from
 * the machine), `strictMcpConfig` (only Forge's rpf server), permission mode "default" (or "plan"), never bypassed.
 */

/** The state of a turn that the gate and hooks write into. */
interface TurnState {
    writer: UIMessageStreamWriter<ForgeUIMessage>;
    chatId: string;
    turnId: string;
    /** Tool calls already written as tool parts (toolUseID → Forge's tool name and Forge-shaped input). */
    tools: Map<string, { name: string; sdkName: string; input: Record<string, unknown> }>;
    /** Edit records made by the hooks (toolUseID → editId, path, line stats). */
    edits: Map<string, Record<string, unknown>>;
    /** Approvals answered "declined" (their tool results become a denied output). */
    declined: Set<string>;
    /** Questions answered (toolUseID → answer). */
    answers: Map<string, string>;
    /** Plans captured from ExitPlanMode (toolUseID → the saved path); their denied results show as captured. */
    captured: Map<string, string>;
    limit: UsageLimit | null;
}

/** A tool_result block's content as text. */
function resultText(content: unknown): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content))
        return content
            .map((c: any) => (c?.type === 'text' ? c.text : c?.type === 'image' ? '[image]' : ''))
            .filter(Boolean)
            .join('\n');
    return content == null ? '' : JSON.stringify(content);
}

/**
 * The tool output Forge's rows read, from a tool_result.
 * @param name Forge's tool name
 * @param input the (Forge-shaped) input
 * @param text the result text
 * @param edit the ledger record for writes
 */
function toolOutput(name: string, input: Record<string, unknown>, text: string, edit?: Record<string, unknown>) {
    switch (name) {
        case 'write_file':
        case 'edit_file':
            return { path: input.path, ...(edit || {}) };
        case 'read_file':
            return { path: input.path, content: text.slice(0, 16_000), totalLines: text.split('\n').length };
        case 'shell':
            return { command: input.command, exitCode: 0, output: text.slice(-16_000) };
        case 'glob':
            return { pattern: input.pattern, files: text.split('\n').filter(Boolean).slice(0, 500) };
        case 'grep':
            return { pattern: input.pattern, text: text.slice(0, 16_000) };
        case 'list_dir':
            return { path: input.path, text: text.slice(0, 16_000) };
        case 'todo':
            return { ok: true };
    }
    let result: unknown;
    try {
        result = JSON.parse(text);
    } catch {
        result = undefined;
    }
    return result !== undefined ? { result } : { text: text.slice(0, 16_000) };
}

/**
 * Runs a Claude subscription turn and returns the UI message stream response.
 * @param ctx the server context
 * @param project the project
 * @param chat the chat, with the new user message already merged and saved
 * @param conn the Claude connection
 * @param selection the chat's model choice (model id, effort)
 */
/**
 * A promise, or the fallback after `ms` (setup steps that may never answer, such as an MCP child that hangs).
 * @param p the work
 * @param fallback what to use when it takes too long
 */
/**
 * Whether an SDK tool name is one of rpf's local-create tools (mcp__rpf__scaffold_component).
 * @param sdkName the tool name as Claude Code reports it
 * @returns true for a local create
 */
function localCreate(sdkName: string): boolean {
    const prefix = `mcp__${RPF_SERVER}__`;
    return sdkName.startsWith(prefix) && LOCAL_CREATE_TOOLS.has(sdkName.slice(prefix.length));
}

async function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([p, new Promise<T>((r) => (timer = setTimeout(() => r(fallback), ms)))]);
    } finally {
        clearTimeout(timer);
    }
}

/** Returned by firstOrTimeout when nothing arrived in time. */
const TIMED_OUT = Symbol('timed out');

/** How long a turn waits for Claude Code's first message (FORGE_CLAUDE_FIRST_EVENT_MS overrides it for tests). */
export function firstEventMs(): number {
    const v = Number(process.env.FORGE_CLAUDE_FIRST_EVENT_MS);
    return v > 0 ? v : 120_000;
}

/**
 * The first message of a turn, or TIMED_OUT after `ms` (an abort ends the wait at once, as a timeout).
 * @param next the iterator's pending next()
 */
async function firstOrTimeout<T>(next: Promise<T>, ms: number, signal: AbortSignal): Promise<T | typeof TIMED_OUT> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), ms);
        signal.addEventListener('abort', () => resolve(TIMED_OUT), { once: true });
    });
    try {
        return await Promise.race([next, stop]);
    } finally {
        clearTimeout(timer);
    }
}

export function runClaudeTurn(
    ctx: ForgeContext,
    project: ProjectEntry,
    chat: ChatRecord,
    conn: Connection,
    selection: ModelSelection
): Response {
    const provider = ctx.claude;
    const last = chat.messages[chat.messages.length - 1]!;
    const promptText = (last.parts as any[])
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('\n');
    const turnId = last.id;
    const startedAt = new Date().toISOString();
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

    /** Persists the turn's messages (after each step and at the end). */
    const persist = (messages: ForgeUIMessage[], patch?: (c: ChatRecord) => void) => {
        const fresh = ctx.store.chat(project.id, chat.id);
        if (!fresh) return;
        fresh.messages = messages;
        fresh.model = selection;
        patch?.(fresh);
        ctx.store.saveChat(project.id, fresh);
    };

    /** Opens (or reuses) the chat's query session. */
    const sessionFor = async (): Promise<ChatSession> => {
        const safety = chat.safety || { remoteWrites: false, browserWrites: false };
        const planMode = chat.interactionMode === 'plan';
        // The tool list and permission mode are fixed for a session (part of the cached prefix): a Safety or mode
        // change reopens the session, resuming the same conversation (the reference app restores the mode from plan
        // the same way, before the next turn).
        const safetyKey = `${safety.remoteWrites ? 1 : 0}${safety.browserWrites ? 1 : 0}${planMode ? 'p' : 'b'}`;
        const open = provider.sessions.get(chat.id);
        if (open && open.safetyKey === safetyKey) return open;
        if (open) provider.closeSession(chat.id);
        // rpf's tools as Forge classifies them (the same CLI entry Claude Code starts below lists the same tools).
        const defs = await withTimeout(ctx.mcp.definitions(project.id), 20_000, null);
        const info = new Map((defs || []).map((d) => [d.name, d]));
        // Layer 2 of the append (rpf's orientation): built once per session, so the cached prefix stays fixed.
        const orientation = ctx.core.orientation
            ? await withTimeout(
                  ctx.core.orientation(project.path).catch(() => ''),
                  20_000,
                  ''
              )
            : '';
        // rpf tools that don't apply in this chat are left out of Claude's list rather than refused after the call.
        const hidden = (defs || [])
            .filter((d) => d.effect === 'never' || (d.effect === 'remote-write' && !safety.remoteWrites))
            .map((d) => `mcp__${RPF_SERVER}__${d.name}`);
        const browser = await withTimeout(
            ctx.browsers.endpoint(project.id).catch(() => ''),
            25_000,
            ''
        );
        const resume = (chat as any).sdkSessionId as string | undefined;
        const sessionId = resume || randomUUID();
        const cs: ChatSession = {
            chatId: chat.id,
            session: null as any,
            messages: null as any,
            sessionId,
            turn: null,
            safetyKey,
        };
        const gate = makeGate({
            root: project.path,
            hosts,
            safety,
            allowPrefixes: chat.allowPrefixes || [],
            mcpReadOnly: (name) => info.get(name)?.readOnly,
            mcpPinned: (name) => !!info.get(name)?.pinned,
            ask: (req) => askUser(cs, req),
            planMode,
            readRoots: [attachmentsDir(ctx.core.home, project.id)],
            remember: (prefix) => {
                const c = ctx.store.chat(project.id, chat.id);
                if (c && !(c.allowPrefixes || []).includes(prefix)) {
                    c.allowPrefixes = [...(c.allowPrefixes || []), prefix];
                    ctx.store.saveChat(project.id, c);
                }
            },
        });
        const effort = compileEffort(selection.model, selection.effort);
        const mcp = rpfServer(browser);
        cs.session = provider.runner().open({
            cwd: project.path,
            model: selection.model,
            ...(effort.effort ? { effort: effort.effort } : {}),
            ...(resume ? { resume } : { sessionId }),
            systemPrompt: {
                type: 'preset',
                preset: 'claude_code',
                // Fixed for the session (part of Claude Code's cached prefix): no per-turn text goes in.
                append: systemPrompt(project.path, facts, ctx.core.agentGuide(), { claude: true, orientation }),
            },
            tools: planMode ? claudePlanTools() : CLAUDE_TOOLS,
            settingSources: [],
            strictMcpConfig: true,
            mcpServers: mcp ? { [RPF_SERVER]: mcp } : {},
            permissionMode: planMode ? 'plan' : 'default',
            includePartialMessages: true,
            disallowedTools: [...DISALLOWED_TOOLS, ...hidden],
            thinking: { type: 'adaptive', display: 'summarized' } as any,
            settings: { showThinkingSummaries: true } as any,
            ...(conn.binaryPath ? { pathToClaudeCodeExecutable: conn.binaryPath } : {}),
            env: provider.env(conn),
            stderr: () => {},
            canUseTool: async (
                toolName: string,
                input: Record<string, unknown>,
                opts: { signal: AbortSignal; toolUseID?: string }
            ) => {
                const turn = cs.turn as TurnState | null;
                if (!turn) return { behavior: 'deny', message: 'Forge has no active turn for this tool request.' };
                if (toolName === 'AskUserQuestion') return answerQuestion(cs, turn, input, opts.toolUseID, opts.signal);
                if (toolName === 'ExitPlanMode') return capturePlan(turn, input, opts.toolUseID);
                return gate(toolName, input, { toolUseID: opts.toolUseID });
            },
            hooks: {
                PreToolUse: [{ hooks: [preWrite] }],
                PostToolUse: [{ hooks: [postWrite(cs)] }],
            },
        } as any);
        cs.messages = cs.session[Symbol.asyncIterator]();
        provider.sessions.set(chat.id, cs);
        return cs;
    };

    /**
     * rpf's MCP server for Claude Code (stdio, the project pinned, attached to the project's agent browser like the
     * BYOK runs' child), or null without a profile.
     * @param browser the agent browser's DevTools endpoint ('' when it couldn't start)
     */
    const rpfServer = (browser: string) => {
        const profile = ctx.core.profileFor ? ctx.core.profileFor(project.path) : '';
        if (!profile && !process.env.RP_INSTANCE) return null;
        const cmd = ctx.core.mcpCommand();
        return {
            type: 'stdio',
            command: cmd.command,
            args: [...cmd.args, ...(profile ? ['--profile', profile] : [])],
            env: {
                ...rpfEnv(),
                FORGE_WORKSPACE_ROOTS: project.path,
                FORGE_DEV_HEADLESS: '1',
                // rpf's MCP instructions drop the remote-authoring workflow ("get_context first"), which contradicts
                // Forge's own (forge-mcp serverInstructions).
                RPFORGE_MCP_HOST: 'forge',
                // ref_add may copy chat attachments from this project's store (and only from there and the workspace).
                FORGE_ATTACHMENTS_DIR: attachmentsDir(ctx.core.home, project.id),
                ...(browser ? { FORGE_DEV_ATTACH: browser } : {}),
            },
        };
    };

    /** File contents before a write, keyed by tool use id (the PostToolUse hook records the edit). */
    const before = new Map<string, { rel: string; text: string | null }>();
    const preWrite: HookCallback = async (input: any, toolUseID) => {
        if (input.hook_event_name !== 'PreToolUse' || !WRITE_TOOLS.has(input.tool_name)) return {};
        try {
            const { abs, rel } = resolveInRoot(project.path, String(input.tool_input?.file_path || ''));
            before.set(toolUseID || input.tool_use_id || '', {
                rel,
                text: existsSync(abs) ? readFileSync(abs, 'utf8') : null,
            });
        } catch {
            // The gate refuses paths outside the project; nothing to record.
        }
        return {};
    };
    const postWrite =
        (cs: ChatSession): HookCallback =>
        async (input: any, toolUseID) => {
            const id = toolUseID || input.tool_use_id || '';
            // rpf's local creates (scaffold_component): the files it reports go into the ledger as creations.
            if (input.hook_event_name === 'PostToolUse' && localCreate(String(input.tool_name || ''))) {
                const resp = input.tool_response;
                const r = Array.isArray(resp)
                    ? { content: resp }
                    : typeof resp === 'string'
                      ? { content: [{ type: 'text', text: resp }] }
                      : resp;
                recordCreated(project.path, r, (rel, text) => {
                    ctx.ledger.record(project.id, { chatId: chat.id, turnId, path: rel, kind: 'agent' }, null, text);
                });
                ctx.bus.emit({ type: 'files', projectId: project.id });
                return {};
            }
            const b = before.get(id);
            if (input.hook_event_name !== 'PostToolUse' || !b) return {};
            before.delete(id);
            const { abs } = resolveInRoot(project.path, b.rel);
            const after = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
            const rec = ctx.ledger.record(
                project.id,
                { chatId: chat.id, turnId, path: b.rel, kind: 'agent' },
                b.text,
                after
            );
            const edit: Record<string, unknown> = {
                editId: rec.editId,
                created: b.text === null,
                ...lineStat(b.text, after ?? ''),
            };
            (cs.turn as TurnState | null)?.edits.set(id, edit);
            ctx.bus.emit({ type: 'files', projectId: project.id });
            // A plan file: record it on the chat, and hand its check problems to Claude with the tool's result.
            const plan = notePlanWrite(ctx, project.id, chat.id, turnId, b.rel, after);
            if (!plan || after === null) return {};
            const problems = await checkPlanText(ctx, project, chat.id, after).catch(() => []);
            const errors = problems.filter((p) => p.severity === 'error').length;
            edit.plan = { id: plan.id, errors, warnings: problems.length - errors };
            return {
                hookSpecificOutput: {
                    hookEventName: 'PostToolUse',
                    additionalContext: problemsText(b.rel, problems),
                },
            };
        };

    /**
     * ExitPlanMode in plan mode: the plan is saved to `.plans/<slug>.md` and recorded, its tool part shows as Forge's
     * propose_plan, and the call is denied with the reference app's text so Claude stops and waits for the user.
     */
    const capturePlan = (turn: TurnState, input: Record<string, unknown>, toolUseID: string | undefined) => {
        const markdown = typeof input.plan === 'string' ? input.plan.trim() : '';
        const id = toolUseID || randomUUID();
        if (markdown) {
            ensureTool(turn, id, 'ExitPlanMode', input);
            const saved = saveCapturedPlan(ctx, project, chat.id, turnId, markdown);
            turn.captured.set(id, saved.path);
        }
        return { behavior: 'deny' as const, message: PLAN_CAPTURED };
    };

    /** Writes a tool part for a tool use the stream hasn't shown yet. */
    const ensureTool = (turn: TurnState, id: string, sdkName: string, input: Record<string, unknown>) => {
        if (turn.tools.has(id)) return turn.tools.get(id)!;
        const t = uiTool(sdkName, input, project.path);
        turn.tools.set(id, { name: t.name, sdkName, input: t.input });
        turn.writer.write({ type: 'tool-input-available', toolCallId: id, toolName: t.name, input: t.input });
        return turn.tools.get(id)!;
    };

    /** The gate's ask: an approval request in the stream, parked until the composer answers. */
    const askUser = async (
        cs: ChatSession,
        req: { toolUseID?: string; toolName: string; input: Record<string, unknown>; kind: string; reason: string }
    ) => {
        const turn = cs.turn as TurnState | null;
        if (!turn) return { approved: false };
        const id = req.toolUseID || randomUUID();
        ensureTool(turn, id, req.toolName, req.input);
        const approvalId = `sdk:${randomUUID()}`;
        turn.writer.write({ type: 'tool-approval-request', approvalId, toolCallId: id, reason: req.reason });
        const a = await provider.park(approvalId, chat.id, abort.signal);
        turn.writer.write({
            type: 'tool-approval-response',
            approvalId,
            approved: a.approved,
            ...(a.always ? { reason: 'always' } : {}),
        });
        if (!a.approved) turn.declined.add(id);
        return a;
    };

    /** Claude's AskUserQuestion → Forge's ask card; the answer goes back as the tool's answers. */
    const answerQuestion = async (
        cs: ChatSession,
        turn: TurnState,
        input: Record<string, unknown>,
        toolUseID: string | undefined,
        signal: AbortSignal
    ) => {
        const id = toolUseID || randomUUID();
        const q = ((input.questions as any[]) || [])[0] || {};
        const question = String(q.question || 'Claude has a question');
        const choices = ((q.options as any[]) || []).map((o) => String(o?.label || o)).slice(0, 6);
        turn.tools.set(id, { name: 'ask', sdkName: 'AskUserQuestion', input: { question, choices } });
        turn.writer.write({
            type: 'tool-input-available',
            toolCallId: id,
            toolName: 'ask',
            input: { question, choices },
        });
        const a = await provider.park(`ask:${id}`, chat.id, signal);
        if (a.answer === undefined)
            return { behavior: 'deny' as const, message: 'The user did not answer.', interrupt: true };
        turn.answers.set(id, a.answer);
        turn.writer.write({ type: 'tool-output-available', toolCallId: id, output: { answer: a.answer } });
        return { behavior: 'allow' as const, updatedInput: { ...input, answers: { [question]: a.answer } } };
    };

    const stream = createUIMessageStream<ForgeUIMessage>({
        originalMessages: chat.messages,
        generateId: () => randomUUID(),
        execute: async ({ writer }) => {
            const cs = await sessionFor();
            if (cs.idle) clearTimeout(cs.idle);
            const turn: TurnState = {
                writer,
                chatId: chat.id,
                turnId,
                tools: new Map(),
                edits: new Map(),
                declined: new Set(),
                answers: new Map(),
                captured: new Map(),
                limit: null,
            };
            cs.turn = turn;
            // Stop: interrupt the turn and close the session (the reference app's interrupt), so the next turn
            // starts fresh from the saved session id.
            const onAbort = () => {
                provider.declineAll(chat.id);
                void cs.session.interrupt().finally(() => provider.closeSession(chat.id));
            };
            abort.signal.addEventListener('abort', onAbort, { once: true });
            writer.write({
                type: 'start',
                messageMetadata: { model: selection, createdAt: startedAt, runner: 'claude' },
            });
            const effort = compileEffort(selection.model, selection.effort);
            // Attachments and `@ref:` mentions (T3's Claude message): image blocks first, then the text with each
            // attachment's saved-path line and the reference envelope.
            const shaped = claudeAttachmentContent(last, {
                home: ctx.core.home,
                projectId: project.id,
                dir: project.path,
            });
            // `$skill` mentions from the composer: installed skills go to Claude Code's own loader as `/name`.
            const prompt = expandSkillsForClaude(
                shaped ? shaped.text : promptText,
                listSkills(project.path, ctx.core.skillsDir?.(), conn.homePath || undefined)
            );
            // The effort prefix ("Ultrathink:") goes first; a skill command keeps its own block so it still starts one.
            const skillCommand = !Array.isArray(prompt) && prompt !== promptText && prompt.startsWith('/');
            const text = !effort.promptPrefix
                ? prompt
                : skillCommand
                  ? [effort.promptPrefix.trim(), prompt as string]
                  : Array.isArray(prompt)
                    ? [effort.promptPrefix + prompt[0], ...prompt.slice(1)]
                    : effort.promptPrefix + prompt;
            // Images must precede the text blocks (a skill command still starts its own block after them).
            cs.session.offer(
                shaped?.images.length ? [...shaped.images, ...(Array.isArray(text) ? text : [text])] : text
            );

            /** Open stream blocks of the current message: index → { id, kind }. */
            let blocks = new Map<number, { id: string; kind: 'text' | 'reasoning' }>();
            /** Assistant message ids whose text arrived as deltas (their snapshots don't repeat it). */
            const streamed = new Set<string>();
            let msgId = '';
            let lastContext = 0;
            let result: SDKResultMessage | null = null;
            let stepOpen = false;
            let first = true;
            let silent = false;
            try {
                for (;;) {
                    // Until Claude Code's first message, a timeout guards the turn (the reference app fails a turn
                    // that produces nothing): a resume whose session never answers must not hold the chat forever.
                    const next = first
                        ? await firstOrTimeout(cs.messages.next(), firstEventMs(), abort.signal)
                        : await cs.messages.next();
                    if (next === TIMED_OUT) {
                        // A Stop ends the wait too: that's the user's stop, not a silent session.
                        silent = !abort.signal.aborted;
                        break;
                    }
                    first = false;
                    if (next.done) break;
                    const m = next.value as SDKMessage & Record<string, any>;
                    if (m.session_id && m.session_id !== (chat as any).sdkSessionId) {
                        (chat as any).sdkSessionId = m.session_id;
                        cs.sessionId = m.session_id;
                    }
                    if (m.type === 'stream_event') {
                        if (m.parent_tool_use_id) continue;
                        const ev: any = m.event;
                        if (ev.type === 'message_start') {
                            msgId = ev.message?.id || randomUUID();
                            blocks = new Map();
                            if (!stepOpen) writer.write({ type: 'start-step' });
                            stepOpen = true;
                            lastContext = contextTokens(ev.message?.usage) || lastContext;
                        } else if (ev.type === 'content_block_start') {
                            const kind = ev.content_block?.type;
                            if (kind === 'text' || kind === 'thinking') {
                                const id = `${msgId}:${ev.index}`;
                                const k = kind === 'text' ? 'text' : 'reasoning';
                                blocks.set(ev.index, { id, kind: k });
                                writer.write({ type: k === 'text' ? 'text-start' : 'reasoning-start', id });
                                streamed.add(msgId);
                            }
                        } else if (ev.type === 'content_block_delta') {
                            const b = blocks.get(ev.index);
                            const d = ev.delta || {};
                            if (b?.kind === 'text' && d.type === 'text_delta')
                                writer.write({ type: 'text-delta', id: b.id, delta: d.text || '' });
                            else if (b?.kind === 'reasoning' && d.type === 'thinking_delta')
                                writer.write({ type: 'reasoning-delta', id: b.id, delta: d.thinking || '' });
                        } else if (ev.type === 'content_block_stop') {
                            const b = blocks.get(ev.index);
                            if (b) writer.write({ type: b.kind === 'text' ? 'text-end' : 'reasoning-end', id: b.id });
                            blocks.delete(ev.index);
                        } else if (ev.type === 'message_delta') {
                            lastContext = contextTokens(ev.usage) || lastContext;
                        }
                        continue;
                    }
                    if (m.type === 'assistant') {
                        if (m.parent_tool_use_id) continue;
                        const id = m.message?.id || '';
                        for (const block of (m.message?.content || []) as any[]) {
                            if (block.type === 'tool_use') {
                                ensureTool(
                                    turn,
                                    block.id,
                                    String(block.name).replace(/^mcp__claude_ai_/, 'mcp__'),
                                    block.input || {}
                                );
                            } else if (block.type === 'text' && block.text && !streamed.has(id)) {
                                const tid = randomUUID();
                                writer.write({ type: 'text-start', id: tid });
                                writer.write({ type: 'text-delta', id: tid, delta: block.text });
                                writer.write({ type: 'text-end', id: tid });
                            }
                        }
                        // A rejected plan limit can arrive on the assistant message itself.
                        const rl = (m as any).api_error_params?.rate_limit_info;
                        if (rl) turn.limit = readRateLimit(rl) || turn.limit;
                        continue;
                    }
                    if (m.type === 'user') {
                        if (m.parent_tool_use_id || (m as any).isReplay) continue;
                        const content = Array.isArray(m.message?.content) ? m.message.content : [];
                        for (const block of content as any[]) {
                            if (block.type !== 'tool_result') continue;
                            const t = turn.tools.get(block.tool_use_id);
                            if (!t || t.name === 'ask') continue;
                            // The agent browser may have moved: the Preview's "Open <route>" chip follows it.
                            if (t.name.startsWith('dev_'))
                                ctx.bus.emit({ type: 'agent', projectId: project.id, running: true });
                            const captured = turn.captured.get(block.tool_use_id);
                            if (captured) {
                                writer.write({
                                    type: 'tool-output-available',
                                    toolCallId: block.tool_use_id,
                                    output: { path: captured, captured: true, message: PLAN_CAPTURED },
                                });
                                continue;
                            }
                            if (turn.declined.has(block.tool_use_id)) {
                                writer.write({ type: 'tool-output-denied', toolCallId: block.tool_use_id });
                                continue;
                            }
                            const text = resultText(block.content);
                            if (block.is_error) {
                                writer.write({
                                    type: 'tool-output-error',
                                    toolCallId: block.tool_use_id,
                                    errorText: text
                                        .replace(/^<tool_use_error>|<\/tool_use_error>$/g, '')
                                        .slice(0, 2000),
                                });
                                continue;
                            }
                            writer.write({
                                type: 'tool-output-available',
                                toolCallId: block.tool_use_id,
                                output: toolOutput(t.name, t.input, text, turn.edits.get(block.tool_use_id)),
                            });
                        }
                        if (stepOpen) {
                            writer.write({ type: 'finish-step' });
                            stepOpen = false;
                        }
                        continue;
                    }
                    if (m.type === 'system' && m.subtype === 'init') {
                        // Claude Code's own slash commands for the composer's `/` menu on Claude chats.
                        const list = (m as any).slash_commands;
                        if (Array.isArray(list)) provider.slashCommands = list.filter((c) => typeof c === 'string');
                    }
                    if (m.type === 'system' && m.subtype === 'compact_boundary') {
                        const meta = (m as any).compact_metadata || {};
                        // The divider goes after this turn's prompt: Claude Code compacted while answering it.
                        const upTo = turnId;
                        if (upTo) {
                            const users = chat.messages.filter((x) => x.role === 'user').length - 1;
                            const fresh = ctx.store.chat(project.id, chat.id);
                            if (fresh) {
                                fresh.compactions = [
                                    ...(fresh.compactions || []),
                                    {
                                        upTo,
                                        summary:
                                            'Claude Code compacted its own context; its summary stays inside Claude Code.',
                                        at: new Date().toISOString(),
                                        turns: Math.max(0, users),
                                        before: Number(meta.pre_tokens || 0),
                                        after: Number(meta.post_tokens || 0),
                                        model: selection,
                                        cost: null,
                                        source: 'claude',
                                    },
                                ];
                                chat.compactions = fresh.compactions;
                                ctx.store.saveChat(project.id, fresh);
                                ctx.bus.emit({ type: 'chats', projectId: project.id });
                            }
                        }
                        lastContext = Number(meta.post_tokens || 0);
                        continue;
                    }
                    if (m.type === 'rate_limit_event') {
                        const l = readRateLimit((m as any).rate_limit_info);
                        turn.limit = l;
                        provider.setLimit(l);
                        continue;
                    }
                    if (m.type === 'result') {
                        result = m as SDKResultMessage;
                        break;
                    }
                }
            } finally {
                abort.signal.removeEventListener('abort', onAbort);
                cs.turn = null;
                if (provider.sessions.get(chat.id) === cs) provider.touch(cs);
            }
            if (stepOpen) writer.write({ type: 'finish-step' });
            if (silent) {
                // Close the session; a resumed one also drops its id, so the next turn starts a fresh Claude session
                // instead of hanging on the same resume (the reference app's "send again to continue in a new
                // session").
                const resumed = !!(chat as any).sdkSessionId;
                provider.closeSession(chat.id);
                if (resumed) {
                    const c = ctx.store.chat(project.id, chat.id);
                    if (c) {
                        delete (c as any).sdkSessionId;
                        ctx.store.saveChat(project.id, c);
                    }
                    delete (chat as any).sdkSessionId;
                }
                writer.write({
                    type: 'error',
                    errorText: `Claude Code didn’t respond within ${Math.round(firstEventMs() / 1000)} s${
                        resumed ? ' while resuming this conversation' : ''
                    }. Send your message again to retry${resumed ? ' in a new Claude session' : ''}.`,
                });
                writer.write({
                    type: 'finish',
                    messageMetadata: { model: selection, createdAt: startedAt, runner: 'claude' },
                });
                return;
            }
            if (!result) {
                // The session ended without a result: Claude Code exited, or the turn was stopped.
                provider.closeSession(chat.id);
                if (!abort.signal.aborted)
                    writer.write({ type: 'error', errorText: 'Claude Code stopped unexpectedly' });
                writer.write({
                    type: 'finish',
                    messageMetadata: { model: selection, createdAt: startedAt, runner: 'claude' },
                });
                return;
            }
            const outcome = outcomeOf(result, turn.limit);
            if (!outcome.usageLimited && provider.limit?.blocked) provider.setLimit(null);
            const tokens = turnTokens(result);
            const costTotal = Number((result as any).total_cost_usd || 0);
            const apiEquivalent = turnCost(costTotal, cs.costTotal);
            cs.costTotal = costTotal;
            const usage = { ...tokens, cost: null, apiEquivalent, context: lastContext || tokens.input };
            if (outcome.state === 'failed' && outcome.error) writer.write({ type: 'error', errorText: outcome.error });
            writer.write({
                type: 'finish',
                messageMetadata: {
                    model: selection,
                    createdAt: startedAt,
                    finishedAt: new Date().toISOString(),
                    usage,
                    runner: 'claude',
                    // The sidebar's Failed status reads this after the stream is gone.
                    ...(outcome.state === 'failed' && outcome.error ? { error: outcome.error.slice(0, 500) } : {}),
                } as ForgeMessageMeta,
            });
        },
        onStepEnd: ({ messages }) => persist(messages as ForgeUIMessage[]),
        onEnd: ({ messages }) => {
            const msgs = messages as ForgeUIMessage[];
            persist(msgs, (c) => {
                (c as any).sdkSessionId = (chat as any).sdkSessionId;
                if (chat.compactions) c.compactions = chat.compactions;
            });
            const lastMsg = msgs[msgs.length - 1];
            const u = (lastMsg?.metadata as ForgeMessageMeta | undefined)?.usage as any;
            if (u && lastMsg?.role === 'assistant')
                recordUsage(ctx.core.home, {
                    at: new Date().toISOString(),
                    projectId: project.id,
                    chatId: chat.id,
                    messageId: lastMsg.id,
                    kind: 'run',
                    connectionId: conn.id,
                    connectionKind: conn.kind,
                    model: selection.model,
                    input: u.input,
                    cachedInput: u.cachedInput,
                    output: u.output,
                    reasoning: u.reasoning,
                    cost: null,
                    apiEquivalent: u.apiEquivalent,
                });
            if (ctx.runs.get(chat.id) === abort) {
                ctx.runs.delete(chat.id);
                ctx.bus.emit({ type: 'run', projectId: project.id, chatId: chat.id, state: 'idle' });
            }
        },
        onError: (e) => String((e as Error)?.message || e),
    });

    // Runs to the end even if the tab closes: a copy of the stream is drained here.
    return createUIMessageStreamResponse({
        stream,
        consumeSseStream: ({ stream: s }) => void s.pipeTo(new WritableStream()),
    });
}
