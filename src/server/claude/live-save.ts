import type { ForgeUIMessage } from '#src/server/store.ts';

/**
 * Saves of a Claude turn between its steps (B9 Run A: a stuck tool call was invisible). The AI SDK hands the
 * built message to onStepEnd only at `finish-step`, and Claude's step ends after its tool results, so a tool call
 * that never returns was never saved: the chat on disk showed nothing running. LiveSave watches the chunks the
 * turn writes, and when a tool's input becomes available it saves (throttled) the last step's messages with this
 * step's chunks applied. The next step end or the turn end replaces that save with the SDK's own message.
 *
 * Every tool part also gets `startedAt` (ISO), the moment its input became available, in every save.
 */

type Chunk = { type: string; [k: string]: any };

/** How often an in-step save may happen (ms). */
export const LIVE_SAVE_MS = 2000;

/**
 * Applies one step's chunks to an assistant message's parts (a copy): text and reasoning, tool parts and their
 * outcomes, step starts, data parts (steers). The few chunk kinds a Claude turn writes; anything else is left for the SDK's own save.
 * @param parts the parts so far (not changed)
 * @param chunks the chunks written since
 * @returns the new parts
 */
export function applyChunks(parts: any[], chunks: Chunk[]): any[] {
    const out = parts.map((p) => ({ ...p }));
    const open = new Map<string, any>();
    const tool = (id: string) => out.find((p) => p && p.toolCallId === id);
    for (const c of chunks) {
        if (c.type === 'start-step') out.push({ type: 'step-start' });
        else if (c.type === 'text-start' || c.type === 'reasoning-start') {
            const p = { type: c.type === 'text-start' ? 'text' : 'reasoning', text: '', state: 'streaming' };
            open.set(c.id, p);
            out.push(p);
        } else if (c.type === 'text-delta' || c.type === 'reasoning-delta') {
            const p = open.get(c.id);
            if (p) p.text += c.delta || '';
        } else if (c.type === 'text-end' || c.type === 'reasoning-end') {
            const p = open.get(c.id);
            if (p) p.state = 'done';
            open.delete(c.id);
        } else if (c.type === 'tool-input-available') {
            const had = tool(c.toolCallId);
            if (had) Object.assign(had, { input: c.input, state: had.state || 'input-available' });
            else
                out.push({
                    type: `tool-${c.toolName}`,
                    toolCallId: c.toolCallId,
                    state: 'input-available',
                    input: c.input,
                });
        } else if (c.type === 'tool-approval-request') {
            const p = tool(c.toolCallId);
            if (p) Object.assign(p, { state: 'approval-requested', approval: { id: c.approvalId } });
        } else if (c.type === 'tool-approval-response') {
            const p = out.find((x) => x && x.approval && x.approval.id === c.approvalId);
            if (p) Object.assign(p, { state: 'approval-responded', approval: { ...p.approval, approved: c.approved } });
        } else if (c.type === 'tool-output-available') {
            const p = tool(c.toolCallId);
            if (p) Object.assign(p, { state: 'output-available', output: c.output });
        } else if (c.type === 'tool-output-error') {
            const p = tool(c.toolCallId);
            if (p) Object.assign(p, { state: 'output-error', errorText: c.errorText });
        } else if (c.type === 'tool-output-denied') {
            const p = tool(c.toolCallId);
            if (p) p.state = 'output-denied';
        } else if (c.type.startsWith('data-') && !c.transient) {
            // Data parts (a steer): a chunk with a known id replaces that part's data, as the AI SDK does.
            const had = c.id != null ? out.find((p) => p && p.type === c.type && p.id === c.id) : undefined;
            if (had) had.data = c.data;
            else out.push({ type: c.type, ...(c.id != null ? { id: c.id } : {}), data: c.data });
        }
    }
    return out;
}

/**
 * Sets `startedAt` on the tool parts of a message list's last assistant message that don't have one yet.
 * @param messages the messages (changed in place)
 * @param started toolCallId → ISO time its input became available
 * @returns the same messages
 */
export function stampStarted(messages: ForgeUIMessage[], started: Map<string, string>): ForgeUIMessage[] {
    const last = messages[messages.length - 1] as any;
    if (!last || last.role !== 'assistant' || !Array.isArray(last.parts)) return messages;
    for (const p of last.parts)
        if (p && p.toolCallId && !p.startedAt && started.has(p.toolCallId)) p.startedAt = started.get(p.toolCallId);
    return messages;
}

