import { createHash } from 'node:crypto';
import type { Compaction, ForgeUIMessage } from '#src/server/store.ts';
import { STEER_PART } from '#src/shared/steers.ts';
import type { ToolsChangedData } from '#src/shared/tools-changed.ts';

/**
 * When a chat's Claude session must start over instead of resuming: only when something changed that merits it, like
 * new tools.
 *
 * Claude Code keeps the MCP tool definitions the agent loaded (ToolSearch) in the session itself: a resumed session
 * still reads the definitions of the rpf it started with, even when the rpf MCP server behind it is newer (after an
 * update, a tool's new options look missing). New tool names work, changed schemas don't, and nothing inside the
 * session can reload them. So each session records a fingerprint of the definitions it was given, and a turn whose
 * current definitions differ starts a fresh session that carries the conversation over as text (as T3 Code hands a
 * thread to a new provider session), instead of resuming.
 *
 * What the fingerprint leaves out, on purpose: the system prompt, Claude Code's built-in tool list, the permission
 * mode, the tools hidden by Safety and the sub-agent definitions. Forge passes them on every session open and Claude
 * Code applies them again on a resume (Forge already reopens and resumes on a Safety or plan-mode change), so they
 * never need a restart. A restart costs the prompt cache and turns the history into a shortened text copy: it happens
 * only when a definition really differs.
 */

/** One MCP tool as the server lists it. */
export interface ListedTool {
    name: string;
    description?: string;
    inputSchema?: unknown;
}

/** The tools one MCP server gives the agent. */
export interface ServerTools {
    /** The server's name in the session's `mcpServers` (tool names read `mcp__<server>__<tool>`). */
    server: string;
    tools: ListedTool[];
}

/** What a session was given: one hash over everything, one per tool (for naming what changed), rpf's version. */
export interface ToolFingerprint {
    hash: string;
    /** `<server>/<tool>` → the hash of its normalized definition. */
    tools: Record<string, string>;
    /** rpf's version when the fingerprint was taken (absent when unknown), for the chat row. */
    version?: string;
}

/**
 * A value with every object's keys sorted, whitespace runs in strings collapsed, and `required` lists sorted, so key
 * order, formatting and the order of required names never change a hash (all three carry no meaning for the model).
 * @param v the value
 * @param key the property it sits under (`required` lists are sorted)
 * @returns the normalized value
 */
export function normalizeDefinition(v: unknown, key = ''): unknown {
    if (typeof v === 'string') return v.replace(/\s+/g, ' ').trim();
    if (Array.isArray(v)) {
        const items = v.map((x) => normalizeDefinition(x));
        return key === 'required' && items.every((x) => typeof x === 'string') ? [...items].sort() : items;
    }
    if (v && typeof v === 'object') {
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(v as Record<string, unknown>).sort())
            if ((v as Record<string, unknown>)[k] !== undefined)
                out[k] = normalizeDefinition((v as Record<string, unknown>)[k], k);
        return out;
    }
    return v;
}

/**
 * A short sha256 of a value's normalized JSON.
 * @param v the value
 */
function digest(v: unknown): string {
    return createHash('sha256')
        .update(JSON.stringify(normalizeDefinition(v)))
        .digest('hex')
        .slice(0, 16);
}

/**
 * The fingerprint of the tool definitions a session gets: each tool's name, description and input schema, for every
 * MCP server. Tool and server order don't matter.
 * @param servers the servers and their tools (tools the agent is never offered already left out)
 * @param version rpf's version, kept for the chat row
 * @returns the fingerprint
 */
export function toolFingerprint(servers: ServerTools[], version?: string): ToolFingerprint {
    const tools: Record<string, string> = {};
    for (const s of servers)
        for (const t of s.tools)
            tools[`${s.server}/${t.name}`] = digest({
                name: t.name,
                description: t.description ?? '',
                inputSchema: t.inputSchema ?? {},
            });
    const keys = Object.keys(tools).sort();
    const hash = digest(keys.map((k) => [k, tools[k]]));
    return { hash, tools, ...(version ? { version } : {}) };
}

/**
 * The tools added, removed and changed between two fingerprints, by tool name, sorted.
 * @param before the session's fingerprint
 * @param after the current one
 */
export function toolDiff(before: ToolFingerprint, after: ToolFingerprint): ToolsChangedData {
    const name = (k: string) => k.slice(k.indexOf('/') + 1);
    const added: string[] = [];
    const changed: string[] = [];
    const removed: string[] = [];
    for (const [k, h] of Object.entries(after.tools)) {
        if (!(k in before.tools)) added.push(name(k));
        else if (before.tools[k] !== h) changed.push(name(k));
    }
    for (const k of Object.keys(before.tools)) if (!(k in after.tools)) removed.push(name(k));
    return {
        added: added.sort(),
        changed: changed.sort(),
        removed: removed.sort(),
        ...(before.version && after.version && before.version !== after.version
            ? { from: before.version, to: after.version }
            : {}),
    };
}

/** What a turn does with the chat's Claude session. */
export type SessionPlan =
    | { kind: 'new' }
    | { kind: 'resume'; record: boolean }
    | { kind: 'restart'; changed: ToolsChangedData };

