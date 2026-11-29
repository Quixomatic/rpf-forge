import { randomBytes, randomUUID } from 'node:crypto';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { ForgeContext } from './context.ts';
import type { Connection, ModelSelection } from './settings.ts';
import {
    SETTLED_SUBAGENT,
    type ChatRecord,
    type ForgeMessageMeta,
    type ForgeUIMessage,
    type SubagentRecord,
    type SubagentStatus,
} from './store.ts';
import {
    OWNERSHIP_REFUSAL,
    OWNERSHIP_RULES,
    normalizeOwns,
    ownershipRefusal,
    ownsOverlap,
    ownsProblem,
} from '../../../forge-core/src/ownership.ts';

/**
 * Parallel agents (.plans/forge-portal-builder.md §8): the reference app's sub-agent mechanism, mapped onto Forge.
 *
 * - **Lineage:** a sub-agent is a real child chat (`<parentChatId>:<id>`, the reference app's
 *   `${providerThread.id}:${taskId}`) with `lineage { parentChatId, rootChatId, relationship: 'subagent' }`: never
 *   listed, deleted with its parent (store.ts).
 * - **Status record:** `subagents[]` on the parent with the reference app's fields and status values
 *   (OrchestrationV2Subagent), pushed as a `subagent` event on every change.
 * - **Claude, provider-native:** Agent / Task calls become children in claude/turn.ts (registered on `task_started`,
 *   frames routed by `parent_tool_use_id`); `ClaudeChildTranscript` below writes their frames into the child chat.
 * - **BYOK, app-owned:** `delegate` starts a child chat with its own run (the same system layers, the role's tools),
 *   `wait_agents` waits for results; a child that ends wakes an idle parent (`completionWake`).
 * - **Isolation (the one deviation):** one shared folder split by path ownership (forge-core/ownership.ts) instead of
 *   the reference app's worktrees, since a workspace has one dev server and one push base.
 */

/** At most this many sub-agents run at once per project (§8.2). */
export const MAX_RUNNING_SUBAGENTS = 4;

/** Statuses that hold a slot (the reference app's active set). */
const ACTIVE = new Set<SubagentStatus>(['pending', 'running', 'waiting']);

/**
 * What each connection kind can do with sub-agents (the reference app's OrchestrationV2SubagentCapabilities,
 * orchestrationV2.ts:386-392; Claude's values at ClaudeAdapterV2.ts:717-724, where Forge adds wait and close through
 * its own child chats).
 */
export interface SubagentCapabilities {
    supportsSubagents: boolean;
    exposesSubagentThreadIds: boolean;
    emitsSubagentLifecycle: boolean;
    canWaitForSubagents: boolean;
    canCloseSubagents: boolean;
    /** Which mechanism starts them: Claude's own Agent tool, or Forge's delegate tool. */
    origin: SubagentRecord['origin'];
}

/**
 * The sub-agent capabilities of a connection kind.
 * @param kind the connection kind
 */
export function subagentCapabilities(kind: Connection['kind'] | string): SubagentCapabilities {
    const all = {
        supportsSubagents: true,
        exposesSubagentThreadIds: true,
        emitsSubagentLifecycle: true,
        canWaitForSubagents: true,
        canCloseSubagents: true,
    };
    return kind === 'claude-subscription' ? { ...all, origin: 'provider_native' } : { ...all, origin: 'app_owned' };
}

/**
 * A sub-agent's chat id.
 * @param parentChatId the parent chat
 * @param subId the sub-agent id (Claude's task id, or `d<hex>`)
 */
export const childChatIdOf = (parentChatId: string, subId: string) =>
    `${parentChatId}:${
        String(subId)
            .replace(/[^A-Za-z0-9_-]/g, '')
            .slice(0, 80) || randomUUID().slice(0, 8)
    }`;

/**
 * The agent browser page a sub-agent drives: its own page of the project's one browser (§8.3), keyed by its chat.
 * @param childChatId the child chat
 */
export const pageKeyOf = (childChatId: string) => `agent:${childChatId.split(':')[1] || childChatId}`;

/**
 * The project's sub-agents that hold a slot (pending, running, waiting), across its chats.
 * @param ctx the server context
 * @param projectId the project
 */
export function activeSubagents(ctx: ForgeContext, projectId: string): SubagentRecord[] {
    return ctx.store
        .chats(projectId)
        .flatMap((s) => ctx.store.chat(projectId, s.id)?.subagents || [])
        .filter((r) => ACTIVE.has(r.status));
}

