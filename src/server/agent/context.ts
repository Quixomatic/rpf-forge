import { tool, type ModelMessage, type ToolSet } from 'ai';
import { z } from 'zod';
import type { Ledger } from '#src/server/ledger.ts';
import type { ChatRecord, ForgeUIMessage } from '#src/server/store.ts';
import type { Connection, ModelInfo } from '#src/server/settings.ts';

/**
 * Context management, our thin layer (design §4.1): tool outputs over ~4k tokens go to the model as head + tail + a
 * digest line with the full text kept as a blob (`read_output` reads more); only the newest screenshots stay images;
 * re-reads of an unchanged file are answered "unchanged"; older turns are compacted into a summary at 70% of the
 * model's window (or on /compact). The UI always keeps the full history: these only shape what the model sees.
 */

/** About 4k tokens at ~4 characters a token. */
export const TRIM_CHARS = 16_000;
const HEAD_CHARS = 9_000;
const TAIL_CHARS = 4_000;
/** Screenshots kept as images in the model context (older ones become one text line). */
export const KEEP_IMAGES = 1;
/** Compaction starts when the last run's input reached this share of the model's context window. */
export const COMPACT_AT = 0.7;
/** Turns kept verbatim after a compaction. */
export const KEEP_TURNS = 4;

/**
 * Trims one text for the model: head, a digest line naming the stored output, and tail.
 * @param store keeps the full text (content-addressed); returns its id
 */
export function trimText(text: string, store: (full: string) => string): string {
    if (text.length <= TRIM_CHARS) return text;
    const id = store(text).slice(0, 16);
    const lines = text.split('\n').length;
    const head = text.slice(0, HEAD_CHARS);
    const tail = text.slice(-TAIL_CHARS);
    return `${head}\n… [${lines} lines, ${text.length} characters: trimmed to head and tail. read_output({ id: "${id}", from, to }) returns lines of the full output] …\n${tail}`;
}

/** A tool's model output trimmed: text parts and JSON values over the limit are cut (images pass through). */
function trimModelOutput(out: any, store: (full: string) => string): any {
    if (!out || typeof out !== 'object') return out;
    if (out.type === 'text' || out.type === 'error-text') return { ...out, value: trimText(String(out.value), store) };
    if (out.type === 'json' || out.type === 'error-json') {
        const s = JSON.stringify(out.value);
        return s.length > TRIM_CHARS ? { type: 'text', value: trimText(s, store) } : out;
    }
    if (out.type === 'content' && Array.isArray(out.value))
        return {
            ...out,
            value: out.value.map((p: any) => (p.type === 'text' ? { ...p, text: trimText(String(p.text), store) } : p)),
        };
    return out;
}

/**
 * Wraps every tool so its model output is trimmed (the UI's copy of the output stays whole).
 * @param ledger the blob store for full outputs
 */
export function trimTools(tools: ToolSet, ledger: Ledger, projectId: string): ToolSet {
    const store = (full: string) => ledger.putText(projectId, full)!;
    const out: ToolSet = {};
    for (const [name, t] of Object.entries(tools) as [string, any][]) {
        const inner = t.toModelOutput;
        out[name] = {
            ...t,
            toModelOutput: async (opts: any) => {
                const base = inner
                    ? await inner(opts)
                    : typeof opts.output === 'string'
                      ? { type: 'text', value: opts.output }
                      : { type: 'json', value: opts.output ?? null };
                return trimModelOutput(base, store);
            },
        };
    }
    return out;
}

/** `read_output`: lines of a trimmed tool output, by the id its digest line named. */
export function readOutputTool(ledger: Ledger, projectId: string) {
    return tool({
        description:
            'Read lines of a tool output that was trimmed (its digest line names the id). Returns up to 400 lines.',
        inputSchema: z.object({
            id: z.string().regex(/^[a-f0-9]{16,64}$/),
            from: z.number().int().min(1).default(1),
            to: z.number().int().min(1).optional(),
        }),
        execute: async ({ id, from, to }) => {
            const hit = ledger.findText(projectId, id);
            if (hit === null) return { error: 'No stored output with that id' };
            const lines = hit.split('\n');
            const end = Math.min(lines.length, to ?? from + 399, from + 399);
            return { id, totalLines: lines.length, from, to: end, content: lines.slice(from - 1, end).join('\n') };
        },
    });
}

