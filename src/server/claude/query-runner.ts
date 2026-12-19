import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import type {
    CanUseTool,
    Options,
    PermissionResult,
    Query,
    SDKMessage,
    SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';

/**
 * How Forge talks to the Claude Agent SDK's `query()` (design §10a), behind one small interface so turns can run
 * against the real SDK or a recorded transcript.
 *
 * - **Real:** the SDK is a normal npm dependency of rpf, kept external to Forge's bundle (its license is
 *   Anthropic's, so npm installs it from Anthropic and rpf never redistributes it). It's imported lazily, on the
 *   first Claude turn or status probe, so a Forge without Claude connections never loads it.
 * - **Replay:** tests and the development preview replay ndjson transcripts we author (the reference app records
 *   its Claude transcripts the same way). A transcript lists what Forge must send (`expect_outbound`: the query's
 *   options, each prompt, each permission answer, an interrupt) and what the SDK answers (`emit_inbound`), so a
 *   replay checks Forge's side of the conversation as well as feeding it. No network, no Claude Code process.
 */

/** A running query session: messages out, prompts in (streaming input mode), interruptible. */
export interface QuerySession extends AsyncIterable<SDKMessage> {
    /**
     * Offers the next user prompt to the session: one text, or the text blocks of one message (a skill command must
     * start its own block for Claude Code to expand it). A steer passes `priority: 'next'` and a `uuid` Claude Code
     * echoes once it reads the message (`user_message_uuids` on its frames and the result).
     */
    offer(text: PromptInput, opts?: PromptOptions): void;
    /** Interrupts the current turn (the session stays usable). */
    interrupt(): Promise<void>;
    /** Ends the session (closes the prompt stream and the process). */
    close(): void;
    /** Stops one running task (a sub-agent) without interrupting the turn (the SDK's Query.stopTask). */
    stopTask?(taskId: string): Promise<void>;
}

/** How a prompt joins the session's queue (the SDK user message's `priority` and `uuid`). */
export interface PromptOptions {
    /** 'next': read at the running turn's next step (a steer); unset: a prompt that starts a turn. */
    priority?: 'now' | 'next' | 'later';
    /** The client uuid Claude Code echoes back for this message. */
    uuid?: string;
}

/** A Claude user content block Forge sends besides text: a base64 image (chat attachments). */
export interface PromptImage {
    type: 'image';
    source: { type: 'base64'; media_type: string; data: string };
}

/** One prompt: a text, or the blocks of one message (texts and images). */
export type PromptInput = string | (string | PromptImage | { type: 'text'; text: string })[];

/**
 * A prompt as a transcript lists it: texts as strings, an image as `{ type: 'image', media_type }` (no bytes).
 * @param p the prompt
 */
export function promptForTranscript(p: PromptInput): string | (string | { type: 'image'; media_type: string })[] {
    if (!Array.isArray(p)) return p;
    return p.map((b) =>
        typeof b === 'string'
            ? b
            : b.type === 'image'
              ? { type: 'image' as const, media_type: b.source.media_type }
              : b.text
    );
}

/** The query's options as Forge sets them (a subset of the SDK's own Options). */
export type QueryOptions = Options & { canUseTool: CanUseTool };

/** Opens query sessions. */
export interface QueryRunner {
    /** 'sdk' or 'replay:<file>'. */
    readonly kind: string;
    open(options: QueryOptions): QuerySession;
}

/** A pushable async queue of prompts for the SDK's streaming input. */
class PromptQueue implements AsyncIterable<SDKUserMessage> {
    private items: SDKUserMessage[] = [];
    private waiting: ((r: IteratorResult<SDKUserMessage>) => void) | null = null;
    private done = false;

    /**
     * Adds one user message (resolves a waiting reader at once).
     * @param text the prompt, or its blocks (strings become text blocks)
     * @param opts its priority and uuid (a steer)
     */
    push(text: PromptInput, opts: PromptOptions = {}): void {
        const content = Array.isArray(text)
            ? text.map((t) => (typeof t === 'string' ? { type: 'text', text: t } : t))
            : text;
        const m = {
            type: 'user',
            message: { role: 'user', content },
            parent_tool_use_id: null,
            // Forge's prompts come from the person at the keyboard (the SDK's trust gates read this).
            origin: { kind: 'human' },
            ...(opts.priority ? { priority: opts.priority } : {}),
            ...(opts.uuid ? { uuid: opts.uuid } : {}),
        } as unknown as SDKUserMessage;
        if (this.waiting) {
            const w = this.waiting;
            this.waiting = null;
            w({ value: m, done: false });
        } else this.items.push(m);
    }

    /** Ends the stream (the SDK then finishes the session). */
    end(): void {
        this.done = true;
        if (this.waiting) this.waiting({ value: undefined as never, done: true });
        this.waiting = null;
    }

    [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
        return {
            next: () => {
                const m = this.items.shift();
                if (m) return Promise.resolve({ value: m, done: false });
                if (this.done) return Promise.resolve({ value: undefined as never, done: true });
                return new Promise((r) => (this.waiting = r));
            },
        };
    }
}

/** The SDK module, imported once (lazily). */
let sdkModule: Promise<typeof import('@anthropic-ai/claude-agent-sdk')> | null = null;

/**
 * Imports the Agent SDK. A missing install (a broken npm install of rpf) rejects with an install hint.
 */
export function loadSdk(): Promise<typeof import('@anthropic-ai/claude-agent-sdk')> {
    if (!sdkModule) {
        sdkModule = import('@anthropic-ai/claude-agent-sdk').catch((e) => {
            sdkModule = null;
            throw new Error(
                `The Claude Agent SDK didn't load (${String((e as Error)?.message || e).split('\n')[0]}). Reinstall rpf to get it back.`
            );
        });
    }
    return sdkModule;
}

/** The real runner: `query()` from the Agent SDK with a streaming prompt queue. */
export const sdkRunner: QueryRunner = {
    kind: 'sdk',
    open(options) {
        const prompts = new PromptQueue();
        let q: Query | null = null;
        const ready = loadSdk().then((sdk) => (q = sdk.query({ prompt: prompts, options })));
        return {
            offer: (text, opts) => prompts.push(text, opts),
            interrupt: async () => {
                await ready;
                await q?.interrupt();
            },
            stopTask: async (taskId: string) => {
                await ready;
                await q?.stopTask(taskId);
            },
            close: () => {
                prompts.end();
                void ready.then(() => q?.close?.()).catch(() => {});
            },
            async *[Symbol.asyncIterator]() {
                const query = await ready;
                for await (const m of query) yield m;
            },
        };
    },
};

/* ---------------- Replay ---------------- */

/** One line of a transcript. */
export type TranscriptFrame =
    | { type: 'transcript_start'; scenario: string; metadata?: Record<string, unknown> }
    | { type: 'expect_outbound'; label?: string; frame: OutboundFrame }
    | { type: 'emit_inbound'; label?: string; frame: InboundFrame }
    | { type: 'runtime_exit'; status: 'success' | 'error'; message?: string }
    /** Replay only: Claude Code goes silent (a resume that never answers) until the session is closed or stopped. */
    | { type: 'stall'; label?: string };

/** What Forge must send at this point of a transcript. */
export type OutboundFrame =
    | { type: 'query.open'; options: Record<string, unknown> }
    | {
          type: 'prompt.offer';
          /**
           * `priority`, when given, must equal the offered message's priority ('next' for a steer). A steer's uuid
           * is random: inbound frames name it `"$UUID1"`, `"$UUID2"`… (the uuids offered so far, in order).
           */
          message: {
              type: 'user';
              message: { role: 'user'; content: ReturnType<typeof promptForTranscript> };
              priority?: 'now' | 'next' | 'later';
          };
      }
    | {
          type: 'permission.response';
          /**
           * `updatedInput`, when given, must equal the input Forge lets the tool run with, exactly (`$ROOT` stands for
           * the project folder): the check that only tools taking `workspace` get it pinned. `message`, when given,
           * must equal a denial's message exactly (plan mode's "captured" answer).
           */
          result: {
              behavior: 'allow' | 'deny';
              toolUseID?: string;
              updatedInput?: Record<string, unknown>;
              message?: string;
          };
      }
    | { type: 'query.interrupt' }
    /** A sub-agent stopped through the SDK (Query.stopTask). */
    | { type: 'query.stopTask'; taskId: string }
    /**
     * The answer of the hook callbacks the previous `hook.invoke` ran: each `contains` text must appear in their
     * `additionalContext` (the SubagentStart hook's rules and owned paths).
     */
    | { type: 'hook.result'; contains: string[] };

/** What the SDK sends at this point: a message, or a permission request (`canUseTool`). */
export type InboundFrame =
    | SDKMessage
    | {
          type: 'permission.request';
          toolName: string;
          input: Record<string, unknown>;
          /** `agentID`: the call comes from inside a sub-agent (the SDK's canUseTool option). */
          options?: { toolUseID?: string; suggestions?: unknown[]; agentID?: string };
      }
    /** Replay only: runs the query's hook callbacks for an event, as Claude Code would around a tool. */
    | {
          type: 'hook.invoke';
          event: 'PreToolUse' | 'PostToolUse' | 'SubagentStart';
          tool_name?: string;
          tool_input?: any;
          tool_use_id?: string;
          /** SubagentStart, and tool hooks fired inside a sub-agent. */
          agent_id?: string;
          agent_type?: string;
      }
    /** Replay only: writes a file under the query's cwd, standing in for Claude Code's own Write / Edit. */
    | { type: 'fs.write'; file_path: string; content: string };

/**
 * An inbound frame with its `"$UUID<n>"` placeholders replaced by the uuids Forge offered (a steer's is random).
 * @param frame the transcript's frame
 * @param uuids the offered uuids, in order
 */
function withUuids(frame: unknown, uuids: string[]): unknown {
    const text = JSON.stringify(frame);
    if (!text.includes('"$UUID')) return frame;
    return JSON.parse(text.replace(/"\$UUID(\d+)"/g, (all, n) => (uuids[n - 1] ? JSON.stringify(uuids[n - 1]) : all)));
}

/** A replay that doesn't match what Forge did (a test failure, with the frame's label). */
export class ReplayMismatch extends Error {}

/**
 * Parses a transcript file (ndjson, one frame per line; blank lines and `//` comments allowed).
 * @param file the transcript path
 */
export function readTranscript(file: string): TranscriptFrame[] {
    return readFileSync(file, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('//'))
        .map((l) => JSON.parse(l) as TranscriptFrame);
}

/**
 * True when every key of `want` matches `got` (deeply; arrays by position and length). `{ "$includes": [...] }`
 * matches an array that contains each listed value (for lists whose rest depends on the run, like disallowedTools).
 * The string `"*"` matches any value that is present (a prompt whose text a test checks on its own).
 */
export function subsetMatches(want: unknown, got: unknown): boolean {
    if (want === '*') return got !== undefined;
    if (want === null || typeof want !== 'object') return want === got;
    if (!Array.isArray(want) && Array.isArray((want as any).$includes))
        return Array.isArray(got) && (want as any).$includes.every((w: unknown) => got.includes(w));
    if (Array.isArray(want))
        return Array.isArray(got) && got.length === want.length && want.every((w, i) => subsetMatches(w, got[i]));
    if (!got || typeof got !== 'object') return false;
    return Object.entries(want as Record<string, unknown>).every(([k, v]) =>
        subsetMatches(v, (got as Record<string, unknown>)[k])
    );
}

/**
 * A runner that replays a transcript. Prompts, permission answers and interrupts Forge sends are checked against the
 * transcript's `expect_outbound` frames; a mismatch ends the session with a ReplayMismatch.
 * @param file the transcript
 * @param opts.delayMs pause before each inbound frame (the development preview, so streaming is visible)
 */
export function replayRunner(file: string, opts: { delayMs?: number } = {}): QueryRunner {
    return {
        kind: `replay:${file}`,
        open(options) {
            const frames = readTranscript(file);
            const prompts: { text: PromptInput; opts: PromptOptions }[] = [];
            /** The uuids of the prompts offered so far, in order (inbound "$UUID<n>" placeholders name them). */
            const uuids: string[] = [];
            let promptWaiter: (() => void) | null = null;
            let interrupted = false;
            let interruptWaiter: (() => void) | null = null;
            const stopped: string[] = [];
            let closed = false;
            const wake = () => {
                promptWaiter?.();
                promptWaiter = null;
                interruptWaiter?.();
                interruptWaiter = null;
            };
            const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
            return {
                offer: (text, opts = {}) => {
                    prompts.push({ text, opts });
                    if (opts.uuid) uuids.push(opts.uuid);
                    wake();
                },
                interrupt: async () => {
                    interrupted = true;
                    wake();
                },
                stopTask: async (taskId: string) => {
                    stopped.push(taskId);
                    wake();
                },
                close: () => {
                    closed = true;
                    wake();
                },
                async *[Symbol.asyncIterator]() {
                    for (let i = 0; i < frames.length; i++) {
                        if (closed) return;
                        const f = frames[i]!;
                        const where = `${file.split(/[\\/]/).pop()} frame ${i + 1}${'label' in f && f.label ? ` (${f.label})` : ''}`;
                        if (f.type === 'transcript_start') continue;
                        if (f.type === 'stall') {
                            while (!closed && !interrupted) await new Promise<void>((r) => (promptWaiter = r));
                            return;
                        }
                        if (f.type === 'runtime_exit') {
                            if (f.status === 'error') throw new Error(f.message || 'Claude Code exited with an error');
                            return;
                        }
                        if (f.type === 'expect_outbound') {
                            const o = f.frame;
                            if (o.type === 'query.open') {
                                if (!subsetMatches(o.options, options))
                                    throw new ReplayMismatch(`${where}: the query options differ from the transcript`);
                                continue;
                            }
                            if (o.type === 'prompt.offer') {
                                while (!prompts.length && !closed) await new Promise<void>((r) => (promptWaiter = r));
                                if (closed) return;
                                const offered = prompts.shift()!;
                                const got = promptForTranscript(offered.text);
                                const want = o.message.message.content;
                                if (o.message.priority !== undefined && offered.opts.priority !== o.message.priority)
                                    throw new ReplayMismatch(
                                        `${where}: expected priority ${o.message.priority}, got ${offered.opts.priority ?? 'none'}`
                                    );
                                // A transcript prompt of "*" accepts any text (fixtures shared by several tests); text
                                // blocks are listed as an array of their texts.
                                if (want !== '*' && JSON.stringify(got) !== JSON.stringify(want))
                                    throw new ReplayMismatch(
                                        `${where}: expected the prompt ${JSON.stringify(want)}, got ${JSON.stringify(got)}`
                                    );
                                continue;
                            }
                            if (o.type === 'query.stopTask') {
                                while (!stopped.includes(o.taskId) && !closed)
                                    await new Promise<void>((r) => (interruptWaiter = r));
                                continue;
                            }
                            if (o.type === 'hook.result') continue;
                            if (o.type === 'query.interrupt') {
                                while (!interrupted && !closed) await new Promise<void>((r) => (interruptWaiter = r));
                                interrupted = false;
                                continue;
                            }
                            throw new ReplayMismatch(`${where}: unexpected outbound frame ${o.type}`);
                        }
                        // emit_inbound
                        if (opts.delayMs) await sleep(opts.delayMs);
                        const m = withUuids(f.frame, uuids) as InboundFrame;
                        if (m.type === 'hook.invoke') {
                            const h = m as Extract<InboundFrame, { type: 'hook.invoke' }>;
                            const ac = new AbortController();
                            const file = isAbsolute(String(h.tool_input?.file_path || ''))
                                ? h.tool_input.file_path
                                : resolve(String(options.cwd || '.'), String(h.tool_input?.file_path || ''));
                            const contexts: string[] = [];
                            for (const group of (options.hooks as any)?.[h.event] || [])
                                for (const fn of group.hooks || []) {
                                    const out = await fn(
                                        h.event === 'SubagentStart'
                                            ? {
                                                  hook_event_name: h.event,
                                                  agent_id: h.agent_id,
                                                  agent_type: h.agent_type,
                                              }
                                            : {
                                                  hook_event_name: h.event,
                                                  tool_name: h.tool_name,
                                                  tool_input: { ...h.tool_input, file_path: file },
                                                  tool_use_id: h.tool_use_id,
                                                  ...(h.agent_id ? { agent_id: h.agent_id } : {}),
                                              },
                                        h.tool_use_id,
                                        { signal: ac.signal }
                                    );
                                    const extra = out?.hookSpecificOutput?.additionalContext;
                                    if (typeof extra === 'string') contexts.push(extra);
                                }
                            const next = frames[i + 1];
                            if (next?.type === 'expect_outbound' && next.frame.type === 'hook.result') {
                                const text = contexts.join('\n');
                                const missing = next.frame.contains.find((c) => !text.includes(c));
                                if (missing !== undefined)
                                    throw new ReplayMismatch(
                                        `${where}: the ${h.event} hook's context lacks ${JSON.stringify(missing)}`
                                    );
                                i++;
                            }
                            continue;
                        }
                        if (m.type === 'fs.write') {
                            const w = m as Extract<InboundFrame, { type: 'fs.write' }>;
                            const file = resolve(String(options.cwd || '.'), w.file_path);
                            mkdirSync(dirname(file), { recursive: true });
                            writeFileSync(file, w.content);
                            continue;
                        }
                        if (m.type === 'permission.request') {
                            const req = m as Extract<InboundFrame, { type: 'permission.request' }>;
                            const ac = new AbortController();
                            const input =
                                typeof req.input.file_path === 'string' && !isAbsolute(req.input.file_path)
                                    ? {
                                          ...req.input,
                                          file_path: resolve(String(options.cwd || '.'), req.input.file_path),
                                      }
                                    : req.input;
                            const r: PermissionResult = (await options.canUseTool(req.toolName, input, {
                                signal: ac.signal,
                                toolUseID: req.options?.toolUseID || '',
                                suggestions: req.options?.suggestions as any,
                                ...(req.options?.agentID ? { agentID: req.options.agentID } : {}),
                            } as any)) ?? { behavior: 'deny', message: 'No answer' };
                            const next = frames[i + 1];
                            if (next?.type !== 'expect_outbound' || next.frame.type !== 'permission.response')
                                throw new ReplayMismatch(
                                    `${where}: a permission request needs a permission.response next`
                                );
                            if (next.frame.result.behavior !== r.behavior)
                                throw new ReplayMismatch(
                                    `${where}: expected ${next.frame.result.behavior} for ${req.toolName}, Forge answered ${r.behavior}`
                                );
                            const wantMessage = next.frame.result.message;
                            if (wantMessage !== undefined && (r as any).message !== wantMessage)
                                throw new ReplayMismatch(
                                    `${where}: ${req.toolName} was answered ${JSON.stringify((r as any).message)}, expected ${JSON.stringify(wantMessage)}`
                                );
                            const want = next.frame.result.updatedInput;
                            if (want && r.behavior === 'allow') {
                                const root = String(options.cwd || '.');
                                const expected = JSON.stringify(want).split('"$ROOT"').join(JSON.stringify(root));
                                const sorted = (o: any) =>
                                    JSON.stringify(Object.fromEntries(Object.entries(o || {}).sort()));
                                if (sorted(JSON.parse(expected)) !== sorted((r as any).updatedInput))
                                    throw new ReplayMismatch(
                                        `${where}: ${req.toolName} would run with ${JSON.stringify((r as any).updatedInput)}, expected ${expected}`
                                    );
                            }
                            i++;
                            continue;
                        }
                        yield m as SDKMessage;
                    }
                },
            };
        },
    };
}