/**
 * Why a build sub-agent can't own these paths now: a bad glob, a parent-only path, or a path a running sub-agent of
 * the project already owns (two children never own the same path, §8.3).
 * @param ctx the server context
 * @param projectId the project
 * @param owns the globs asked for
 * @param extra owns of launches not registered yet (Claude calls between the gate and task_started)
 * @returns the refusal ('' = fine)
 */
export function ownsRefusal(ctx: ForgeContext, projectId: string, owns: string[], extra: string[][] = []): string {
    const bad = ownsProblem(owns);
    if (bad) return bad;
    for (const r of activeSubagents(ctx, projectId)) {
        if (r.role !== 'build' || !r.owns?.length) continue;
        const clash = ownsOverlap(owns, r.owns);
        if (clash) return `${clash} overlap: "${r.title}" owns ${r.owns.join(', ')} while it runs.`;
    }
    for (const o of extra) {
        const clash = ownsOverlap(owns, o);
        if (clash) return `${clash} overlap with a sub-agent that is starting.`;
    }
    return '';
}

/**
 * The write guard of a sub-agent (Forge's file tools and Claude's gate): parent-only paths and anything outside
 * its `owns` are refused; a research sub-agent writes nothing.
 * @param r the sub-agent
 * @returns rel → refusal ('' = allowed)
 */
export function childWriteGuard(r: Pick<SubagentRecord, 'role' | 'owns'>): (rel: string) => string {
    return (rel) =>
        r.role === 'research'
            ? `Research sub-agents don't write files (${rel}): ${OWNERSHIP_REFUSAL}`
            : ownershipRefusal(rel, r.owns);
}

/**
 * The sub-agent record of a child chat.
 * @param ctx the server context
 * @param projectId the project
 * @param child the child chat
 */
export function subagentOf(ctx: ForgeContext, projectId: string, child: ChatRecord): SubagentRecord | null {
    if (!child.lineage) return null;
    const parent = ctx.store.chat(projectId, child.lineage.parentChatId);
    return parent?.subagents?.find((s) => s.id === child.lineage!.subagentId) || null;
}

/**
 * Registers a sub-agent: creates its child chat (with the prompt as its first message) and adds the status record to
 * the parent.
 * @param ctx the server context
 * @param projectId the project
 * @param parentChatId the parent chat
 * @param init the record's fields (status defaults to running)
 * @param model the child chat's model
 * @returns the record
 */
export function startSubagent(
    ctx: ForgeContext,
    projectId: string,
    parentChatId: string,
    init: Omit<SubagentRecord, 'childChatId' | 'pageKey' | 'startedAt' | 'status'> & { status?: SubagentStatus },
    model: ModelSelection | null
): SubagentRecord {
    const childChatId = childChatIdOf(parentChatId, init.id);
    const parent = ctx.store.chat(projectId, parentChatId);
    if (!parent) throw new Error('Unknown parent chat');
    const now = new Date().toISOString();
    const rec: SubagentRecord = {
        ...init,
        status: init.status || 'running',
        childChatId,
        pageKey: pageKeyOf(childChatId),
        startedAt: now,
        ...(init.owns ? { owns: init.owns.map(normalizeOwns) } : {}),
    };
    const child = ctx.store.chat(projectId, childChatId) || ctx.store.createChat(projectId, model, childChatId);
    child.title = init.title.slice(0, 120) || 'Sub-agent';
    child.model = model;
    child.lineage = {
        parentChatId,
        rootChatId: parent.lineage?.rootChatId || parentChatId,
        relationship: 'subagent',
        parentTurnId: init.turnId,
        subagentId: init.id,
    };
    // A child inherits the parent's Safety switches: it can never do more than its parent.
    if (parent.safety) child.safety = { ...parent.safety };
    ctx.store.saveChat(projectId, child);
    const fresh = ctx.store.chat(projectId, parentChatId)!;
    fresh.subagents = [...(fresh.subagents || []).filter((s) => s.id !== rec.id), rec];
    ctx.store.saveChat(projectId, fresh);
    ctx.bus.emit({ type: 'subagent', projectId, chatId: parentChatId, subagent: rec });
    ctx.bus.emit({ type: 'chats', projectId });
    return rec;
}