/** Whether a model-message content part is an image (file part with an image media type, or legacy image data). */
function isImagePart(p: any): boolean {
    if (!p || typeof p !== 'object') return false;
    if (p.type === 'image' || p.type === 'image-data' || p.type === 'image-url') return true;
    return (p.type === 'file' || p.type === 'media') && /^image\//.test(String(p.mediaType || ''));
}

/**
 * Keeps only the newest screenshots as images (design §4.1): older image parts in tool results become one text line,
 * so long browser sessions don't fill the window with pictures. The newest user message's attachments are exempt.
 * Returns new message objects; the input is unchanged.
 */
export function pruneImages(messages: ModelMessage[], keep = KEEP_IMAGES): ModelMessage[] {
    let seen = 0;
    const out = messages.slice();
    // The images the user attached to the newest message always go whole (the turn is about them); older
    // attachments count with the screenshots, and their saved-path lines stay in the text.
    const newestUser = out.findLastIndex((m) => m.role === 'user');
    for (let i = out.length - 1; i >= 0; i--) {
        const m: any = out[i];
        if (!Array.isArray(m.content) || i === newestUser) continue;
        let changed = false;
        const content = m.content.map((c: any) => {
            if (c.type === 'tool-result' && c.output?.type === 'content' && Array.isArray(c.output.value)) {
                const value = [...c.output.value].reverse().map((p: any) => {
                    if (!isImagePart(p)) return p;
                    seen++;
                    if (seen <= keep) return p;
                    changed = true;
                    return {
                        type: 'text',
                        text: '[an earlier screenshot, removed from context: only the newest are kept]',
                    };
                });
                return { ...c, output: { ...c.output, value: value.reverse() } };
            }
            if (isImagePart(c)) {
                seen++;
                if (seen > keep) {
                    changed = true;
                    return { type: 'text', text: '[an earlier image, removed from context]' };
                }
            }
            return c;
        });
        if (changed) out[i] = { ...m, content };
    }
    return out;
}

/**
 * Re-reads (design §4.1): a full read of a file whose content hasn't changed since the chat last read it in full
 * (after the latest compaction) is answered "unchanged since turn N", unless `force`. Wraps read_file.
 * @param chat the chat (its earlier read_file results)
 * @param hash the current content's hash for a path, or null when unreadable
 * @param cleared tool calls whose output was cleared from the model's context (a cleared read doesn't count: the
 *   model no longer has that content)
 */
