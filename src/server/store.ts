import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { UIMessage } from 'ai';
import type { ModelSelection } from './settings.ts';
import { projectDir, projectId, projectsRoot, readJson, writeJson } from './paths.ts';
import type { ToolFingerprint } from './claude/tool-fingerprint.ts';
import type { ApprovalMode, ChatGrant } from '#src/shared/approval-modes.ts';

/**
 * Projects and chats on disk (design §4), all under the rpf home. Nothing here writes into a project folder.
 */

/** Our metadata on assistant messages: model, usage, timing. */
export interface ForgeMessageMeta {
    model?: ModelSelection;
    createdAt?: string;
    finishedAt?: string;
    usage?: {
        input: number;
        cachedInput: number;
        output: number;
        reasoning: number;
        cost?: number | null;
        /** Claude subscription: the SDK's API-equivalent cost (not money spent). */
        apiEquivalent?: number;
        /** The cost is an estimate from the stream's tokens (a stopped Claude turn has no result to read it from). */
        estimated?: boolean;
        /**
         * Context tokens in use after the run: the last model call's input + output (what the next run starts from;
         * the context chip shows it and compaction checks it). Claude subscription turns report it from the SDK.
         */
        context?: number;
    };
    /** 'claude' for Claude subscription turns (their approvals are answered through chats.answerSdk). */
    runner?: 'claude';
    /** The error a turn ended with (the sidebar shows Failed until the chat is opened). */
    error?: string;
}

/**
 * A compaction (design §4.1): the messages up to `upTo` (inclusive) are summarized for the model; the UI keeps them
 * and shows a divider after `upTo` with the summary behind "Show summary".
 */
export interface Compaction {
    upTo: string;
    summary: string;
    at: string;
    /** User turns the summary replaced. */
    turns: number;
    /** Estimated tokens before and after (the summary). */
    before: number;
    after: number;
    model: ModelSelection;
    cost: number | null;
    /**
     * 'claude': Claude Code compacted its own context (its summary stays inside Claude Code). Shown as the same
     * divider, but ignored when a BYOK model runs the chat later: it gets the full history instead.
     */
    source?: 'claude';
}

export type ForgeUIMessage = UIMessage<ForgeMessageMeta>;

/** What the model's context held after the last run, kept so the next run sends the same request prefix. */
export interface ChatContextState {
    /** Tool calls whose outputs were cleared from the model's context (stubs with a read_output id). */
    cleared?: string[];
    /** Deferred tools loaded with load_tools. */
    tools?: string[];
}

/**
 * A plan file one of the chat's turns wrote (.plans/forge-portal-builder.md §6.2): one record per file. Title, phases,
 * the checklist and the checks are read from the file when shown (server/plans.ts), so the file stays the truth.
 */
export interface PlanRecord {
    /** Stable per chat and path. */
    id: string;
    /** Project-relative, forward slashes (`.plans/hr-portal.md`). */
    path: string;
    /** The reference app's plan statuses plus Forge's approval: draft → approved → implementing → completed. */
    status: 'draft' | 'approved' | 'implementing' | 'completed' | 'superseded';
    /** 'file': written with the file tools (the default flow); 'plan-mode': captured in plan mode and saved by Forge. */
    source: 'file' | 'plan-mode';
    createdAt: string;
    updatedAt: string;
    /** The turns (user message ids) that wrote it, oldest first: the card sits under the newest. */
    turns: string[];
    /** Writes after the first ("Revised 3×"). */
    revisions: number;
    /** sha256 of the approved file (forge-core planHash). */
    approvedHash?: string;
    /** The approved text, to tell progress (ticked boxes, notes) from real changes. */
    approvedContent?: string;
    approvedAt?: string;
    /** "Approve anyway": the errors the user approved over. */
    approvedAnyway?: { severity: string; code: string; section: string; line: number; message: string }[];
    /** The phase being built (its id as written, "1"). */
    phase?: string;
    /** "Pause after each phase": auto-continue off. */
    pauseAfterPhase?: boolean;
    /** Why the build stopped at its last phase boundary (shown on the card until it goes on). */
    stopped?: string;
    /** "Approve and build in a new chat": the chat the build moved to. */
    handedTo?: string;
    /** The plan that replaced this one. */
    supersededBy?: string;
}