/**
 * Changes a sub-agent's record (status, progress, result, model) and announces it. Settled statuses stamp
 * `completedAt`; a settled record only reopens with `reopen` (the reference app: only task_started reopens a task).
 * @param ctx the server context
 * @param projectId the project
 * @param parentChatId the parent chat
 * @param subId the sub-agent
 * @param patch the fields to change
 * @param reopen let a settled record become active again
 * @returns the record after the change, or null when unknown
 */
export function updateSubagent(
    ctx: ForgeContext,
    projectId: string,
    parentChatId: string,
    subId: string,
    patch: Partial<SubagentRecord>,
    reopen = false
): SubagentRecord | null {
    const parent = ctx.store.chat(projectId, parentChatId);
    const i = parent?.subagents?.findIndex((s) => s.id === subId) ?? -1;
    if (!parent || i < 0) return null;
    const cur = parent.subagents![i]!;
    if (SETTLED_SUBAGENT.has(cur.status) && patch.status && !SETTLED_SUBAGENT.has(patch.status) && !reopen) return cur;
    const next: SubagentRecord = { ...cur, ...patch };
    if (patch.status && SETTLED_SUBAGENT.has(patch.status) && !SETTLED_SUBAGENT.has(cur.status))
        next.completedAt = new Date().toISOString();
    if (patch.status && !SETTLED_SUBAGENT.has(patch.status)) delete next.completedAt;
    parent.subagents![i] = next;
    ctx.store.saveChat(projectId, parent);
    ctx.bus.emit({ type: 'subagent', projectId, chatId: parentChatId, subagent: next });
    if (patch.status && patch.status !== cur.status) ctx.bus.emit({ type: 'chats', projectId });
    return next;
}

/**
 * A child's final report: the text of its last assistant message (the reference app's subagentResultForRun,
 * subagentProjection.ts:299), the result the parent sees.
 * @param child the child chat
 * @returns the report ('' when it wrote none)
 */
export function finalReport(child: ChatRecord | null): string {
    const last = [...(child?.messages || [])].reverse().find((m) => m.role === 'assistant');
    const text = ((last?.parts || []) as any[])
        .filter((p) => p.type === 'text')
        .map((p) => String(p.text || ''))
        .join('\n\n')
        .trim();
    return text.length > 12_000 ? `${text.slice(0, 12_000)}\n… (report trimmed)` : text;
}

/**
 * The system layer a sub-agent's run gets after the stable layers (BYOK children; Claude's SubagentStart hook sends
 * the same text): its role, its paths, its browser page, the ownership rules and the final report it ends with.
 * @param r the sub-agent
 */
export function subagentLayer(r: Pick<SubagentRecord, 'role' | 'owns' | 'title' | 'pageKey'>): string {
    const role =
        r.role === 'research'
            ? 'You are a research sub-agent: you read, discover and report (files, data_*, find_pattern, show_example, search_catalog, ref_*). You write nothing.'
            : `You are a build sub-agent. You own: ${(r.owns || []).join(', ')}. Write only there (file tools and scaffold_component); everything else is refused.`;
    return `# Sub-agent: ${r.title}

${role}
Your agent browser page is your own (Forge pins it for dev_* tools); the dev server is shared. Do the work yourself: you can't start sub-agents.

${OWNERSHIP_RULES}

End with your final report: what you built or found, the files you changed, the checks you ran (compile, dev_open screenshot), and any page, placement or theme change you propose for the parent.`;
}

/* ---------------- BYOK: delegate / wait_agents (app-owned) ---------------- */

/** Parent chats whose idle-wake listener is installed (one bus listener per context). */
const wakeListeners = new WeakSet<ForgeContext>();

/**
 * Wakes the parent when its children's results are waiting and it is idle (`completionWake`, the reference app's
 * Orchestrator.ts:2277): 'always' wakes for each settled child, 'settled_only' once every child has settled. The wake
 * is a turn whose message carries the results in a `<subagent_results>` envelope (the timeline shows it as a system
 * row, not as the user's words).
 * @param ctx the server context
 * @param projectId the project
 * @param parentChatId the parent chat
 * @returns true when a wake turn started
 */
