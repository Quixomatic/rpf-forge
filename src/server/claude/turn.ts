import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createUIMessageStream, createUIMessageStreamResponse, type UIMessageStreamWriter } from 'ai';
import type { HookCallback, SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ForgeContext } from '#src/server/context.ts';
import type { Connection, ModelSelection } from '#src/server/settings.ts';
import type { ChatRecord, ForgeMessageMeta, ForgeUIMessage, ProjectEntry } from '#src/server/store.ts';
import { lineStat } from '#src/server/agent/file-tools.ts';
import { resolveInRoot } from '#src/server/agent/sandbox.ts';
import { attachmentsDir, claudeAttachmentContent } from '#src/server/attachments.ts';
import { systemPrompt } from '#src/server/agent/prompt.ts';
import { claudeQuestions } from '#src/shared/ask.ts';
import { recordUsage } from '#src/server/usage.ts';
import {
    CLAUDE_TOOLS,
    DISALLOWED_TOOLS,
    RPF_SERVER,
    SUBAGENT_TYPES,
    WRITE_TOOLS,
    claudePlanTools,
    makeGate,
    ownsFromPrompt,
    uiTool,
    type GateChild,
} from './gate.ts';
import {
    ClaudeChildTranscript,
    MAX_RUNNING_SUBAGENTS,
    activeSubagents,
    finalReport,
    ownsRefusal,
    startSubagent,
    subagentLayer,
    updateSubagent,
} from '#src/server/subagents.ts';
import { OWNERSHIP_RULES } from '@quixomatic/rpf-core/ownership.ts';
import type { SubagentStatus } from '#src/server/store.ts';
import { PLAN_CAPTURED, checkPlanText, notePlanWrite, saveCapturedPlan } from '#src/server/plans.ts';
import { problemsText } from '@quixomatic/rpf-core/plans.ts';
import { BROWSER_START_MS } from '#src/server/agent/browser.ts';
import { LOCAL_CREATE_TOOLS, classifyMcpTool, recordCreated, rpfEnv, saveBlob } from '#src/server/agent/mcp.ts';
import { compileEffort } from './model-catalog.ts';
import { LiveSave, stampStarted } from './live-save.ts';
import { expandSkillsForClaude, listSkills } from '#src/server/skills.ts';
import type { ChatSession } from './provider.ts';
import { STEER_PART, type SteerData } from '#src/shared/steers.ts';
import { TOOLS_CHANGED_PART } from '#src/shared/tools-changed.ts';
import { DEFAULT_APPROVAL_MODE } from '#src/shared/approval-modes.ts';
import { addGrant, debugPorts } from '#src/server/agent/grants.ts';
import { instanceProduction } from '#src/server/agent/production.ts';
import { conversationHandoff, planSession, toolFingerprint, toolsChangedNote } from './tool-fingerprint.ts';
import { behindWarning } from '#src/server/sync.ts';
import {
    addTokens,
    apiErrorText,
    contextTokens,
    echoedUuids,
    estimateCost,
    outcomeOf,
    readRateLimit,
    turnCost,
    turnTokens,
    TurnMeter,
    type UsageLimit,
} from './usage.ts';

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
 * - Steering (the reference app's ClaudeAdapterV2 steerTurn): a message sent while the turn runs (`chats.steer`) goes
 *   into the live query with priority "next" and a uuid, so Claude reads it at its next step. It shows in the turn's
 *   assistant message as a `data-steer` part where it was sent (shared/steers.ts splits the turn there). Claude Code
 *   echoes the uuid once it reads the message (on a frame or the result): until then the turn keeps reading past a
 *   result (Claude answers an unread steer as its next native turn), and results cut short by the steer
 *   (`aborted_streaming` / `aborted_tools`) are segments, not the end. Each segment's usage adds to the turn's; the
 *   cost stays the difference of Claude's running total. A steer sent after the turn stopped reading is refused, so
 *   the composer sends it as the next turn; one never read (a Stop, or no answer in time) is marked dropped and the
 *   composer sends it next as well.
 *
 * - Sub-agents (.plans/forge-portal-builder.md §8.2, the reference app's ClaudeAdapterV2): Forge's `researcher` and
 *   `builder` go in the SDK's `agents` option. Each Agent / Task call becomes a child chat `<chatId>:<taskId>`,
 *   registered on `system/task_started` (ClaudeAdapterV2.ts:11381); its frames are routed by `parent_tool_use_id`
 *   (resolveSubagentByToolUseId, L9257) into the child's transcript, frames that arrive before `task_started` are
 *   buffered (L6698), `task_progress` / `task_notification` settle its status, and children still running when the
 *   parent's turn ends become interrupted (endOrphanedNativeSubagent, L479). The `SubagentStart` hook hands each child
 *   the orientation, its role and its owned paths (L2572); the gate checks its calls against them.
 *
 * Isolation: `settingSources: []` (no user, project or local Claude settings, no CLAUDE.md, no hooks or plugins from
 * the machine), `strictMcpConfig` (only Forge's rpf server), permission mode "default" (or "plan"), never bypassed.
 */

/** A Claude sub-agent the session knows (registered on task_started). */
interface NativeChild extends GateChild {
    taskId: string;
    /** The parent's Agent / Task call. */
    toolUseId: string;
    childChatId: string;
    /** The parent turn that started it. */
    turnId: string;
    transcript: ClaudeChildTranscript;
    /** The model it ran on (from its messages). */
    model?: string;
    settled: boolean;
}

/** An Agent call the gate allowed whose task_started hasn't come yet. */
interface PendingLaunch {
    role: 'research' | 'build';
    owns?: string[];
    title: string;
    prompt: string;
    model?: string;
}

/** The sub-agents of one Claude session (kept on the ChatSession: its gate and hooks outlive a turn). */
interface NativeRegistry {
    pending: Map<string, PendingLaunch>;
    byTask: Map<string, NativeChild>;
    /** The parent's Agent call id → the task id. */
    byToolUse: Map<string, string>;
    /** A child's own tool call id → its task id (approvals and hooks find the child by it). */
    toolAgent: Map<string, string>;
    /** Frames that arrived before their task_started (Agent call id → frames), at most 200 each. */
    buffered: Map<string, any[]>;
}

/**
 * The session's sub-agent registry.
 * @param cs the chat's query session
 */
function registry(cs: ChatSession): NativeRegistry {
    if (!cs.native)
        cs.native = {
            pending: new Map(),
            byTask: new Map(),
            byToolUse: new Map(),
            toolAgent: new Map(),
            buffered: new Map(),
        } satisfies NativeRegistry;
    return cs.native as NativeRegistry;
}

/** The task_notification statuses as the reference app's sub-agent statuses. */
function notificationStatus(m: any): SubagentStatus {
    if (m.status === 'completed') return 'completed';
    if (m.status === 'failed') return 'failed';
    return m.reason === 'worker_restart' ? 'interrupted' : 'cancelled';
}

/**
 * Forge's sub-agent types for the SDK's `agents` option (§8.2, models per §10): a researcher reads and reports, a
 * builder writes only inside the paths its prompt owns. The SubagentStart hook adds the orientation and the child's
 * own paths; the gate enforces them.
 */
export const CLAUDE_AGENTS = {
    researcher: {
        description:
            'Reads and reports: project files, data_* lookups, find_pattern / show_example, search_catalog, references. Writes nothing. Use it for discovery that can run beside other work.',
        prompt: `You are a research sub-agent in Forge, working in a React Portal workspace. Read, look things up and report; you write no files. Do the work yourself: you can't start sub-agents.\n\n${OWNERSHIP_RULES}`,
        model: 'haiku',
        disallowedTools: ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Agent', 'Task'],
    },
    builder: {
        description:
            'Builds one piece (normally one component) inside the paths it owns. Start its prompt with a line "Owns: components/@<ns>/<key>/**".',
        prompt: `You are a build sub-agent in Forge, working in a React Portal workspace. Build what your brief asks, only inside the paths you own, check it in your own agent browser page, and end with your final report. Do the work yourself: you can't start sub-agents.\n\n${OWNERSHIP_RULES}`,
        model: 'sonnet',
        disallowedTools: ['NotebookEdit', 'Agent', 'Task'],
    },
};

/** The state of a turn that the gate and hooks write into. */
interface TurnState {
    writer: UIMessageStreamWriter<ForgeUIMessage>;
    /** The query session the turn reads (its sub-agent registry). */
    session: ChatSession;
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
    /** The error code of a failed API call (the assistant message's `error`), for the outcome's honest text. */
    apiError?: string;
    /** Steers sent into this turn (their uuid → the data-steer part's data). */
    steers: Map<string, SteerData>;
    /** Set the moment the turn stops reading the session: a steer after that must become the next turn. */
    steersClosed: boolean;
    /**
     * Sends a steer into the running turn.
     * @returns its uuid, or '' when the turn can't take one any more
     */
    steer?: (parts: ForgeUIMessage['parts']) => string;
}

/** How long a turn waits, after a result, for Claude to start a steer it hasn't read (tests set it lower). */
export function steerHoldMs(): number {
    const v = Number(process.env.FORGE_CLAUDE_STEER_HOLD_MS);
    return v > 0 ? v : 15_000;
}

/**
 * Steers a chat's running Claude turn (chats.steer).
 * @param ctx the server context
 * @param chatId the chat
 * @param parts the message's parts (text, stored attachments), already checked
 * @returns the steer's id, or `steered: false` when no turn can take it (it has ended or is ending): the composer
 *   then sends the message as the next turn
 */
export function steerClaudeTurn(
    ctx: ForgeContext,
    chatId: string,
    parts: ForgeUIMessage['parts']
): { steered: boolean; id?: string } {
    const turn = ctx.claude.sessions.get(chatId)?.turn as TurnState | null | undefined;
    const id = turn?.steer?.(parts) || '';
    return id ? { steered: true, id } : { steered: false };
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

/** The most images one tool row keeps. */
export const MAX_TOOL_IMAGES = 8;

/**
 * The images of a tool_result (a dev screenshot, a reference view, an image file read), saved as project blobs so the
 * row shows what the agent saw, as BYOK runs' results do (agent/mcp.ts `convert`). Takes both shapes Claude Code
 * passes on: the Messages API's `{ type: 'image', source: { type: 'base64', media_type, data } }` and MCP's
 * `{ type: 'image', data, mimeType }`.
 * @param content the tool_result's content
 * @param save stores one image and returns its blob id
 * @returns the blob ids, in order, at most MAX_TOOL_IMAGES
 */
export function toolResultImages(content: unknown, save: (base64: string, mime: string) => string): string[] {
    if (!Array.isArray(content)) return [];
    const ids: string[] = [];
    for (const c of content as any[]) {
        if (ids.length >= MAX_TOOL_IMAGES) break;
        if (c?.type !== 'image') continue;
        const data = c.source?.type === 'base64' ? c.source.data : c.data;
        const mime = c.source?.media_type || c.mimeType || 'image/png';
        if (typeof data === 'string' && data) ids.push(save(data, String(mime)));
    }
    return ids;
}

/**
 * A result's text without the placeholders that stand for its images (`[image]`, and Claude Code's
 * `[Image: source: <its tool-results file>]` line), for a row that shows the images themselves.
 * @param text the result text
 */
export function withoutImagePlaceholders(text: string): string {
    return text
        .split('\n')
        .filter((l) => l !== '[image]' && !/^\[Image: source: [^\]]*\]$/.test(l))
        .join('\n')
        .trim();
}

/**
 * A prompt with a line before its text (after any images, which have to come first).
 * @param prompt the shaped prompt: text, or content blocks and text
 * @param note the line ('' for none)
 * @returns the prompt
 */
export function withNote<T>(prompt: T, note: string): T {
    if (!note) return prompt;
    if (typeof prompt === 'string') return `${note}\n\n${prompt}` as T;
    if (!Array.isArray(prompt)) return prompt;
    const at = prompt.findIndex((p) => typeof p === 'string');
    if (at < 0) return [...prompt, note] as T;
    return [...prompt.slice(0, at), note, ...prompt.slice(at)] as T;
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
    const turnId = last.id;
    const startedAt = new Date().toISOString();
    /** Claude's running cost total after this turn (saved on the chat for the next resumed session). */
    let costAfter: number | undefined;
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

    /**
     * Persists the turn's messages (after each step, at the end, and throttled while a tool call runs); tool parts
     * get their `startedAt`.
     * @param messages the messages to save
     * @param patch further changes to the chat record
     */
    const persist = (messages: ForgeUIMessage[], patch?: (c: ChatRecord) => void) => {
        const fresh = ctx.store.chat(project.id, chat.id);
        if (!fresh) return;
        fresh.messages = stampStarted(messages, live.started);
        fresh.model = selection;
        patch?.(fresh);
        ctx.store.saveChat(project.id, fresh);
    };
    // The turn's assistant message id is fixed up front (the `start` chunk carries it), so the in-step saves and
    // the SDK's own saves write the same message.
    const assistantId = last.role === 'assistant' ? last.id : randomUUID();
    const live = new LiveSave(chat.messages, assistantId, (m) => persist(m));

    /** Opens (or reuses) the chat's query session. */
    const sessionFor = async (): Promise<ChatSession> => {
        const safety = chat.safety || { remoteWrites: false, browserWrites: false };
        const planMode = chat.interactionMode === 'plan';
        // The tool list and permission mode are fixed for a session (part of the cached prefix): a Safety or mode
        // change reopens the session, resuming the same conversation (the reference app restores the mode from plan
        // the same way, before the next turn).
        const safetyKey = `${safety.remoteWrites ? 1 : 0}${safety.browserWrites ? 1 : 0}${planMode ? 'p' : 'b'}`;
        // The rpf tool definitions the session gets, fingerprinted (tool-fingerprint.ts): the listing is Forge's
        // cached one, so this costs nothing per turn. null: unknown (the server didn't answer), never a restart.
        // Tools never offered are left out; tools Safety hides are in (a Safety change reopens and resumes).
        const hasMcp = !!(ctx.core.profileFor ? ctx.core.profileFor(project.path) : '') || !!process.env.RP_INSTANCE;
        const listed = hasMcp ? await withTimeout(ctx.mcp.listing(project.id), BROWSER_START_MS + 20_000, null) : [];
        const toolsNow = listed
            ? toolFingerprint(
                  [
                      {
                          server: RPF_SERVER,
                          tools: listed.filter((t) => classifyMcpTool(t.name, true) !== 'never'),
                      },
                  ],
                  ctx.core.version
              )
            : null;
        const open = provider.sessions.get(chat.id);
        // A session runs with one connection's environment: another connection (even one sharing the config folder)
        // reopens it, resuming the same conversation. An open session whose tools changed closes, and the plan below
        // restarts it.
        const sameTools = !toolsNow || !open?.tools || open.tools.hash === toolsNow.hash;
        if (open && open.safetyKey === safetyKey && open.connectionId === conn.id && sameTools) return open;
        if (open) provider.closeSession(chat.id);
        // rpf's tools as Forge classifies them (the same CLI entry Claude Code starts below lists the same tools).
        // Forge's own child waits for the agent browser, so the browser's launch counts toward its time.
        const launching = ctx.browsers.endpoint(project.id).catch(() => '');
        const defs = await withTimeout(ctx.mcp.definitions(project.id), BROWSER_START_MS + 20_000, null);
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
        const browser = await withTimeout(launching, BROWSER_START_MS + 5_000, '');
        // Resume, or start over when the saved session was given other tool definitions than the current ones: a
        // resumed session keeps the definitions it loaded, so only a fresh one sees the change. The fresh session's
        // first prompt carries the conversation (cs.restart, at the offer below).
        const plan = planSession({ resume: (chat as any).sdkSessionId, stored: chat.sdkTools, now: toolsNow });
        const resume = plan.kind === 'resume' ? ((chat as any).sdkSessionId as string) : undefined;
        // A chat from before the fingerprint existed: its session's tools are taken to be the current ones.
        if (plan.kind === 'resume' && plan.record && toolsNow) {
            chat.sdkTools = toolsNow;
            const c = ctx.store.chat(project.id, chat.id);
            if (c) {
                c.sdkTools = toolsNow;
                ctx.store.saveChat(project.id, c);
            }
        }
        // The session (new or resumed) lives in this connection's config folder; run.ts refused a turn whose chat
        // resumes from another folder, so recording the key here also covers chats saved before the key existed.
        chat.sdkContinuationKey = provider.continuationKey(conn);
        const sessionId = resume || randomUUID();
        const cs: ChatSession = {
            chatId: chat.id,
            session: null as any,
            messages: null as any,
            sessionId,
            turn: null,
            safetyKey,
            connectionId: conn.id,
            // A new session's fingerprint reaches the chat with its session id (the stream's first frame).
            tools: toolsNow ?? chat.sdkTools,
            ...(plan.kind === 'restart' ? { restart: plan.changed } : {}),
            // A resumed session restores Claude's running cost total, so turn costs count from the chat's last total.
            costTotal: resume ? ctx.store.chat(project.id, chat.id)?.sdkCostTotal : undefined,
        };
        const reg = registry(cs);
        const gate = makeGate({
            root: project.path,
            hosts,
            safety,
            // Mode and grants are read from the store on every call: the gate lives as long as the session, and a
            // change (or an "Allow for this chat" given mid-turn) applies to the next call, not the next session.
            mode: () => ctx.store.chat(project.id, chat.id)?.approvalMode ?? DEFAULT_APPROVAL_MODE,
            grants: () => (ctx.store.chat(project.id, chat.id)?.grants || []).map((x) => x.key),
            grant: (key) => addGrant(ctx, project.id, chat.id, key),
            production: () => instanceProduction(ctx, project.path),
            debugPorts: () => debugPorts(browser),
            mcpReadOnly: (name) => info.get(name)?.readOnly,
            mcpPinned: (name) => !!info.get(name)?.pinned,
            ask: (req) => askUser(cs, req),
            planMode,
            readRoots: [attachmentsDir(ctx.core.home, project.id)],
            child: (agentID, toolUseID) => childFor(reg, agentID, toolUseID),
            launch: (input, toolUseID) => checkLaunch(reg, input, toolUseID),
        });
        const effort = compileEffort(selection.model, selection.effort);
        const mcp = rpfServer(browser);
        const mcpServersDelivery = mcp ? await provider.mcpDelivery(conn) : undefined;
        cs.session = provider.runner().open({
            cwd: project.path,
            model: selection.model,
            ...(effort.effort ? { effort: effort.effort } : {}),
            ...(resume ? { resume } : { sessionId }),
            systemPrompt: {
                type: 'preset',
                preset: 'claude_code',
                // Fixed for the session (part of Claude Code's cached prefix): no per-turn text goes in.
                append: systemPrompt(project.path, facts, ctx.core.agentGuide(), {
                    claude: true,
                    orientation,
                    subagents: 'claude',
                }),
            },
            tools: planMode ? claudePlanTools() : CLAUDE_TOOLS,
            settingSources: [],
            strictMcpConfig: true,
            mcpServers: mcp ? { [RPF_SERVER]: mcp } : {},
            // The rpf server's env off Claude Code's command line where its version allows (provider.mcpDelivery).
            ...(mcpServersDelivery ? { mcpServersDelivery } : {}),
            permissionMode: planMode ? 'plan' : 'default',
            includePartialMessages: true,
            disallowedTools: [...DISALLOWED_TOOLS, ...hidden],
            thinking: { type: 'adaptive', display: 'summarized' } as any,
            settings: { showThinkingSummaries: true } as any,
            // The connection's own binary and config folder (CLAUDE_CONFIG_DIR), `~` expanded: a chat on a second
            // account's connection runs signed in as that account.
            ...(provider.binary(conn) ? { pathToClaudeCodeExecutable: provider.binary(conn) } : {}),
            env: provider.env(conn),
            stderr: () => {},
            // Forge's sub-agent types (§8.2); the gate refuses any other subagent_type.
            agents: CLAUDE_AGENTS,
            canUseTool: async (
                toolName: string,
                input: Record<string, unknown>,
                opts: { signal: AbortSignal; toolUseID?: string; agentID?: string }
            ) => {
                const turn = cs.turn as TurnState | null;
                if (!turn) return { behavior: 'deny', message: 'Forge has no active turn for this tool request.' };
                // A sub-agent's call: remember whose it is, so its approval card and ledger entry go to its chat.
                const child = opts.agentID ? childFor(reg, opts.agentID, opts.toolUseID) : null;
                if (child && 'taskId' in child && opts.toolUseID)
                    reg.toolAgent.set(opts.toolUseID, (child as NativeChild).taskId);
                if (child && (toolName === 'AskUserQuestion' || toolName === 'ExitPlanMode'))
                    return {
                        behavior: 'deny',
                        message: "Sub-agents don't ask the user: put the question in your final report.",
                    };
                if (toolName === 'AskUserQuestion') return answerQuestion(cs, turn, input, opts.toolUseID, opts.signal);
                if (toolName === 'ExitPlanMode') return capturePlan(turn, input, opts.toolUseID);
                return gate(toolName, input, { toolUseID: opts.toolUseID, agentID: opts.agentID });
            },
            hooks: {
                PreToolUse: [{ hooks: [preWrite] }],
                PostToolUse: [{ hooks: [postWrite(cs)] }],
                // Native sub-agents start from their task, not this session's prompt (ClaudeAdapterV2.ts:2572).
                SubagentStart: [{ hooks: [subagentStart(reg, orientation)] }],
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

    /**
     * The sub-agent a call comes from: by the SDK's agent id (the task id), else by the child tool call it belongs to.
     * An agent id Forge doesn't know fails closed: it may read, never write.
     * @param reg the session's sub-agents
     * @param agentID the SDK's agentID (absent for the parent's own calls)
     * @param toolUseID the call
     */
    const childFor = (
        reg: NativeRegistry,
        agentID: string | undefined,
        toolUseID: string | undefined
    ): NativeChild | GateChild | null => {
        const byId = agentID ? reg.byTask.get(agentID) : undefined;
        if (byId) return byId;
        const viaTool = toolUseID ? reg.toolAgent.get(toolUseID) : undefined;
        if (viaTool && reg.byTask.get(viaTool)) return reg.byTask.get(viaTool)!;
        if (!agentID) return null;
        const active = [...reg.byTask.values()].filter((c) => !c.settled);
        return active.length === 1 ? active[0]! : { role: 'research', pageKey: `agent:${agentID.slice(0, 40)}` };
    };

    /**
     * The gate's check of an Agent / Task launch: Forge's type, a builder's `Owns:` paths (valid, never the parent's,
     * not owned by a running sub-agent), and the concurrency cap. An allowed launch waits for its task_started.
     * @returns the refusal ('' = start it)
     */
    const checkLaunch = (reg: NativeRegistry, input: Record<string, unknown>, toolUseID: string | undefined) => {
        const role = SUBAGENT_TYPES[String(input.subagent_type) as keyof typeof SUBAGENT_TYPES];
        const running = activeSubagents(ctx, project.id).length + reg.pending.size;
        if (running >= MAX_RUNNING_SUBAGENTS)
            return `${MAX_RUNNING_SUBAGENTS} sub-agents are already running in this project: wait for one to finish.`;
        let owns: string[] | undefined;
        if (role === 'build') {
            owns = ownsFromPrompt(String(input.prompt || ''));
            if (!owns.length)
                return 'A builder\'s prompt starts with the paths it owns: "Owns: components/@<ns>/<key>/**".';
            const why = ownsRefusal(
                ctx,
                project.id,
                owns,
                [...reg.pending.values()].flatMap((p) => (p.owns ? [p.owns] : []))
            );
            if (why) return why;
        }
        reg.pending.set(toolUseID || randomUUID(), {
            role,
            ...(owns ? { owns } : {}),
            title: String(input.description || 'Sub-agent'),
            prompt: String(input.prompt || ''),
            ...(typeof input.model === 'string' ? { model: input.model } : {}),
        });
        return '';
    };

    /**
     * The SubagentStart hook: the child's role, owned paths, browser page and the ownership rules, then the
     * orientation (a native sub-agent doesn't get this session's system prompt).
     * @param reg the session's sub-agents
     * @param orientation the session's orientation text
     */
    const subagentStart =
        (reg: NativeRegistry, orientation: string): HookCallback =>
        async (input: any) => {
            if (input.hook_event_name !== 'SubagentStart') return {};
            const c = childFor(reg, String(input.agent_id || ''), undefined);
            const rec =
                c && 'taskId' in c
                    ? ctx.store.chat(project.id, chat.id)?.subagents?.find((s) => s.id === c.taskId)
                    : undefined;
            const layer = subagentLayer(
                rec || {
                    role: input.agent_type === 'builder' ? 'build' : 'research',
                    owns: c?.owns,
                    title: 'Sub-agent',
                    pageKey: c?.pageKey || '',
                }
            );
            return {
                hookSpecificOutput: {
                    hookEventName: 'SubagentStart',
                    additionalContext: orientation ? `${layer}\n\n---\n\n${orientation}` : layer,
                },
            };
        };

    /**
     * The turn a session-scoped callback (hook, gate, plan capture) belongs to. Those callbacks are created when the
     * session opens and live across turns, so they must not use this function's own `turnId` (the opening turn's).
     * @param cs the chat's query session
     * @returns the id of the turn currently (or most recently) running on the session
     */
    const currentTurn = (cs: ChatSession): string => cs.turnId || turnId;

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
            // Behind the instance: Claude reads the warning before the edit runs (the last check only).
            const warning = behindWarning(ctx.sync?.last(project.id), rel);
            if (warning) return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: warning } };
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
                    ctx.ledger.record(
                        project.id,
                        { chatId: chat.id, turnId: currentTurn(cs), path: rel, kind: 'agent' },
                        null,
                        text
                    );
                });
                ctx.bus.emit({ type: 'files', projectId: project.id });
                return {};
            }
            const b = before.get(id);
            if (input.hook_event_name !== 'PostToolUse' || !b) return {};
            before.delete(id);
            const { abs } = resolveInRoot(project.path, b.rel);
            const after = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
            // A sub-agent's write: recorded on its chat with the parent's id and turn, so the parent's undo covers it.
            const reg = registry(cs);
            const taskId =
                (input.agent_id && reg.byTask.has(input.agent_id) && input.agent_id) || reg.toolAgent.get(id);
            const kid = taskId ? reg.byTask.get(taskId) : undefined;
            const rec = ctx.ledger.record(
                project.id,
                kid
                    ? { chatId: kid.childChatId, parentChatId: chat.id, turnId: kid.turnId, path: b.rel, kind: 'agent' }
                    : { chatId: chat.id, turnId: currentTurn(cs), path: b.rel, kind: 'agent' },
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
            // Sub-agents never write plans (parent-only), so a plan write is always the parent's.
            if (kid) return {};
            // A plan file: record it on the chat, and hand its check problems to Claude with the tool's result.
            const plan = notePlanWrite(ctx, project.id, chat.id, currentTurn(cs), b.rel, after);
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
            const saved = saveCapturedPlan(ctx, project, chat.id, turn.turnId, markdown);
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
        // The agent opens a page: the chat's floating preview comes up.
        if (t.name === 'dev_open')
            ctx.bus.emit({ type: 'agent', projectId: project.id, running: true, openedBy: chat.id });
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
        const reg = registry(cs);
        const kid = reg.byTask.get(reg.toolAgent.get(id) || '');
        if (kid) return askForChild(turn, kid, id, req);
        ensureTool(turn, id, req.toolName, req.input);
        const approvalId = `sdk:${randomUUID()}`;
        turn.writer.write({ type: 'tool-approval-request', approvalId, toolCallId: id, reason: req.reason });
        const a = await provider.park(approvalId, chat.id, abort.signal);
        turn.writer.write({
            type: 'tool-approval-response',
            approvalId,
            approved: a.approved,
            // A decline sent as a message keeps the person's words on the row (work-rows shows the reason).
            ...(a.always ? { reason: 'always' } : a.feedback ? { reason: a.feedback } : {}),
        });
        if (!a.approved) turn.declined.add(id);
        return a;
    };

    /**
     * A sub-agent's approval (the reference app's child thread approvals): the request goes into the child's chat, the
     * parent's view shows it above its composer, and the call stays parked under the child's chat id until answered.
     */
    const askForChild = async (
        turn: TurnState,
        kid: NativeChild,
        id: string,
        req: { toolName: string; input: Record<string, unknown>; reason: string }
    ) => {
        const t = uiTool(req.toolName, req.input, project.path);
        kid.transcript.toolStart(id, t.name, t.input);
        const approvalId = `sdk:${randomUUID()}`;
        kid.transcript.approvalRequest(id, approvalId, req.reason);
        updateSubagent(ctx, project.id, chat.id, kid.taskId, { status: 'waiting', progress: 'Waiting for approval' });
        const a = await provider.park(approvalId, kid.childChatId, abort.signal);
        kid.transcript.approvalResponse(id, a.approved);
        if (!a.approved) turn.declined.add(id);
        updateSubagent(ctx, project.id, chat.id, kid.taskId, { status: 'running', progress: undefined });
        // A redirect sent while the child waited goes to the child with its refusal, as for the parent's own calls.
        return { approved: a.approved, ...(a.feedback ? { feedback: a.feedback } : {}) };
    };

    /**
     * Writes one routed frame into a sub-agent's transcript: its text and tool calls under Forge's names, its tool
     * results, its model and usage.
     * @param turn the parent's turn
     * @param kid the sub-agent
     * @param m an assistant or user message with its parent_tool_use_id
     */
    const routeChild = (turn: TurnState, kid: NativeChild, m: any) => {
        const reg = registry(turn.session);
        if (m.type === 'assistant') {
            const model = String(m.message?.model || '').trim();
            // "<synthetic>" marks Claude Code's own notices, not the sub-agent's model (ClaudeAdapterV2.ts:8076).
            if (model && model !== '<synthetic>' && model !== kid.model) {
                kid.model = model;
                updateSubagent(ctx, project.id, chat.id, kid.taskId, { executedModel: model });
            }
            kid.transcript.usage(String(m.message?.id || ''), m.message?.usage);
            for (const block of (m.message?.content || []) as any[]) {
                if (block.type === 'tool_use') {
                    const t = uiTool(
                        String(block.name).replace(/^mcp__claude_ai_/, 'mcp__'),
                        block.input || {},
                        project.path
                    );
                    reg.toolAgent.set(block.id, kid.taskId);
                    kid.transcript.toolStart(block.id, t.name, t.input);
                } else if (block.type === 'text' && block.text) kid.transcript.text(block.text);
            }
            return;
        }
        if (m.type !== 'user' || m.isReplay) return;
        for (const block of (Array.isArray(m.message?.content) ? m.message.content : []) as any[]) {
            if (block.type !== 'tool_result') continue;
            const name = kid.transcript.toolName(block.tool_use_id);
            if (!name) continue;
            if (turn.declined.has(block.tool_use_id)) {
                kid.transcript.toolDenied(block.tool_use_id);
                continue;
            }
            const text = resultText(block.content);
            if (block.is_error)
                kid.transcript.toolError(
                    block.tool_use_id,
                    text.replace(/^<tool_use_error>|<\/tool_use_error>$/g, '').slice(0, 2000)
                );
            else
                kid.transcript.toolOutput(
                    block.tool_use_id,
                    toolOutput(
                        name,
                        kid.transcript.toolInput(block.tool_use_id),
                        text,
                        turn.edits.get(block.tool_use_id)
                    )
                );
        }
    };

    /**
     * A frame from inside a sub-agent (its parent_tool_use_id names the parent's Agent call): routed to the child, or
     * buffered until its task_started registers the child (ClaudeAdapterV2.ts:6698).
     */
    const childFrame = (turn: TurnState, parentToolUseId: string, m: any) => {
        const reg = registry(turn.session);
        const kid = reg.byTask.get(reg.byToolUse.get(parentToolUseId) || '');
        if (kid) return routeChild(turn, kid, m);
        const frames = reg.buffered.get(parentToolUseId) || [];
        if (frames.length < 200) frames.push(m);
        reg.buffered.set(parentToolUseId, frames);
    };

    /** system/task_started: a sub-agent began (or a resumed one reopened): its child chat and status record. */
    const taskStarted = (turn: TurnState, m: any) => {
        const reg = registry(turn.session);
        const toolUseId = String(m.tool_use_id || '');
        if (!toolUseId) return;
        const launch = reg.pending.get(toolUseId);
        const isAgent =
            !!launch ||
            m.task_type === 'local_agent' ||
            !!m.subagent_type ||
            turn.tools.get(toolUseId)?.name === 'subagent';
        if (!isAgent) return;
        reg.pending.delete(toolUseId);
        const known = reg.byTask.get(m.task_id);
        if (known) {
            // Only task_started reopens a settled task (ClaudeAdapterV2.ts:8753).
            known.settled = false;
            updateSubagent(ctx, project.id, chat.id, m.task_id, { status: 'running' }, true);
            return;
        }
        const type = String(m.subagent_type || turn.tools.get(toolUseId)?.input.type || '');
        const role = launch?.role || (type === 'builder' ? 'build' : 'research');
        const owns = launch?.owns ?? (role === 'build' ? ownsFromPrompt(String(m.prompt || '')) : undefined);
        const rec = startSubagent(
            ctx,
            project.id,
            chat.id,
            {
                id: String(m.task_id),
                parentNodeId: toolUseId,
                origin: 'provider_native',
                nativeTaskRef: String(m.task_id),
                prompt: String(m.prompt || launch?.prompt || ''),
                title: String(m.description || launch?.title || 'Sub-agent'),
                role,
                ...(owns?.length ? { owns } : {}),
                model: launch?.model || '',
                turnId: turn.turnId,
            },
            selection
        );
        const kid: NativeChild = {
            taskId: rec.id,
            toolUseId,
            childChatId: rec.childChatId,
            role: rec.role,
            ...(rec.owns ? { owns: rec.owns } : {}),
            pageKey: rec.pageKey,
            turnId: turn.turnId,
            transcript: new ClaudeChildTranscript(ctx, project.id, rec.childChatId, rec.prompt, selection),
            settled: false,
        };
        reg.byTask.set(rec.id, kid);
        reg.byToolUse.set(toolUseId, rec.id);
        const early = reg.buffered.get(toolUseId) || [];
        reg.buffered.delete(toolUseId);
        for (const f of early) routeChild(turn, kid, f);
    };

    /**
     * Settles a sub-agent once: its record's status and result, its transcript's end, and its usage row (the tokens
     * are already in the parent's result, so the row is marked inParent).
     */
    const settleChild = (kid: NativeChild, status: SubagentStatus, result?: string, error?: string) => {
        if (kid.settled) return;
        kid.settled = true;
        const current = ctx.store.chat(project.id, chat.id)?.subagents?.find((s) => s.id === kid.taskId);
        // A Stop from the UI already settled it as cancelled: keep that.
        const final = current?.status === 'cancelled' ? 'cancelled' : status;
        kid.transcript.finish(final === 'failed' ? error || result : undefined, kid.model);
        updateSubagent(ctx, project.id, chat.id, kid.taskId, {
            status: final,
            result: result || finalReport(ctx.store.chat(project.id, kid.childChatId)) || undefined,
            progress: undefined,
        });
        provider.declineAll(kid.childChatId);
        const t = kid.transcript.totals();
        if (t.input || t.output)
            recordUsage(ctx.core.home, {
                at: new Date().toISOString(),
                projectId: project.id,
                chatId: kid.childChatId,
                parentChatId: chat.id,
                inParent: true,
                messageId: '',
                kind: 'run',
                connectionId: conn.id,
                connectionKind: conn.kind,
                model: kid.model || selection.model,
                ...t,
                cost: null,
            });
    };

    /**
     * Claude's AskUserQuestion → Forge's ask cards, one after the other (a call may hold several questions); every
     * answer goes back in the tool's `answers`, under its question's text.
     */
    const answerQuestion = async (
        cs: ChatSession,
        turn: TurnState,
        input: Record<string, unknown>,
        toolUseID: string | undefined,
        signal: AbortSignal
    ) => {
        const id = toolUseID || randomUUID();
        const answers: Record<string, string> = {};
        for (const [i, q] of claudeQuestions(input).entries()) {
            // The first card is the call itself; the others are rows of their own with an id derived from it.
            const card = i ? `${id}#${i + 1}` : id;
            turn.tools.set(card, { name: 'ask', sdkName: 'AskUserQuestion', input: { ...q } });
            turn.writer.write({ type: 'tool-input-available', toolCallId: card, toolName: 'ask', input: q });
            const a = await provider.park(`ask:${card}`, chat.id, signal);
            if (a.answer === undefined)
                return { behavior: 'deny' as const, message: 'The user did not answer.', interrupt: true };
            turn.answers.set(card, a.answer);
            turn.writer.write({ type: 'tool-output-available', toolCallId: card, output: { answer: a.answer } });
            answers[q.question] = a.answer;
        }
        return { behavior: 'allow' as const, updatedInput: { ...input, answers } };
    };

    /**
     * A user message as Claude Code's prompt (the turn's own and each steer's): attachments and `@ref:` mentions
     * (T3's Claude message: image blocks first, then the text with each attachment's saved-path line and the
     * reference envelope), installed `$skill` mentions as `/name` commands, and the effort prefix ("Ultrathink:").
     * @param m the message
     */
    const shapePrompt = (m: ForgeUIMessage) => {
        const effort = compileEffort(selection.model, selection.effort);
        const plain = (m.parts as any[])
            .filter((p) => p.type === 'text')
            .map((p) => p.text)
            .join('\n');
        const shaped = claudeAttachmentContent(m, { home: ctx.core.home, projectId: project.id, dir: project.path });
        const prompt = expandSkillsForClaude(
            shaped ? shaped.text : plain,
            listSkills(project.path, ctx.core.skillsDir?.(), provider.configDir(conn))
        );
        // The effort prefix goes first; a skill command keeps its own block so it still starts one.
        const skillCommand = !Array.isArray(prompt) && prompt !== plain && prompt.startsWith('/');
        const text = !effort.promptPrefix
            ? prompt
            : skillCommand
              ? [effort.promptPrefix.trim(), prompt as string]
              : Array.isArray(prompt)
                ? [effort.promptPrefix + prompt[0], ...prompt.slice(1)]
                : effort.promptPrefix + prompt;
        // Images must precede the text blocks (a skill command still starts its own block after them).
        return shaped?.images.length ? [...shaped.images, ...(Array.isArray(text) ? text : [text])] : text;
    };

    const stream = createUIMessageStream<ForgeUIMessage>({
        originalMessages: chat.messages,
        generateId: () => randomUUID(),
        execute: async ({ writer: sdkWriter }) => {
            // Every chunk also goes to the in-step saver (a tool call that never returns still shows on disk).
            const writer = live.wrap(sdkWriter);
            const cs = await sessionFor();
            if (cs.idle) clearTimeout(cs.idle);
            const turn: TurnState = {
                writer,
                session: cs,
                chatId: chat.id,
                turnId,
                tools: new Map(),
                edits: new Map(),
                declined: new Set(),
                answers: new Map(),
                captured: new Map(),
                limit: null,
                steers: new Map(),
                steersClosed: false,
            };
            cs.turn = turn;
            // The session's hooks read the current turn from here (they were created with the opening turn).
            cs.turnId = turnId;
            // Stop: interrupt the turn and close the session (the reference app's interrupt), so the next turn
            // starts fresh from the saved session id.
            const onAbort = () => {
                provider.declineAll(chat.id);
                for (const kid of registry(cs).byTask.values()) provider.declineAll(kid.childChatId);
                void cs.session.interrupt().finally(() => provider.closeSession(chat.id));
            };
            abort.signal.addEventListener('abort', onAbort, { once: true });
            writer.write({
                type: 'start',
                messageId: assistantId,
                messageMetadata: { model: selection, createdAt: startedAt, runner: 'claude' },
            });
            // A session restarted for changed tools: the row in the chat, then the conversation so far and one line
            // naming the change, before the user's message (only in this first prompt; the session keeps it).
            const restart = cs.restart;
            cs.restart = undefined;
            let lead = '';
            if (restart) {
                writer.write({ type: TOOLS_CHANGED_PART, id: randomUUID(), data: restart } as any);
                lead = [conversationHandoff(chat.messages.slice(0, -1), chat.compactions), toolsChangedNote(restart)]
                    .filter(Boolean)
                    .join('\n\n');
            }
            cs.session.offer(withNote(shapePrompt(last), lead), { uuid: randomUUID() });

            /**
             * Marks a steer delivered or dropped (once; a later update of the same part replaces its data).
             * @param id the steer's uuid
             * @param status the new status
             */
            const settleSteer = (id: string, status: 'delivered' | 'dropped') => {
                const st = turn.steers.get(id);
                if (!st || st.status !== 'pending') return;
                st.status = status;
                writer.write({ type: STEER_PART, id, data: { ...st } } as any);
            };
            /** Whether a steer is still waiting for Claude to read it. */
            const steerPending = () => [...turn.steers.values()].some((x) => x.status === 'pending');
            turn.steer = (parts) => {
                if (turn.steersClosed || abort.signal.aborted || cs.turn !== turn) return '';
                const id = randomUUID();
                const createdAt = new Date().toISOString();
                const msg = { id, role: 'user', parts, metadata: { createdAt } } as ForgeUIMessage;
                const files = (parts as any[]).filter((p) => p.type === 'file');
                const data: SteerData = {
                    text: (parts as any[])
                        .filter((p) => p.type === 'text')
                        .map((p) => p.text)
                        .join('\n'),
                    createdAt,
                    status: 'pending',
                    ...(files.length ? { files } : {}),
                };
                // Registered before the offer: Claude can read it and answer before offer returns.
                turn.steers.set(id, data);
                writer.write({ type: STEER_PART, id, data: { ...data } } as any);
                cs.session.offer(shapePrompt(msg), { priority: 'next', uuid: id });
                return id;
            };

            /** Open stream blocks of the current message: index → { id, kind }. */
            let blocks = new Map<number, { id: string; kind: 'text' | 'reasoning' }>();
            /** Assistant message ids whose text arrived as deltas (their snapshots don't repeat it). */
            const streamed = new Set<string>();
            let msgId = '';
            let lastContext = 0;
            /** Every API call's usage, for a turn that ends without a result (a Stop). */
            const meter = new TurnMeter();
            /**
             * A stopped turn's usage: the stream's tokens, priced at the rate of this chat's last turn with a real
             * cost. The estimate joins the running total so the next result's difference doesn't count it twice.
             */
            const stoppedUsage = () => {
                const tokens = meter.tokens();
                const reference = [...chat.messages]
                    .reverse()
                    .map((x) => (x.metadata as ForgeMessageMeta | undefined)?.usage)
                    .find((u) => u && !u.estimated && Number(u.apiEquivalent) > 0);
                const apiEquivalent = estimateCost(tokens, reference);
                cs.costTotal = (cs.costTotal || 0) + apiEquivalent;
                costAfter = cs.costTotal;
                return { ...tokens, cost: null, apiEquivalent, estimated: true, context: lastContext || tokens.input };
            };
            let result: SDKResultMessage | null = null;
            let stepOpen = false;
            let first = true;
            let silent = false;
            /** Usage of the steered turn's earlier segments (results that didn't end the turn). */
            let segments: ReturnType<typeof turnTokens> | null = null;
            /** A result held open while a steer waits to be read (the turn's end if Claude never starts it). */
            let held: SDKResultMessage | null = null;
            let holdTimedOut = false;
            try {
                for (;;) {
                    // Until Claude Code's first message, a timeout guards the turn (the reference app fails a turn
                    // that produces nothing): a resume whose session never answers must not hold the chat forever.
                    // A held result waits a shorter while for Claude to start the unread steer.
                    const wait = first ? firstEventMs() : held ? steerHoldMs() : 0;
                    const next = wait
                        ? await firstOrTimeout(cs.messages.next(), wait, abort.signal)
                        : await cs.messages.next();
                    if (next === TIMED_OUT) {
                        // A Stop ends the wait too: that's the user's stop, not a silent session.
                        if (held && !abort.signal.aborted) holdTimedOut = true;
                        else silent = !abort.signal.aborted;
                        break;
                    }
                    first = false;
                    if (next.done) break;
                    const m = next.value as SDKMessage & Record<string, any>;
                    // Steers Claude has read: their uuids come back on its frames and the result.
                    if (turn.steers.size && !m.parent_tool_use_id) {
                        for (const u of echoedUuids(m)) settleSteer(u, 'delivered');
                        if ((m.type as string) === 'command_lifecycle' && typeof m.command_uuid === 'string') {
                            if (m.state === 'started') settleSteer(m.command_uuid, 'delivered');
                            else if (['cancelled', 'discarded', 'refused'].includes(String(m.state)))
                                settleSteer(m.command_uuid, 'dropped');
                        }
                        // Claude started its next native turn (the held steer's), or nothing waits any more.
                        const started = m.type === 'stream_event' && m.event?.type === 'message_start';
                        if (held && (!steerPending() || started)) {
                            segments = segments ? addTokens(segments, turnTokens(held)) : turnTokens(held);
                            held = null;
                        }
                    }
                    if (m.session_id && m.session_id !== (chat as any).sdkSessionId) {
                        (chat as any).sdkSessionId = m.session_id;
                        chat.sdkContinuationKey = provider.continuationKey(conn);
                        cs.sessionId = m.session_id;
                        // The new session's tools, recorded only once it exists: a restart that fails before this
                        // keeps the old id and fingerprint, so the next turn restarts again instead of resuming.
                        chat.sdkTools = cs.tools;
                    }
                    // A sub-agent's frames (§8.2): routed by parent_tool_use_id into its own chat.
                    if ((m.type === 'assistant' || m.type === 'user') && m.parent_tool_use_id) {
                        childFrame(turn, String(m.parent_tool_use_id), m);
                        continue;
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
                            meter.add(msgId, ev.message?.usage);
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
                            meter.add(msgId, ev.usage);
                        }
                        continue;
                    }
                    if (m.type === 'assistant') {
                        const id = m.message?.id || '';
                        const apiError: string | undefined = (m as any).error;
                        if (apiError) turn.apiError = apiError;
                        // Claude Code's synthetic message for a failed call guesses at a cause ("your plan has ended"
                        // for a 403 oauth_org_not_allowed): when the code is one the outcome explains, the turn's error
                        // shows the status, the code and its meaning in place of that text.
                        const replaced = m.message?.model === '<synthetic>' && !!apiErrorText(apiError, null);
                        for (const block of (replaced ? [] : m.message?.content || []) as any[]) {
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
                        if ((m as any).isReplay) continue;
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
                            // An Agent call's result is its sub-agent's final report (the reference app's
                            // subagentResultForRun): it settles the child if task_notification hasn't yet.
                            if (t.name === 'subagent' && !block.is_error) {
                                const reg = registry(cs);
                                const kid = reg.byTask.get(reg.byToolUse.get(block.tool_use_id) || '');
                                if (kid) {
                                    settleChild(kid, 'completed', text);
                                    updateSubagent(ctx, project.id, chat.id, kid.taskId, {
                                        result: text.slice(0, 12_000) || undefined,
                                        delivered: true,
                                    });
                                }
                                writer.write({
                                    type: 'tool-output-available',
                                    toolCallId: block.tool_use_id,
                                    output: {
                                        report: text.slice(0, 16_000),
                                        ...(kid ? { subagentId: kid.taskId, childChatId: kid.childChatId } : {}),
                                    },
                                });
                                continue;
                            }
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
                            // Images the agent looked at show on the row (a dev screenshot, a reference
                            // view), saved as project blobs.
                            const shots = toolResultImages(block.content, (data, mime) =>
                                saveBlob(ctx.core.home, project.id, data, mime)
                            );
                            const shown = shots.length ? withoutImagePlaceholders(text) : text;
                            const out = toolOutput(t.name, t.input, shown, turn.edits.get(block.tool_use_id));
                            writer.write({
                                type: 'tool-output-available',
                                toolCallId: block.tool_use_id,
                                output: shots.length ? { ...out, screenshots: shots } : out,
                            });
                        }
                        if (stepOpen) {
                            writer.write({ type: 'finish-step' });
                            stepOpen = false;
                        }
                        continue;
                    }
                    if (m.type === 'system' && m.subtype === 'task_started') {
                        taskStarted(turn, m);
                        continue;
                    }
                    if (m.type === 'system' && m.subtype === 'task_progress') {
                        const kid = registry(cs).byTask.get(String((m as any).task_id));
                        const line = String((m as any).summary || (m as any).description || '').trim();
                        if (kid && !kid.settled && line)
                            updateSubagent(ctx, project.id, chat.id, kid.taskId, { progress: line, status: 'running' });
                        continue;
                    }
                    if (m.type === 'system' && m.subtype === 'task_notification') {
                        const kid = registry(cs).byTask.get(String((m as any).task_id));
                        if (kid) {
                            const status = notificationStatus(m);
                            const summary = String((m as any).summary || '');
                            settleChild(kid, status, status === 'completed' ? undefined : summary, summary);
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
                        provider.setLimit(conn.id, l);
                        continue;
                    }
                    if (m.type === 'result') {
                        const r = m as SDKResultMessage;
                        if (held) {
                            segments = segments ? addTokens(segments, turnTokens(held)) : turnTokens(held);
                            held = null;
                        }
                        const reason = String((r as any).terminal_reason || '');
                        const live = !abort.signal.aborted && turn.steers.size > 0;
                        // A steer cut this native turn short: Claude carries on with the steer in the same turn.
                        const cut = live && (reason === 'aborted_streaming' || reason === 'aborted_tools');
                        // Claude ended its native turn before reading a steer: it answers it as the next one. Only a
                        // result that echoes uuids proves that this CLI reports reading them.
                        const unread =
                            live &&
                            steerPending() &&
                            echoedUuids(r).length > 0 &&
                            outcomeOf(r, turn.limit, turn.apiError).state === 'completed';
                        if (unread) {
                            held = r;
                            continue;
                        }
                        if (cut) {
                            segments = segments ? addTokens(segments, turnTokens(r)) : turnTokens(r);
                            // The cut-off reply's open blocks end here; Claude's next message starts its own.
                            for (const b of blocks.values())
                                writer.write({ type: b.kind === 'text' ? 'text-end' : 'reasoning-end', id: b.id });
                            blocks = new Map();
                            continue;
                        }
                        result = r;
                        break;
                    }
                }
            } finally {
                // No await from the result to here: a steer arriving now is refused and becomes the next turn.
                turn.steersClosed = true;
                abort.signal.removeEventListener('abort', onAbort);
                // Sub-agents this turn started that never ended are interrupted (endOrphanedNativeSubagent).
                for (const kid of registry(cs).byTask.values())
                    if (!kid.settled && kid.turnId === turnId)
                        settleChild(kid, 'interrupted', undefined, 'Interrupted: the parent turn ended first.');
                registry(cs).pending.clear();
                cs.turn = null;
                if (provider.sessions.get(chat.id) === cs) provider.touch(cs);
            }
            if (holdTimedOut && held) {
                // Claude never started the steer: the held result ends the turn, and the session closes so a late
                // start can't leak into the next turn (that one resumes from the saved session id).
                result = held;
                provider.closeSession(chat.id);
            }
            // Steers Claude never read go back to the composer, which sends them next. Without echoes (an older
            // CLI) a completed turn leaves them pending: shown, not sent again.
            if (
                !result ||
                holdTimedOut ||
                abort.signal.aborted ||
                outcomeOf(result, turn.limit, turn.apiError).state !== 'completed'
            )
                for (const id of turn.steers.keys()) settleSteer(id, 'dropped');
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
                        delete c.sdkContinuationKey;
                        ctx.store.saveChat(project.id, c);
                    }
                    delete (chat as any).sdkSessionId;
                    delete chat.sdkContinuationKey;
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
                    messageMetadata: {
                        model: selection,
                        createdAt: startedAt,
                        runner: 'claude',
                        // The calls a stopped turn made were billed too: record them (the result never came).
                        ...(meter.count ? { finishedAt: new Date().toISOString(), usage: stoppedUsage() } : {}),
                    } as ForgeMessageMeta,
                });
                return;
            }
            const outcome = outcomeOf(result, turn.limit, turn.apiError);
            if (!outcome.usageLimited && provider.limitFor(conn.id)?.blocked) provider.setLimit(conn.id, null);
            const tokens = segments ? addTokens(segments, turnTokens(result)) : turnTokens(result);
            const costTotal = Number((result as any).total_cost_usd || 0);
            const apiEquivalent = turnCost(costTotal, cs.costTotal);
            cs.costTotal = costTotal;
            costAfter = costTotal;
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
        onStepEnd: ({ messages }) => {
            persist(messages as ForgeUIMessage[]);
            live.stepEnd(messages as ForgeUIMessage[]);
        },
        onEnd: ({ messages }) => {
            live.end();
            const msgs = messages as ForgeUIMessage[];
            persist(msgs, (c) => {
                (c as any).sdkSessionId = (chat as any).sdkSessionId;
                c.sdkContinuationKey = chat.sdkContinuationKey;
                c.sdkTools = chat.sdkTools;
                if (chat.compactions) c.compactions = chat.compactions;
                if (costAfter !== undefined) c.sdkCostTotal = costAfter;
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