/**
 * A sub-agent's status: the reference app's values (OrchestrationV2Subagent, orchestrationV2.ts:1038-1079), so the
 * timeline, the side pane and the Build plan tab read them the same way.
 */
export type SubagentStatus =
    | 'idle'
    | 'pending'
    | 'running'
    | 'waiting'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'interrupted';

/** Statuses a sub-agent no longer leaves on its own (the reference app's settled set). */
export const SETTLED_SUBAGENT = new Set<SubagentStatus>(['completed', 'failed', 'cancelled', 'interrupted']);

/**
 * One sub-agent of a chat (.plans/forge-portal-builder.md §8.2): the reference app's status record, kept on the parent
 * chat's `subagents[]` and pushed to the browser as a `subagent` event on every change.
 */
export interface SubagentRecord {
    /** Stable id: the Claude task id, or `d<n>` for a delegate call. */
    id: string;
    /** The tool call that started it (Claude's Agent / Task call, or the delegate call): its timeline row. */
    parentNodeId: string;
    /** 'provider_native': a Claude Agent / Task sub-agent; 'app_owned': started by Forge's delegate tool (BYOK). */
    origin: 'provider_native' | 'app_owned';
    /** The child chat (`<parentChatId>:<id>`), never listed in the sidebar. */
    childChatId: string;
    /** Claude's task id (provider_native). */
    nativeTaskRef?: string;
    prompt: string;
    title: string;
    /** research: reads only; build: writes inside `owns`. */
    role: 'research' | 'build';
    /** Globs the sub-agent may write (build role). */
    owns?: string[];
    /** The model asked for ('' = the parent's). */
    model: string;
    /** The model that actually ran (Claude: read from the child's messages). */
    executedModel?: string;
    status: SubagentStatus;
    /** The latest progress line (Claude task_progress, or the child's last tool). */
    progress?: string;
    /** The child's final report, once it ended. */
    result?: string;
    /** 'always' (default): an idle parent wakes when this child ends; 'settled_only': when all children have. */
    completionWake?: 'always' | 'settled_only';
    /** The agent browser page the child drives (its own page of the project's one browser). */
    pageKey: string;
    /** The parent turn (user message id) that started it. */
    turnId: string;
    startedAt: string;
    completedAt?: string;
    /** The child's result reached the parent (wait_agents, a wake turn, or the Claude Agent call's own result). */
    delivered?: boolean;
}

/** A child chat's place under its parent (the reference app's thread lineage, orchestrationV2.ts:189-206). */
export interface ChatLineage {
    parentChatId: string;
    rootChatId: string;
    relationship: 'subagent';
    /** The parent's turn (user message id) whose sub-agent this is: its edits undo with that turn. */
    parentTurnId: string;
    /** The sub-agent record id on the parent. */
    subagentId: string;
}

export interface ChatRecord {
    format: 1;
    id: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    /** The chat's own model picker (null = the project default at the next run). */
    model: ModelSelection | null;
    /** The Safety chip's switches (absent = Safe: both off). */
    safety?: { remoteWrites: boolean; browserWrites: boolean };
    /** The approval mode (absent: the default, Workspace; shared/approval-modes.ts). */
    approvalMode?: ApprovalMode;
    /** "Allow for this chat" grants: rules, never command prefixes. */
    grants?: ChatGrant[];
    /** Claude subscription: the Agent SDK's session id, so the next turn resumes the conversation. */
    sdkSessionId?: string;
    /**
     * Claude subscription: the continuation key (ClaudeProvider.continuationKey, the config folder) the session
     * lives under. Only a Claude connection with the same key can resume it (the model picker and run.ts enforce it).
     */
    sdkContinuationKey?: string;
    /**
     * Claude subscription: Claude's running `total_cost_usd` for the session after the chat's last turn. A resumed
     * session restores that total, so the next turn's cost is the difference from this (claude/usage.ts turnCost).
     */
    sdkCostTotal?: number;
    /**
     * Claude subscription: the fingerprint of the MCP tool definitions the chat's Claude session was given. A turn
     * whose current definitions differ starts a fresh session instead of resuming (claude/tool-fingerprint.ts).
     */
    sdkTools?: ToolFingerprint;
    /** Compactions, oldest first (the model sees the latest summary and the messages after its `upTo`). */
    compactions?: Compaction[];
    /** BYOK runs: cleared outputs and loaded tools (absent = none). */
    context?: ChatContextState;
    /** When the user last opened the chat (the sidebar's "Done" is a finished turn after this). */
    visitedAt?: string;
    /** Pinned chats sort first in the sidebar. */
    pinned?: boolean;
    /**
     * The reference app's interaction mode (absent = 'build'): 'plan' investigates read-only and ends in a proposed
     * plan (Claude's permission mode 'plan', BYOK's read-only tool set and propose_plan). Effective from the next turn.
     */
    interactionMode?: 'build' | 'plan';
    /** Plan files this chat's turns wrote (one record per file). */
    plans?: PlanRecord[];
    /** A sub-agent's chat: its parent. Such chats are never listed and are deleted with the parent. */
    lineage?: ChatLineage;
    /** This chat's sub-agents (status records), oldest first. */
    subagents?: SubagentRecord[];
    messages: ForgeUIMessage[];
}