export function maybeWake(ctx: ForgeContext, projectId: string, parentChatId: string): boolean {
    if (ctx.runs.has(parentChatId)) return false;
    const parent = ctx.store.chat(projectId, parentChatId);
    const subs = (parent?.subagents || []).filter((s) => s.origin === 'app_owned');
    const waiting = subs.filter((s) => SETTLED_SUBAGENT.has(s.status) && !s.delivered);
    if (!parent || !waiting.length) return false;
    const anyActive = subs.some((s) => ACTIVE.has(s.status));
    const ready = waiting.filter((s) => (s.completionWake || 'always') === 'always' || !anyActive);
    if (!ready.length) return false;
    for (const s of ready) updateSubagent(ctx, projectId, parentChatId, s.id, { delivered: true });
    const text = resultsEnvelope(ctx, projectId, ready);
    void import('./agent/run.ts').then(({ runChat }) =>
        runChat(ctx, {
            projectId,
            chatId: parentChatId,
            message: { id: randomUUID(), role: 'user', parts: [{ type: 'text', text }] } as ForgeUIMessage,
        })
            .then(drain)
            .catch(() => {
                // The parent can't run now (no model, a limit): the results stay in its sub-agent records.
            })
    );
    return true;
}

/** The tag that marks a wake turn's message (the timeline renders it as a system row). */
export const SUBAGENT_RESULTS_TAG = 'subagent_results';

/**
 * The results of finished sub-agents as the parent model reads them.
 * @param ctx the server context
 * @param projectId the project
 * @param subs the sub-agents
 */
export function resultsEnvelope(ctx: ForgeContext, projectId: string, subs: SubagentRecord[]): string {
    const body = subs
        .map((s) => {
            const report = s.result || finalReport(ctx.store.chat(projectId, s.childChatId)) || '(no report)';
            return `<subagent id="${s.id}" title="${s.title.replace(/"/g, "'")}" status="${s.status}">\n${report}\n</subagent>`;
        })
        .join('\n');
    return `<${SUBAGENT_RESULTS_TAG}>\n${body}\n</${SUBAGENT_RESULTS_TAG}>\nYour sub-agents finished (their final reports above). Review the results, apply the page, placement or theme changes they propose, and continue.`;
}

/**
 * Reads a run's response to the end (a child's run, or a wake turn, has no browser reading it).
 * @param r the UI message stream response
 */
export async function drain(r: Response): Promise<void> {
    const reader = r.body?.getReader();
    if (!reader) return;
    for (;;) {
        const { done } = await reader.read();
        if (done) return;
    }
}

/**
 * Runs one segment of a BYOK child (its first prompt, or the continuation after an approval answer) to its end and
 * settles the record: waiting when an approval or question stopped it, failed on an error, cancelled when stopped,
 * completed with its final report otherwise. Then the parent may wake.
 * @param ctx the server context
 * @param projectId the project
 * @param parentChatId the parent chat
 * @param subId the sub-agent
 * @param message the child's new user message, or the copy of its last assistant message with the answers
 */
export async function driveChild(
    ctx: ForgeContext,
    projectId: string,
    parentChatId: string,
    subId: string,
    message: ForgeUIMessage
): Promise<void> {
    const rec = ctx.store.chat(projectId, parentChatId)?.subagents?.find((s) => s.id === subId);
    if (!rec) return;
    updateSubagent(ctx, projectId, parentChatId, subId, { status: 'running', progress: undefined }, true);
    const { runChat } = await import('./agent/run.ts');
    let error = '';
    try {
        await drain(await runChat(ctx, { projectId, chatId: rec.childChatId, message }));
    } catch (e) {
        error = String((e as Error)?.message || e).slice(0, 500);
    }
    // The run's own bookkeeping (persist, usage) ends just after the stream: wait for it to let go of the chat.
    for (let i = 0; i < 200 && ctx.runs.has(rec.childChatId); i++) await new Promise((r) => setTimeout(r, 10));
    const child = ctx.store.chat(projectId, rec.childChatId);
    const last = child?.messages.at(-1);
    const parts = (last?.role === 'assistant' ? last.parts : []) as any[];
    const meta = (last?.metadata || {}) as ForgeMessageMeta;
    const current = ctx.store.chat(projectId, parentChatId)?.subagents?.find((s) => s.id === subId);
    if (current?.status === 'cancelled') return void maybeWake(ctx, projectId, parentChatId);
    if (parts.some((p) => p.state === 'approval-requested'))
        updateSubagent(ctx, projectId, parentChatId, subId, { status: 'waiting', progress: 'Waiting for approval' });
    else if (parts.some((p) => p.type === 'tool-ask' && p.state === 'input-available'))
        updateSubagent(ctx, projectId, parentChatId, subId, { status: 'waiting', progress: 'Waiting for an answer' });
    else if (error || meta.error)
        updateSubagent(ctx, projectId, parentChatId, subId, {
            status: 'failed',
            result: error || meta.error,
        });
    else
        updateSubagent(ctx, projectId, parentChatId, subId, {
            status: 'completed',
            result: finalReport(child) || '(no report)',
            progress: undefined,
        });
    maybeWake(ctx, projectId, parentChatId);
}