export function dedupeReads(
    tools: ToolSet,
    chat: ChatRecord,
    hash: (rel: string) => string | null,
    sha: (t: string) => string,
    cleared: ReadonlySet<string> = new Set()
): ToolSet {
    const t: any = tools.read_file;
    if (!t?.execute) return tools;
    const start = visibleFrom(chat);
    const last = new Map<string, { hash: string; turn: number; call: string }>();
    let turn = 0;
    chat.messages.forEach((m, i) => {
        if (m.role === 'user') turn++;
        if (i < start || m.role !== 'assistant') return;
        for (const p of m.parts as any[]) {
            if (p.type !== 'tool-read_file' || p.state !== 'output-available') continue;
            const o = p.output;
            if (!o || o.error || o.binary || typeof o.content !== 'string') continue;
            if (o.from !== 1 || o.to !== o.totalLines) continue; // partial reads don't count
            last.set(o.path, { hash: sha(o.content), turn, call: String(p.toolCallId || '') });
        }
    });
    return {
        ...tools,
        read_file: {
            ...t,
            inputSchema: t.inputSchema.extend({
                force: z.boolean().optional().describe('read again even if unchanged since your last full read'),
            }),
            execute: async (input: any, opts: any) => {
                const prev =
                    !input.force && !input.offset && !input.limit
                        ? last.get(String(input.path).replace(/^\.\//, ''))
                        : undefined;
                if (prev && !cleared.has(prev.call) && hash(String(input.path)) === prev.hash)
                    return {
                        path: input.path,
                        unchanged: true,
                        note: `Unchanged since you read it in turn ${prev.turn}: that content is still current. Pass force: true to read it again.`,
                    };
                const r = await t.execute(input, opts);
                if (r && typeof r.content === 'string' && r.from === 1 && r.to === r.totalLines)
                    last.set(r.path, { hash: sha(r.content), turn: turn + 1, call: String(opts?.toolCallId || '') });
                return r;
            },
        },
    };
}

/** Index of the first message the model still sees (after the latest compaction). */
export function visibleFrom(chat: ChatRecord): number {
    const c = chat.compactions?.filter((x) => x.source !== 'claude').at(-1);
    if (!c) return 0;
    const i = chat.messages.findIndex((m) => m.id === c.upTo);
    return i < 0 ? 0 : i + 1;
}

/**
 * Where a compaction would cut: the last message before the newest KEEP_TURNS user turns.
 * @returns the message id to summarize up to (inclusive), or null when there's nothing old enough
 */
export function compactionCut(chat: ChatRecord, keep = KEEP_TURNS): string | null {
    const start = visibleFrom(chat);
    const users = chat.messages.map((m, i) => (m.role === 'user' && i >= start ? i : -1)).filter((i) => i >= 0);
    if (users.length <= keep) return null;
    const cutIndex = users[users.length - keep]! - 1;
    return cutIndex >= start ? chat.messages[cutIndex]!.id : null;
}

/** The instruction for the helper model (also the replay model's cue). */
export const COMPACTION_PROMPT = `You are compacting an agent conversation for Forge. Summarize the conversation so far so the agent can continue
without it. Use these sections, terse and factual:
## Goal
## Decisions
## Files touched (path: what changed; current state)
## Open problems
## Last push plan (planHash, if any)
## User preferences
Do not invent anything. Keep code identifiers exact.`;

/**
 * The older turns as plain text for the summary call (tool calls as one line each, outputs shortened).
 * @param messages the messages to summarize
 */
export function transcript(messages: ForgeUIMessage[], previousSummary?: string): string {
    const out: string[] = [];
    if (previousSummary) out.push(`[Earlier summary]\n${previousSummary}`);
    for (const m of messages) {
        for (const p of m.parts as any[]) {
            if (p.type === 'text') out.push(`${m.role === 'user' ? 'User' : 'Agent'}: ${p.text}`);
            else if (typeof p.type === 'string' && p.type.startsWith('tool-')) {
                const out1 = p.output === undefined ? '' : JSON.stringify(p.output).slice(0, 400);
                out.push(`Tool ${p.type.slice(5)}(${JSON.stringify(p.input ?? {}).slice(0, 300)}) → ${out1}`);
            }
        }
    }
    return out.join('\n');
}

/** A rough token estimate for text (4 characters a token), used for the "96k → 8.7k" figures. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

// ---------------------------------------------------------------------------------------------------------------------
// Request shaping per step (what a run sends; measured by test/budget.ts against a recorded run)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * How screenshots reach the model:
 * - `native`: image parts inside the tool result (Anthropic, OpenAI, Google);
 * - `user`: the provider's tool messages carry text only (z.ai, OpenAI-compatible), so the image follows the tool
 *   results as a user message;
 * - `none`: the model has no vision, so the screenshot is described in one line. Without this, the OpenAI-style
 *   providers stringify the image part, base64 and all, into the tool message: the recorded GLM 5.3 run spent about
 *   70% of its input on PNG data the model couldn't see.
 */
export type ImageMode = 'native' | 'user' | 'none';

/**
 * The image mode for a connection's model.
 * @param conn the connection (its kind decides whether tool results can carry images)
 * @param info the model's info (`vision`), from the connection's list or the built-in one
 */
export function imageMode(conn: Pick<Connection, 'kind'>, info: Pick<ModelInfo, 'vision'> | undefined): ImageMode {
    switch (conn.kind) {
        case 'anthropic':
        case 'openai':
        case 'google':
            return info?.vision === false ? 'none' : 'native';
        case 'zai':
        case 'openai-compatible':
            return info?.vision === true ? 'user' : 'none';
        default:
            return 'native';
    }
}

/**
 * How screenshots are encoded for a connection: WebP for the providers whose APIs document it for image input
 * (Anthropic, OpenAI and Google all list image/webp), PNG for z.ai and OpenAI-compatible servers (z.ai's vision docs
 * name jpg and png only; an arbitrary OpenAI-compatible server may not decode WebP).
 * @param conn the connection
 */
export function imageFormatFor(conn: Pick<Connection, 'kind'>): 'webp' | 'png' {
    return conn.kind === 'anthropic' || conn.kind === 'openai' || conn.kind === 'google' ? 'webp' : 'png';
}

/** The line a screenshot becomes for a model without vision. */
export const NO_VISION_NOTE =
    '[screenshot taken: the user sees it in Forge. This model cannot view images, so check the page with dev_eval or dev_inspect instead]';

/**
 * Places screenshots for the provider: keeps the newest `keep` images, turns older ones into one line, and for `user`
 * mode moves tool-result images into a user message right after the tool results; for `none` every image becomes
 * the no-vision line. Returns new message objects; the input is unchanged.
 */
export function placeImages(messages: ModelMessage[], mode: ImageMode, keep = KEEP_IMAGES): ModelMessage[] {
    if (mode === 'native') return pruneImages(messages, keep);
    const pruned = mode === 'none' ? messages : pruneImages(messages, keep);
    const out: ModelMessage[] = [];
    for (const m of pruned as any[]) {
        if (m.role !== 'tool' || !Array.isArray(m.content)) {
            out.push(m);
            continue;
        }
        const moved: any[] = [];
        const content = m.content.map((c: any) => {
            if (c.type !== 'tool-result' || c.output?.type !== 'content' || !Array.isArray(c.output.value)) return c;
            if (!c.output.value.some(isImagePart)) return c;
            const value = c.output.value.map((p: any) => {
                if (!isImagePart(p)) return p;
                if (mode === 'none') return { type: 'text', text: NO_VISION_NOTE };
                moved.push(p.type === 'file' ? { type: 'file', mediaType: p.mediaType, data: p.data } : p);
                return { type: 'text', text: '[screenshot: attached in the next message]' };
            });
            return { ...c, output: { ...c.output, value } };
        });
        out.push({ ...m, content });
        if (moved.length)
            out.push({
                role: 'user',
                content: [{ type: 'text', text: 'The screenshot from the tool result above:' }, ...moved],
            } as ModelMessage);
    }
    return out;
}

/** Tool results kept whole however old they are: the newest few. */
export const KEEP_RECENT_RESULTS = 8;
/** A tool result shorter than this is never cleared (a stub would save little). */
export const CLEAR_MIN_CHARS = 2_000;
/**
 * Clearing runs in batches: only when the older, uncleared results add up to this many characters (~9k tokens), and
 * then all of them at once. Clearing changes the request prefix from the first cleared result on, so one batch costs
 * one prompt-cache miss instead of one per step.
 */
export const CLEAR_BATCH_CHARS = 32_000;
/**
 * Nothing is cleared while the history is shorter than this (~45k tokens): below it, the cache miss a batch causes
 * costs about what the smaller requests save, and the agent keeps every output it read.
 */
export const CLEAR_FLOOR_CHARS = 160_000;
/** Results that stay whole: questions, push plans (the user acts on them), and small write results. */
const NEVER_CLEAR = new Set(['ask', 'workspace_push', 'edit_file', 'write_file', 'rename_path', 'delete_path']);

/** The text of a tool result as the model sees it (images not counted). */
function resultText(output: any): string {
    if (!output || typeof output !== 'object') return String(output ?? '');
    if (output.type === 'text' || output.type === 'error-text') return String(output.value);
    if (output.type === 'json' || output.type === 'error-json') return JSON.stringify(output.value);
    if (output.type === 'content' && Array.isArray(output.value))
        return output.value
            .filter((p: any) => p.type === 'text')
            .map((p: any) => p.text)
            .join('\n');
    return '';
}

/**
 * Picks the tool results to clear from the model's context (Anthropic's "clear tool uses" idea, done client-side):
 * once the history passes CLEAR_FLOOR_CHARS, results older than the newest KEEP_RECENT_RESULTS and longer than
 * CLEAR_MIN_CHARS are cleared in batches of CLEAR_BATCH_CHARS.
 * Adds to `cleared` (once cleared, always cleared, so the prefix stays stable after a batch).
 * @returns true when this call cleared a new batch
 */
export function updateCleared(messages: ModelMessage[], cleared: Set<string>): boolean {
    const results: { id: string; size: number; tool: string }[] = [];
    let total = 0;
    for (const m of messages as any[]) {
        if (m.role !== 'tool' || !Array.isArray(m.content)) {
            // Text only: image data is placed (or dropped) separately and doesn't count toward the floor.
            const parts = Array.isArray(m.content) ? m.content.filter((c: any) => !isImagePart(c)) : m.content;
            total += JSON.stringify(parts ?? '').length;
            continue;
        }
        for (const c of m.content)
            if (c.type === 'tool-result') {
                const size = resultText(c.output).length;
                total += size;
                results.push({ id: c.toolCallId, size, tool: c.toolName });
            }
    }
    if (total < CLEAR_FLOOR_CHARS) return false;
    const older = results.slice(0, Math.max(0, results.length - KEEP_RECENT_RESULTS));
    const candidates = older.filter((r) => !cleared.has(r.id) && r.size >= CLEAR_MIN_CHARS && !NEVER_CLEAR.has(r.tool));
    if (candidates.reduce((n, r) => n + r.size, 0) < CLEAR_BATCH_CHARS) return false;
    for (const r of candidates) cleared.add(r.id);
    return true;
}

/** A short description of a tool call's input for a cleared result's stub ("portal.mjs, lines 560+"). */
function describeInput(input: any): string {
    if (!input || typeof input !== 'object') return '';
    const bits: string[] = [];
    for (const k of ['path', 'pattern', 'query', 'page', 'component', 'route', 'expression', 'keys']) {
        if (input[k] === undefined) continue;
        const v = typeof input[k] === 'string' ? input[k] : JSON.stringify(input[k]);
        bits.push(`${k}: ${v.length > 60 ? v.slice(0, 57) + '…' : v}`);
    }
    if (input.offset) bits.push(`from line ${input.offset}`);
    return bits.join(', ');
}

/**
 * Replaces cleared tool results with a one-line stub that says how to get the output back (the full text goes to
 * the blob store, so `read_output` returns it exactly; or the tool can be called again).
 * @param store keeps a full text (content-addressed) and returns its id
 */
export function applyCleared(
    messages: ModelMessage[],
    cleared: ReadonlySet<string>,
    store: (full: string) => string
): ModelMessage[] {
    if (!cleared.size) return messages;
    const inputs = new Map<string, any>();
    for (const m of messages as any[])
        if (m.role === 'assistant' && Array.isArray(m.content))
            for (const c of m.content) if (c.type === 'tool-call') inputs.set(c.toolCallId, c.input);
    return messages.map((m: any) => {
        if (m.role !== 'tool' || !Array.isArray(m.content)) return m;
        if (!m.content.some((c: any) => c.type === 'tool-result' && cleared.has(c.toolCallId))) return m;
        const content = m.content.map((c: any) => {
            if (c.type !== 'tool-result' || !cleared.has(c.toolCallId)) return c;
            const text = resultText(c.output);
            const id = store(text).slice(0, 16);
            const what = describeInput(inputs.get(c.toolCallId));
            const again = c.toolName === 'read_file' ? 'read_file again with force: true' : `${c.toolName} again`;
            return {
                ...c,
                output: {
                    type: 'text',
                    value: `[${c.toolName}${what ? ` (${what})` : ''}: ${text.length} characters, cleared from context to save space. read_output({ id: "${id}" }) returns it, or call ${again}]`,
                },
            };
        });
        return { ...m, content };
    });
}

/**
 * Drops the reasoning of earlier turns (before the newest user message). OpenAI-style providers send it back as
 * `reasoning_content` on every request; the current turn's reasoning stays, since models with interleaved thinking
 * continue from it between tool calls.
 */
export function stripOldReasoning(messages: ModelMessage[]): ModelMessage[] {
    let lastUser = -1;
    messages.forEach((m, i) => {
        if (m.role === 'user') lastUser = i;
    });
    if (lastUser <= 0) return messages;
    return messages.map((m: any, i) => {
        if (i >= lastUser || m.role !== 'assistant' || !Array.isArray(m.content)) return m;
        if (!m.content.some((c: any) => c.type === 'reasoning')) return m;
        const content = m.content.filter((c: any) => c.type !== 'reasoning');
        return { ...m, content: content.length ? content : [{ type: 'text', text: '' }] };
    });
}

/**
 * Marks the newest message as an Anthropic cache breakpoint (with the system layers' breakpoint, two of the four
 * allowed), so each step reads the previous step's prefix from the cache instead of paying for the whole history.
 */
export function markCacheTail(messages: ModelMessage[]): ModelMessage[] {
    if (!messages.length) return messages;
    const out = messages.slice();
    const last: any = out[out.length - 1];
    out[out.length - 1] = {
        ...last,
        providerOptions: { ...last.providerOptions, anthropic: { cacheControl: { type: 'ephemeral' } } },
    };
    return out;
}

/**
 * The tools sent on every request. Everything else is listed by name in the system prompt and loaded with
 * `load_tools` when needed (as Claude Code defers rarely used tools behind its tool search): their schemas are about
 * 40% of the tool block and most runs never call them.
 */
export const CORE_TOOLS = new Set([
    // Forge's own
    'read_file',
    'list_dir',
    'glob',
    'grep',
    'write_file',
    'edit_file',
    'rename_path',
    'delete_path',
    'shell',
    'ask',
    'read_output',
    'load_tools',
    // plans: the working list, and plan mode's capture point (present only in plan mode)
    'todo',
    'propose_plan',
    // parallel agents: the parent's delegate / wait_agents (absent for sub-agents and in plan mode)
    'delegate',
    'wait_agents',
    // rpf: docs and the catalog (search_catalog replaced list_components, which stays loadable)
    'search_docs',
    'read_doc',
    'search_catalog',
    'describe_component',
    'read_component_source',
    'lookup_api',
    // rpf: patterns before any new page or component (the reuse rule), and the data checks
    'find_pattern',
    'show_example',
    'data_find_tables',
    'describe_table',
    'data_query',
    // rpf: new components (every file their kind needs) and the component stage
    'scaffold_component',
    'dev_stage',
    // rpf: the portal and the agent browser
    'get_portal',
    'get_page',
    'dev_status',
    'dev_open',
    'dev_screenshot',
    'dev_eval',
    // rpf: the workspace loop (status, diff, check, the push dry run)
    'workspace_status',
    'workspace_diff',
    'workspace_check',
    'workspace_push',
]);

/** One deferred tool as the system prompt lists it. */
export interface DeferredTool {
    name: string;
    summary: string;
}

/**
 * The deferred tools of a tool set, in a stable order (the system prompt lists them, so the list must not change
 * between steps or turns while the tool set is the same).
 */
export function deferredTools(tools: ToolSet): DeferredTool[] {
    return Object.entries(tools)
        .filter(([name]) => !CORE_TOOLS.has(name))
        .map(([name, t]: [string, any]) => {
            const first = String(t.description || name)
                .replace(/\s+/g, ' ')
                .split(/(?<=\.)\s/)[0]!;
            return { name, summary: first.length > 110 ? first.slice(0, 107) + '…' : first };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * `load_tools`: makes deferred tools callable from the next step on. Loaded tools stay loaded for the chat, so later
 * turns send the same tool block (and keep hitting the prompt cache).
 * @param available the names that can be loaded
 * @param loaded the chat's loaded set (mutated)
 */
export function loadToolsTool(available: string[], loaded: Set<string>) {
    return tool({
        description:
            'Load tools listed under "More tools" in your instructions so you can call them (from your next step on). Pass their exact names.',
        inputSchema: z.object({ names: z.array(z.string()).min(1).max(20) }),
        execute: async ({ names }) => {
            const ok = names.filter((n) => available.includes(n));
            for (const n of ok) loaded.add(n);
            const unknown = names.filter((n) => !available.includes(n));
            return {
                loaded: ok,
                ...(unknown.length ? { unknown, note: 'Not in the "More tools" list.' } : {}),
            };
        },
    });
}