/**
 * What a chat is waiting on, for the sidebar's status slot (the reference sidebar's statuses that Forge has):
 * an approval, an answer to the agent's question, or a turn that ended in an error. Working comes from the live run.
 */
export type ChatWaitState = 'approval' | 'input' | 'failed' | null;

export interface ChatSummary {
    id: string;
    title: string;
    updatedAt: string;
    messages: number;
    /** The chat's model (its picker), for the sidebar's meta line. */
    model: ModelSelection | null;
    /** What the chat waits on (see ChatWaitState). */
    waiting: ChatWaitState;
    /** When its newest turn finished (null while none has). */
    finishedAt: string | null;
    visitedAt: string | null;
    pinned: boolean;
    /**
     * The reference app's "Plan Ready" (Sidebar.logic.ts): a draft plan the newest turn wrote and nothing waiting on
     * the user. Forge counts it in either mode (the reference app only in plan mode), since its default plan flow
     * runs in Build mode.
     */
    planReady: boolean;
}

/**
 * Reads the sidebar state off a chat's newest message: a pending approval or question in the newest assistant
 * message, or a turn whose stream ended in an error (stored as the message's `error` metadata).
 * @param c the stored chat
 */
export function chatWaitState(c: ChatRecord): { waiting: ChatWaitState; finishedAt: string | null } {
    const last = c.messages[c.messages.length - 1];
    if (!last || last.role !== 'assistant') return { waiting: null, finishedAt: null };
    const parts = last.parts as any[];
    const meta = (last.metadata || {}) as ForgeMessageMeta;
    const finishedAt = meta.finishedAt || null;
    if (parts.some((p) => p.state === 'approval-requested')) return { waiting: 'approval', finishedAt };
    if (parts.some((p) => p.type === 'tool-ask' && p.state === 'input-available'))
        return { waiting: 'input', finishedAt };
    if (meta.error) return { waiting: 'failed', finishedAt };
    return { waiting: null, finishedAt };
}

/**
 * Whether a chat shows "Plan Ready": a draft plan written by its newest turn, and no approval, question or failure
 * waiting (the running state is the caller's: a live run shows Working first).
 * @param c the stored chat
 */
export function planReady(c: ChatRecord): boolean {
    if (!c.plans?.length || chatWaitState(c).waiting) return false;
    const turn = [...c.messages].reverse().find((m) => m.role === 'user')?.id;
    return !!turn && c.plans.some((p) => p.status === 'draft' && p.turns[p.turns.length - 1] === turn);
}

export interface ProjectEntry {
    id: string;
    path: string;
    name: string;
    lastOpened: string;
}

interface ProjectsIndex {
    format: 1;
    /** `name`: the user's display name for the project (Settings › Projects), else the folder name. */
    projects: Record<string, { path: string; lastOpened: string; name?: string }>;
}

/**
 * Chat ids are uuids (or test ids): letters, digits and '-'. A sub-agent's chat is `<parent id>:<sub-agent id>` (the
 * reference app's `${providerThread.id}:${taskId}`), stored as `<parent id>~<sub-agent id>.json` since Windows file
 * names can't hold ':'.
 */