/**
 * The model a delegate call asks for: `<connection id>/<model>` or a model id of the parent's connection; '' or an
 * unknown one means the parent's model.
 * @param ctx the server context
 * @param parentModel the parent's model
 * @param asked the call's `model`
 */
export function childModel(ctx: ForgeContext, parentModel: ModelSelection, asked: string | undefined): ModelSelection {
    const want = String(asked || '').trim();
    if (!want) return parentModel;
    const conns = ctx.settings.read().connections.filter((c) => c.enabled);
    const slash = want.indexOf('/');
    if (slash > 0) {
        const conn = conns.find((c) => c.id === want.slice(0, slash));
        if (conn) return { connectionId: conn.id, model: want.slice(slash + 1) };
    }
    const own = conns.find((c) => c.id === parentModel.connectionId);
    // A Claude subscription child would need its own Claude Code session: BYOK children stay on BYOK connections.
    if (own && own.kind !== 'claude-subscription') return { connectionId: own.id, model: want };
    return parentModel;
}

/**
 * The parent's delegation tools on BYOK runs: `delegate` (the reference app's delegate_task with
 * `workspaceStrategy: root`, orchestrationInstructions.ts:5-30) and `wait_agents` (its wait capability).
 * @param ctx the server context
 * @param project the project
 * @param chatId the parent chat
 * @param turnId the parent's turn (user message id)
 * @param parentModel the parent's model
 */