/**
 * Whether a turn resumes the chat's Claude session or starts a fresh one that carries the conversation over.
 *
 * - No session yet: a new one.
 * - The definitions aren't known now (the MCP listing failed): resume, as before; nothing to compare.
 * - The session's fingerprint matches: resume.
 * - It differs: restart, naming what changed.
 * - The session has no fingerprint (a chat from before Forge recorded one): resume and record the current one.
 * @param o the saved session id, its fingerprint, and the current fingerprint
 */
export function planSession(o: {
    resume?: string;
    stored?: ToolFingerprint;
    now: ToolFingerprint | null;
}): SessionPlan {
    if (!o.resume) return { kind: 'new' };
    if (!o.now) return { kind: 'resume', record: false };
    if (!o.stored) return { kind: 'resume', record: true };
    if (o.stored.hash === o.now.hash) return { kind: 'resume', record: false };
    return { kind: 'restart', changed: toolDiff(o.stored, o.now) };
}

/**
 * The one line that tells the agent its tools changed and the session is new.
 * @param d what changed
 */
export function toolsChangedNote(d: ToolsChangedData): string {
    const lists = [
        d.added.length ? `added ${d.added.join(', ')}` : '',
        d.changed.length ? `changed ${d.changed.join(', ')}` : '',
        d.removed.length ? `removed ${d.removed.join(', ')}` : '',
    ].filter(Boolean);
    const what = lists.length
        ? lists.join('; ')
        : d.from && d.to
          ? `rpf went from ${d.from} to ${d.to}`
          : 'their definitions differ';
    return `(Your tools changed since this conversation started (${what}), so this is a new session with the current definitions: load the tools you use with ToolSearch; any definition you remember from earlier is out of date.)`;
}

/** How much of the conversation a restart carries over (characters; about 16k tokens). */
export const HANDOFF_MAX_CHARS = 64_000;
/** One text part's limit in the copy. */
const TEXT_MAX = 6_000;
/** A tool call's input and output limit in the copy. */
const TOOL_MAX = 300;

/**
 * Shortens a text to a limit, marking the cut.
 * @param s the text
 * @param max the limit
 */
function clip(s: string, max: number): string {
    return s.length <= max ? s : `${s.slice(0, max)}… [${s.length - max} more characters]`;
}

/**
 * A value as one short line of JSON (strings as they are).
 * @param v the value
 */
function brief(v: unknown): string {
    if (v === undefined) return '';
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return clip((s || '').replace(/\s+/g, ' '), TOOL_MAX);
}

/**
 * One message of the chat as text for the handoff: the user's words, the assistant's text and each tool call with its
 * input and result shortened. Reasoning and Forge's own rows are left out.
 * @param m the message
 * @returns the text, '' when nothing in it carries over
 */
function messageText(m: ForgeUIMessage): string {
    const lines: string[] = [];
    for (const p of m.parts as any[]) {
        if (p.type === 'text' && p.text?.trim()) lines.push(clip(p.text.trim(), TEXT_MAX));
        else if (p.type === STEER_PART && p.data?.text && p.data.status !== 'dropped')
            lines.push(`[The user, while you worked]: ${clip(p.data.text, TEXT_MAX)}`);
        else if (typeof p.type === 'string' && p.type.startsWith('tool-')) {
            const name = p.type.slice(5);
            const result =
                p.state === 'output-error'
                    ? `error: ${brief(p.errorText)}`
                    : p.state === 'output-denied' || p.approval?.approved === false
                      ? 'denied'
                      : p.output !== undefined
                        ? brief(p.output)
                        : 'no result';
            lines.push(`[tool ${name} ${brief(p.input)} → ${result}]`);
        }
    }
    if (!lines.length) return '';
    return `${m.role === 'user' ? 'User' : 'Assistant'}: ${lines.join('\n')}`;
}

/**
 * The conversation so far as one block for the first prompt of a fresh session: the latest summary of a BYOK
 * compaction (when the chat has one) and the messages after it, oldest first, within HANDOFF_MAX_CHARS. The newest
 * messages are kept; older ones are left out with a count. Claude Code's own compactions have no summary Forge can
 * read, so their messages are copied like the rest.
 * @param messages the chat's messages before the turn's own
 * @param compactions the chat's compactions
 * @param max the limit in characters
 * @returns the block, '' when there is nothing to carry
 */
export function conversationHandoff(
    messages: ForgeUIMessage[],
    compactions: Compaction[] = [],
    max = HANDOFF_MAX_CHARS
): string {
    const summary = [...compactions].reverse().find((c) => c.source !== 'claude' && c.summary);
    const from = summary ? messages.findIndex((m) => m.id === summary.upTo) + 1 : 0;
    const texts = messages.slice(from).map(messageText).filter(Boolean);
    const kept: string[] = [];
    let size = summary ? Math.min(summary.summary.length, TEXT_MAX) : 0;
    for (let i = texts.length - 1; i >= 0; i--) {
        if (size + texts[i]!.length > max && kept.length) break;
        kept.unshift(texts[i]!);
        size += texts[i]!.length;
    }
    if (!kept.length && !summary) return '';
    const left = texts.length - kept.length;
    return [
        '<previous_conversation>',
        'This chat continues in a new session. The conversation so far, oldest first (tool calls shortened):',
        summary ? `Summary of the earlier turns:\n${clip(summary.summary, TEXT_MAX)}` : '',
        left ? `(${left} earlier message${left === 1 ? '' : 's'} left out.)` : '',
        ...kept,
        '</previous_conversation>',
    ]
        .filter(Boolean)
        .join('\n\n');
}