/** The in-step saver of one turn. */
export class LiveSave {
    /** toolCallId → when its input became available (ISO). */
    readonly started = new Map<string, string>();
    /** The messages as of the last step end (the turn's original messages before the first). */
    private base: ForgeUIMessage[];
    /**
     * Chunks of steps that ended but whose onStepEnd hasn't come yet (the SDK calls it from its own processed
     * stream, a little behind the writes), oldest first.
     */
    private endedSteps: Chunk[][] = [];
    /** Chunks of the step under way. */
    private chunks: Chunk[] = [];
    private lastSave = 0;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private ended = false;

    /**
     * @param original the chat's messages when the turn started (the user's prompt last)
     * @param assistantId the id of the assistant message the turn builds (its `start` chunk carries it)
     * @param save writes a message list (the turn's persist)
     * @param now the clock (tests)
     */
    constructor(
        original: ForgeUIMessage[],
        private assistantId: string,
        private save: (messages: ForgeUIMessage[]) => void,
        private now: () => number = Date.now
    ) {
        this.base = original;
    }

    /**
     * Wraps the stream writer: every chunk is passed on and noted; a tool input schedules a save.
     * @param writer the turn's writer
     * @returns a writer with the same shape
     */
    wrap<W extends { write: (c: any) => void }>(writer: W): W {
        const self = this;
        return new Proxy(writer, {
            get(target, prop, recv) {
                if (prop !== 'write') return Reflect.get(target, prop, recv);
                return (c: any) => {
                    target.write(c);
                    self.note(c);
                };
            },
        });
    }

    /**
     * Notes one chunk written by the turn.
     * @param c the chunk
     */
    note(c: Chunk): void {
        if (this.ended || !c || typeof c.type !== 'string') return;
        if (c.type === 'finish-step') {
            // onStepEnd saves the SDK's own message for this step soon after; stepEnd() then takes it as the base.
            this.endedSteps.push(this.chunks);
            this.chunks = [];
            return;
        }
        this.chunks.push(c);
        if (c.type === 'tool-input-available') {
            if (!this.started.has(c.toolCallId)) this.started.set(c.toolCallId, new Date(this.now()).toISOString());
            this.schedule();
        }
        // A steer is the user's message: on disk soon, so a reload mid-turn still shows it.
        if (c.type === 'data-steer') this.schedule();
    }

    /**
     * A step ended and was saved: its messages are the base of the next in-step saves.
     * @param messages the saved messages
     */
    stepEnd(messages: ForgeUIMessage[]): void {
        this.base = messages;
        this.endedSteps.shift();
    }

    /** The turn ended (its final save follows): no more in-step saves. */
    end(): void {
        this.ended = true;
        this.cancel();
    }

    /** The messages as they stand now: the base with this step's chunks applied to the turn's assistant message. */
    snapshot(): ForgeUIMessage[] {
        const msgs = this.base.slice();
        const last = msgs[msgs.length - 1] as any;
        const mine = last && last.role === 'assistant' && last.id === this.assistantId;
        const msg: any = mine ? { ...last } : { id: this.assistantId, role: 'assistant', parts: [] };
        msg.parts = applyChunks(mine ? last.parts || [] : [], this.endedSteps.flat().concat(this.chunks));
        if (mine) msgs[msgs.length - 1] = msg;
        else msgs.push(msg);
        return stampStarted(msgs, this.started);
    }

    /** Saves now, or once the throttle window has passed. */
    private schedule(): void {
        if (this.timer || this.ended) return;
        const wait = this.lastSave + LIVE_SAVE_MS - this.now();
        if (wait <= 0) return this.flush();
        this.timer = setTimeout(() => {
            this.timer = null;
            this.flush();
        }, wait);
    }

    /** Writes the snapshot. */
    flush(): void {
        if (this.ended) return;
        this.lastSave = this.now();
        try {
            this.save(this.snapshot());
        } catch {
            // A failed in-step save is retried by the next one; the step end saves anyway.
        }
    }

    /** Drops a scheduled save. */
    private cancel(): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }
}