export function delegateTools(
    ctx: ForgeContext,
    project: { id: string; path: string },
    chatId: string,
    turnId: string,
    parentModel: ModelSelection
): ToolSet {
    if (!wakeListeners.has(ctx)) {
        wakeListeners.add(ctx);
        // A parent that was running when its children finished wakes once its own run ends.
        ctx.bus.on((e) => {
            if (e.type === 'run' && e.state !== 'running') setTimeout(() => maybeWake(ctx, e.projectId, e.chatId), 50);
        });
    }
    return {
        delegate: tool({
            description: `Start a sub-agent: a child chat with its own run that works in parallel with you and ends with a final report. role "research" reads and reports (data, patterns, catalog, references; no writes); role "build" writes only inside owns (one component folder each, e.g. ["components/@ns/key/**"]). Up to ${MAX_RUNNING_SUBAGENTS} run at once; two never own the same path; portal.mjs, themes/, forge.workspace.json, .plans/ and pushes stay yours. Returns the child id at once: keep working, or call wait_agents for the reports. completionWake "always" (default) wakes you with each report when you're idle; "settled_only" once all have finished.`,
            inputSchema: z.object({
                title: z.string().min(1).max(80).describe('a short name, shown in the timeline'),
                prompt: z
                    .string()
                    .min(1)
                    .max(20_000)
                    .describe('the full brief: the goal, what to read, what to build or find, the checks'),
                role: z.enum(['research', 'build']),
                owns: z.array(z.string().min(1).max(200)).max(10).optional().describe('build: the paths it may write'),
                model: z
                    .string()
                    .max(120)
                    .optional()
                    .describe('a model id of this connection, or "<connection id>/<model>" (default: yours)'),
                completionWake: z.enum(['always', 'settled_only']).optional(),
            }),
            execute: async (input, opts: any) => {
                const owns = input.role === 'build' ? input.owns || [] : undefined;
                if (activeSubagents(ctx, project.id).length >= MAX_RUNNING_SUBAGENTS)
                    return {
                        refused: true,
                        message: `${MAX_RUNNING_SUBAGENTS} sub-agents are already running in this project: wait_agents first.`,
                    };
                if (owns) {
                    const why = ownsRefusal(ctx, project.id, owns);
                    if (why) return { refused: true, message: why };
                }
                const id = `d${randomBytes(4).toString('hex')}`;
                const model = childModel(ctx, parentModel, input.model);
                const rec = startSubagent(
                    ctx,
                    project.id,
                    chatId,
                    {
                        id,
                        parentNodeId: String(opts?.toolCallId || id),
                        origin: 'app_owned',
                        prompt: input.prompt,
                        title: input.title,
                        role: input.role,
                        ...(owns ? { owns } : {}),
                        model: input.model ? `${model.connectionId}/${model.model}` : '',
                        completionWake: input.completionWake || 'always',
                        turnId,
                    },
                    model
                );
                void driveChild(ctx, project.id, chatId, id, {
                    id: randomUUID(),
                    role: 'user',
                    parts: [{ type: 'text', text: input.prompt }],
                } as ForgeUIMessage);
                return {
                    id,
                    childChatId: rec.childChatId,
                    status: 'running',
                    next: 'It runs on its own. Keep working on other parts, or call wait_agents to get its final report.',
                };
            },
        }),
        wait_agents: tool({
            description:
                "Wait for your sub-agents to finish and get their final reports (ids: some of them; default: every one that hasn't reported yet). A sub-agent waiting for the user's approval returns as waiting: tell the user, it shows above their composer.",
            inputSchema: z.object({ ids: z.array(z.string().max(40)).max(20).optional() }),
            execute: async ({ ids }, opts: any) => {
                const signal: AbortSignal | undefined = opts?.abortSignal;
                const pick = () =>
                    (ctx.store.chat(project.id, chatId)?.subagents || []).filter((s) =>
                        ids?.length ? ids.includes(s.id) : !s.delivered
                    );
                // Wait until each picked child settled or needs the user (an approval only the user can give).
                for (;;) {
                    const list = pick();
                    if (!list.length) return { agents: [], message: 'No sub-agents to wait for.' };
                    if (list.every((s) => SETTLED_SUBAGENT.has(s.status) || s.status === 'waiting')) break;
                    if (signal?.aborted) return { agents: [], message: 'Stopped while waiting.' };
                    await new Promise<void>((resolve) => {
                        const off = ctx.bus.on((e) => {
                            if (e.type === 'subagent' && e.chatId === chatId) done();
                        });
                        const timer = setTimeout(() => done(), 2000);
                        const done = () => {
                            off();
                            clearTimeout(timer);
                            resolve();
                        };
                        signal?.addEventListener('abort', done, { once: true });
                    });
                }
                const list = pick();
                for (const s of list)
                    if (SETTLED_SUBAGENT.has(s.status))
                        updateSubagent(ctx, project.id, chatId, s.id, { delivered: true });
                return {
                    agents: list.map((s) => ({
                        id: s.id,
                        title: s.title,
                        status: s.status,
                        ...(SETTLED_SUBAGENT.has(s.status)
                            ? {
                                  report:
                                      s.result ||
                                      finalReport(ctx.store.chat(project.id, s.childChatId)) ||
                                      '(no report)',
                              }
                            : { progress: s.progress || '' }),
                    })),
                };
            },
        }),
    };
}

/**
 * Stops a sub-agent (the reference app's subagent.stop, orchestrationV2.ts:3696): a BYOK child's run is aborted; a
 * Claude child is stopped through the SDK (`stopTask`). The record settles as cancelled.
 * @param ctx the server context
 * @param projectId the project
 * @param parentChatId the parent chat
 * @param subId the sub-agent
 * @returns whether it was running
 */
export async function stopSubagent(
    ctx: ForgeContext,
    projectId: string,
    parentChatId: string,
    subId: string
): Promise<boolean> {
    const rec = ctx.store.chat(projectId, parentChatId)?.subagents?.find((s) => s.id === subId);
    if (!rec || SETTLED_SUBAGENT.has(rec.status)) return false;
    updateSubagent(ctx, projectId, parentChatId, subId, { status: 'cancelled', progress: undefined });
    ctx.claude.declineAll(rec.childChatId);
    if (rec.origin === 'app_owned') ctx.runs.get(rec.childChatId)?.abort();
    else if (rec.nativeTaskRef) {
        const s = ctx.claude.sessions.get(parentChatId);
        await s?.session.stopTask?.(rec.nativeTaskRef).catch(() => {});
    }
    return true;
}

/**
 * The approvals and questions a chat's children wait on (shown above the parent's composer, the reference app's
 * ChildThreadApprovals).
 * @param ctx the server context
 * @param projectId the project
 * @param parentChatId the parent chat
 */