const CHAT_ID = /^[A-Za-z0-9-]{1,80}(?::[A-Za-z0-9_-]{1,80})?$/;

/**
 * What a parent chat's sidebar row shows for its children (the reference sidebar's pendingSubagentRequest,
 * Sidebar.logic.ts:964-994): a child's pending approval or question bubbles up.
 * @param own the parent's own wait state
 * @param children the children's wait states
 */
export function bubbleWait(own: ChatWaitState, children: ChatWaitState[]): ChatWaitState {
    if (own === 'approval' || own === 'input') return own;
    if (children.includes('approval')) return 'approval';
    if (children.includes('input')) return 'input';
    return own;
}

export class Store {
    constructor(readonly home: string) {}

    private indexFile() {
        return join(projectsRoot(this.home), 'index.json');
    }

    /** Every known project, newest first; folders that no longer exist are kept (shown as missing). */
    projects(): (ProjectEntry & { missing: boolean; folderName: string })[] {
        const idx = readJson<ProjectsIndex>(this.indexFile(), { format: 1, projects: {} });
        return Object.entries(idx.projects)
            .map(([id, p]) => ({
                id,
                path: p.path,
                name: p.name || basename(p.path),
                folderName: basename(p.path),
                lastOpened: p.lastOpened,
                missing: !existsSync(p.path),
            }))
            .sort((a, b) => b.lastOpened.localeCompare(a.lastOpened));
    }

    /**
     * Registers (or touches) a project folder and creates its state folder.
     * @param dir the project folder
     * @throws when the folder doesn't exist, or another path already owns the id
     */
    openProject(dir: string): ProjectEntry {
        const path = resolve(dir);
        if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error(`${path} is not a folder`);
        const id = projectId(path);
        const meta = join(projectDir(this.home, id), 'project.json');
        const known = readJson<{ path?: string }>(meta, {});
        // Ids are made from paths, so two paths can map to one id only by punctuation ("a b" vs "a-b"): refuse
        // rather than mix their chats.
        if (known.path && known.path !== path)
            throw new Error(`${path} maps to the same project id as ${known.path}; rename one of the folders`);
        if (!known.path) writeJson(meta, { format: 1, path });
        const now = new Date().toISOString();
        const idx = readJson<ProjectsIndex>(this.indexFile(), { format: 1, projects: {} });
        const name = idx.projects[id]?.name;
        idx.projects[id] = { path, lastOpened: now, ...(name ? { name } : {}) };
        writeJson(this.indexFile(), idx);
        return { id, path, name: name || basename(path), lastOpened: now };
    }

    /**
     * Sets (or with '' clears) a project's display name. Only Forge's index changes; the folder keeps its name.
     * @param id the project
     * @param name the new name, '' for the folder name
     */
    renameProject(id: string, name: string): void {
        const idx = readJson<ProjectsIndex>(this.indexFile(), { format: 1, projects: {} });
        const p = idx.projects[id];
        if (!p) throw new Error('Unknown project');
        if (name.trim()) p.name = name.trim().slice(0, 80);
        else delete p.name;
        writeJson(this.indexFile(), idx);
    }

    /** A project by id, or null. */
    project(id: string): (ProjectEntry & { missing: boolean; folderName: string }) | null {
        return this.projects().find((p) => p.id === id) || null;
    }

    /** Forgets a project (its chats stay on disk until the user deletes them). Never touches the folder. */
    removeProject(id: string): void {
        const idx = readJson<ProjectsIndex>(this.indexFile(), { format: 1, projects: {} });
        delete idx.projects[id];
        writeJson(this.indexFile(), idx);
    }

    private chatFile(projectId: string, chatId: string) {
        if (!CHAT_ID.test(chatId)) throw new Error('invalid chat id');
        return join(projectDir(this.home, projectId), 'chats', `${chatId.replace(':', '~')}.json`);
    }

