/**
 * Steering a running Claude turn (the reference app's native steer, ClaudeAdapterV2 steerTurn): the user's message
 * goes into the live Agent SDK query with priority "next", so Claude reads it at its next step instead of after the
 * turn. The turn keeps one assistant message; the steer is a `data-steer` part inside it, placed where the message
 * was sent, so the parts after it are Claude's answer to it. The timeline and the BYOK history split that message
 * at each steer into an assistant segment, the user's message, and the next segment.
 */

/** The part type a steer is stored as (an AI SDK data part, updated in place by its id). */
export const STEER_PART = 'data-steer';

/**
 * Where a steer stands: offered to the live query (`pending`), read by Claude (`delivered`: its uuid came back on a
 * frame or the result), or never read (`dropped`: the turn was stopped, or ended without starting it). A dropped steer
 * isn't shown in the turn; the composer sends its text as the next message instead.
 */
export type SteerStatus = 'pending' | 'delivered' | 'dropped';

/** A steer's data (the part's `data`). */
export interface SteerData {
    text: string;
    /** ISO time it was sent. */
    createdAt: string;
    status: SteerStatus;
    /** Its attachments, as the user message's file parts. */
    files?: { type: 'file'; mediaType: string; filename?: string; url: string }[];
}

/** The message shape the split reads and writes (the AI SDK's UI message, loosely typed). */
interface MessageLike {
    id: string;
    role: string;
    parts: any[];
    metadata?: any;
}

/**
 * Whether a part is a steer the timeline shows (pending or delivered).
 * @param p a message part
 */
export function isShownSteer(p: any): boolean {
    return !!p && p.type === STEER_PART && !!p.data && p.data.status !== 'dropped';
}

/**
 * Splits assistant messages at their steers: [assistant] becomes [assistant segment, user message, assistant
 * segment, …]. The first segment keeps the message's id; later ones get `<id>~s<n>`. Each user message has the
 * steer's id and `metadata.steer` (it belongs to the turn before it: no rewind, no turn of its own). A segment ends
 * when its steer was sent (its `finishedAt`), the next starts then, and only the last keeps the turn's usage, error
 * and finish time. Dropped steers are removed. Messages without steers are returned as they are.
 * @param messages the chat's messages
 * @returns the messages with every steer split out
 */
export function splitSteers<M extends MessageLike>(messages: M[]): M[] {
    if (!messages.some((m) => m.role === 'assistant' && m.parts.some((p) => p?.type === STEER_PART))) return messages;
    const out: M[] = [];
    for (const m of messages) {
        if (m.role !== 'assistant' || !m.parts.some((p) => p?.type === STEER_PART)) {
            out.push(m);
            continue;
        }
        const meta = m.metadata || {};
        const segments: { parts: any[]; steer?: { id: string; data: SteerData } }[] = [{ parts: [] }];
        for (const p of m.parts) {
            if (p?.type !== STEER_PART) segments[segments.length - 1]!.parts.push(p);
            else if (isShownSteer(p)) segments.push({ parts: [], steer: { id: String(p.id), data: p.data } });
        }
        segments.forEach((s, i) => {
            const last = i === segments.length - 1;
            if (s.steer) {
                const d = s.steer.data;
                out.push({
                    id: s.steer.id,
                    role: 'user',
                    parts: [...(d.files || []), { type: 'text', text: d.text }],
                    metadata: { createdAt: d.createdAt, steer: true },
                } as unknown as M);
            }
            // A segment with nothing in it (a steer sent before Claude wrote anything) adds no row, unless it's the
            // live end of the turn.
            if (!s.parts.length && !last) return;
            const createdAt = s.steer ? s.steer.data.createdAt : meta.createdAt;
            const next = segments[i + 1]?.steer?.data.createdAt;
            const { finishedAt, usage, error, ...rest } = meta;
            out.push({
                ...m,
                id: i === 0 ? m.id : `${m.id}~s${i}`,
                parts: s.parts,
                metadata: last
                    ? { ...meta, createdAt }
                    : { ...rest, createdAt, ...(next || finishedAt ? { finishedAt: next || finishedAt } : {}) },
            });
        });
    }
    return out;
}