export function childApprovals(ctx: ForgeContext, projectId: string, parentChatId: string) {
    const out: {
        subagentId: string;
        childChatId: string;
        title: string;
        toolCallId: string;
        toolName: string;
        input: unknown;
        approvalId: string;
        reason: string;
        claude: boolean;
    }[] = [];
    for (const s of ctx.store.chat(projectId, parentChatId)?.subagents || []) {
        if (SETTLED_SUBAGENT.has(s.status)) continue;
        const child = ctx.store.chat(projectId, s.childChatId);
        const last = child?.messages.at(-1);
        if (!last || last.role !== 'assistant') continue;
        for (const p of last.parts as any[]) {
            if (p.state !== 'approval-requested' || !p.approval?.id) continue;
            out.push({
                subagentId: s.id,
                childChatId: s.childChatId,
                title: s.title,
                toolCallId: p.toolCallId,
                toolName: String(p.type).replace(/^tool-/, ''),
                input: p.input,
                approvalId: p.approval.id,
                reason: String(p.approval.requestReason || p.approval.reason || ''),
                claude: String(p.approval.id).startsWith('sdk:'),
            });
        }
    }
    return out;
}

/**
 * Answers a child's approval from the parent's view: a Claude child's call is parked in the gate (answered in place);
 * a BYOK child's run stopped at it, so the answer is applied to its message and its run continues.
 * @param ctx the server context
 * @param projectId the project
 * @param parentChatId the parent chat
 * @param a the approval and the answer
 * @returns whether anything was waiting
 */
export function answerChildApproval(
    ctx: ForgeContext,
    projectId: string,
    parentChatId: string,
    a: { childChatId: string; approvalId: string; approved: boolean }
): boolean {
    const rec = ctx.store.chat(projectId, parentChatId)?.subagents?.find((s) => s.childChatId === a.childChatId);
    if (!rec) return false;
    if (a.approvalId.startsWith('sdk:'))
        return ctx.claude.answer(a.childChatId, a.approvalId, { approved: a.approved });
    const child = ctx.store.chat(projectId, a.childChatId);
    const last = child?.messages.at(-1);
    if (!last || last.role !== 'assistant' || ctx.runs.has(a.childChatId)) return false;
    const copy = structuredClone(last) as ForgeUIMessage;
    const part = (copy.parts as any[]).find((p) => p.state === 'approval-requested' && p.approval?.id === a.approvalId);
    if (!part) return false;
    part.state = 'approval-responded';
    part.approval = { ...part.approval, approved: a.approved };
    void driveChild(ctx, projectId, parentChatId, rec.id, copy);
    return true;
}

/* ---------------- Claude: the child transcript (provider-native) ---------------- */

/**
 * Writes a Claude sub-agent's frames into its child chat: the prompt as the first message, then one assistant message
 * with its text and tool parts in Forge's shapes (the same rows as a BYOK run). Frames arrive routed by
 * `parent_tool_use_id` from claude/turn.ts; the reference app keeps them in a separate child tool-call map
 * (ClaudeAdapterV2.ts:9269-9272), here the child's own message.
 */
export class ClaudeChildTranscript {
    private message: ForgeUIMessage;
    /** Assistant message ids already counted in usage (each SDK message repeats its usage per content block). */
    private counted = new Map<string, { input: number; cachedInput: number; output: number }>();
    /** Tool calls written so far: id → part index. */
    readonly tools = new Map<string, number>();

    constructor(
        private readonly ctx: ForgeContext,
        private readonly projectId: string,
        readonly childChatId: string,
        prompt: string,
        model: ModelSelection
    ) {
        const child = ctx.store.chat(projectId, childChatId);
        const now = new Date().toISOString();
        this.message = {
            id: randomUUID(),
            role: 'assistant',
            parts: [],
            metadata: { model, createdAt: now, runner: 'claude' },
        };
        if (child && !child.messages.length) {
            child.messages = [
                {
                    id: randomUUID(),
                    role: 'user',
                    parts: [{ type: 'text', text: prompt }],
                    metadata: { createdAt: now },
                },
                this.message,
            ];
            ctx.store.saveChat(projectId, child);
        } else if (child) {
            // A resumed sub-agent continues in a new assistant message.
            child.messages.push(this.message);
            ctx.store.saveChat(projectId, child);
        }
    }