    /** The project's chats, newest first (summaries only). */
    chats(projectId: string): ChatSummary[] {
        const dir = join(projectDir(this.home, projectId), 'chats');
        if (!existsSync(dir)) return [];
        return (
            readdirSync(dir)
                // Sub-agent chats (`<parent>~<id>.json`) are never listed: they open from their parent.
                .filter((f) => f.endsWith('.json') && !f.includes('~'))
                .map((f) => {
                    try {
                        const c = readJson<ChatRecord>(join(dir, f), null as any);
                        if (c.lineage) return null;
                        const own = chatWaitState(c);
                        // A child's pending approval or question shows on the parent's row.
                        const kids = (c.subagents || []).map((s) => {
                            const k = this.chat(projectId, s.childChatId);
                            return k ? chatWaitState(k).waiting : null;
                        });
                        return {
                            id: c.id,
                            title: c.title,
                            updatedAt: c.updatedAt,
                            messages: c.messages.length,
                            model: c.model,
                            ...own,
                            waiting: bubbleWait(own.waiting, kids),
                            visitedAt: c.visitedAt || null,
                            pinned: !!c.pinned,
                            planReady: planReady(c),
                        };
                    } catch {
                        return null;
                    }
                })
                .filter((x): x is ChatSummary => !!x)
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        );
    }

    /** One chat, or null. */
    chat(projectId: string, chatId: string): ChatRecord | null {
        const f = this.chatFile(projectId, chatId);
        return existsSync(f) ? readJson<ChatRecord>(f, null as any) : null;
    }

    /** Creates an empty chat. */
    createChat(projectId: string, model: ModelSelection | null, id: string = randomUUID()): ChatRecord {
        const now = new Date().toISOString();
        const c: ChatRecord = { format: 1, id, title: 'New chat', createdAt: now, updatedAt: now, model, messages: [] };
        writeJson(this.chatFile(projectId, id), c);
        return c;
    }

    /** Writes a chat (bumps updatedAt). */
    saveChat(projectId: string, c: ChatRecord): void {
        c.updatedAt = new Date().toISOString();
        writeJson(this.chatFile(projectId, c.id), c);
    }

    /**
     * Changes chat fields that are about the user's view of it (visited, pinned) without bumping `updatedAt`, so
     * opening or pinning a chat doesn't move it up the recency list.
     */
    patchChatView(projectId: string, chatId: string, patch: { visitedAt?: string; pinned?: boolean }): boolean {
        const c = this.chat(projectId, chatId);
        if (!c) return false;
        if (patch.visitedAt !== undefined) c.visitedAt = patch.visitedAt;
        if (patch.pinned !== undefined) c.pinned = patch.pinned || undefined;
        writeJson(this.chatFile(projectId, chatId), c);
        return true;
    }

    /**
     * Deletes a chat file (the user asked for it in the UI), with its sub-agents' chats (the reference app deletes
     * side threads with their parent, useThreadActions.ts:649-657).
     */
    deleteChat(projectId: string, chatId: string): void {
        rmSync(this.chatFile(projectId, chatId), { force: true });
        for (const id of this.childIds(projectId, chatId)) rmSync(this.chatFile(projectId, id), { force: true });
    }

    /**
     * The ids of a chat's sub-agent chats on disk (`<chatId>~*.json`).
     * @param projectId the project
     * @param chatId the parent chat
     */
    childIds(projectId: string, chatId: string): string[] {
        const dir = join(projectDir(this.home, projectId), 'chats');
        if (!existsSync(dir) || chatId.includes(':')) return [];
        const prefix = `${chatId}~`;
        return readdirSync(dir)
            .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
            .map((f) => f.slice(0, -5).replace('~', ':'))
            .filter((id) => CHAT_ID.test(id));
    }
}

/**
 * A chat title from the first user message: its first line, trimmed to 60 characters. (F5 replaces this with a
 * helper-model title when a helper is set.)
 */
export function titleFrom(text: string): string {
    const line = String(text || '')
        // A file the composer inserted as `[Card.tsx](src/Card.tsx)` reads as its name, as its chip does.
        .replace(/\[((?:\\.|[^[\]\\])*)\]\([^)\s]+\)/g, (_m, label: string) =>
            label.replace(/\\(.)/g, '$1').replace(/&#91;/g, '[').replace(/&#93;/g, ']')
        )
        .split('\n')
        .map((s) => s.trim())
        .find(Boolean);
    if (!line) return 'New chat';
    return line.length > 60 ? line.slice(0, 57).trimEnd() + '…' : line;
}