    /** Saves the child's message and tells open views (the side pane) to refresh. */
    private save() {
        const child = this.ctx.store.chat(this.projectId, this.childChatId);
        if (!child) return;
        const i = child.messages.findIndex((m) => m.id === this.message.id);
        if (i >= 0) child.messages[i] = this.message;
        else child.messages.push(this.message);
        this.ctx.store.saveChat(this.projectId, child);
        this.ctx.bus.emit({ type: 'chats', projectId: this.projectId });
    }

    /** Appends assistant text. */
    text(t: string) {
        if (!t.trim()) return;
        (this.message.parts as any[]).push({ type: 'text', text: t, state: 'done' });
        this.save();
    }

    /**
     * Writes a tool call (Forge's tool name and input shape).
     * @returns false when it was written already
     */
    toolStart(id: string, name: string, input: Record<string, unknown>): boolean {
        if (this.tools.has(id)) return false;
        const parts = this.message.parts as any[];
        this.tools.set(id, parts.length);
        parts.push({ type: `tool-${name}`, toolCallId: id, state: 'input-available', input });
        this.save();
        return true;
    }

    /** The part of a tool call. */
    private part(id: string): any {
        const i = this.tools.get(id);
        return i === undefined ? null : (this.message.parts as any[])[i];
    }

    /** The Forge tool name of a written call. */
    toolName(id: string): string {
        return String(this.part(id)?.type || '').replace(/^tool-/, '');
    }

    /** The Forge-shaped input of a written call. */
    toolInput(id: string): Record<string, unknown> {
        return this.part(id)?.input || {};
    }

    /** A tool call's result. */
    toolOutput(id: string, output: unknown) {
        const p = this.part(id);
        if (!p) return;
        p.state = 'output-available';
        p.output = output;
        delete p.approval;
        this.save();
    }

    /** A tool call that failed (or was refused by the gate). */
    toolError(id: string, errorText: string) {
        const p = this.part(id);
        if (!p) return;
        p.state = 'output-error';
        p.errorText = errorText;
        this.save();
    }

    /** A tool call the user declined. */
    toolDenied(id: string) {
        const p = this.part(id);
        if (!p) return;
        p.state = 'output-denied';
        this.save();
    }

    /** An approval request on a written call (answered from the parent's view). */
    approvalRequest(id: string, approvalId: string, reason: string) {
        const p = this.part(id);
        if (!p) return;
        p.state = 'approval-requested';
        p.approval = { id: approvalId, requestReason: reason };
        this.save();
    }

    /** The answer to an approval request. */
    approvalResponse(id: string, approved: boolean) {
        const p = this.part(id);
        if (!p) return;
        p.state = approved ? 'approval-responded' : 'output-denied';
        if (p.approval) p.approval = { ...p.approval, approved };
        this.save();
    }

    /**
     * Counts a child assistant message's usage (once per message id; the last frame's figures win).
     * @param msgId the SDK message id
     * @param usage its usage block
     */
    usage(msgId: string, usage: any) {
        if (!msgId || !usage) return;
        const cached = Number(usage.cache_read_input_tokens || 0);
        this.counted.set(msgId, {
            input: Number(usage.input_tokens || 0) + cached + Number(usage.cache_creation_input_tokens || 0),
            cachedInput: cached,
            output: Number(usage.output_tokens || 0),
        });
    }

    /** The child's summed usage. */
    totals() {
        let input = 0;
        let cachedInput = 0;
        let output = 0;
        for (const u of this.counted.values()) {
            input += u.input;
            cachedInput += u.cachedInput;
            output += u.output;
        }
        return { input, cachedInput, output, reasoning: 0 };
    }

    /**
     * Ends the child's message (task_notification, or the parent's turn ending).
     * @param error the failure, if it failed
     * @param model the model the child ran on
     */
    finish(error?: string, model?: string) {
        const meta = (this.message.metadata || {}) as ForgeMessageMeta;
        const t = this.totals();
        this.message.metadata = {
            ...meta,
            ...(model && meta.model ? { model: { ...meta.model, model } } : {}),
            finishedAt: new Date().toISOString(),
            usage: { ...t, cost: null },
            ...(error ? { error: error.slice(0, 500) } : {}),
        };
        // Calls left open (the task was stopped mid-call) get the reference app's "interrupted" result.
        for (const p of this.message.parts as any[])
            if (typeof p.type === 'string' && p.type.startsWith('tool-') && !String(p.state).startsWith('output')) {
                p.state = 'output-error';
                p.errorText = 'Interrupted: the sub-agent ended before this call finished.';
                delete p.approval;
            }
        this.save();
    }
}
