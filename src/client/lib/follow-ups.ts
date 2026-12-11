import { useSyncExternalStore } from 'react';
import type { AttachmentFilePart } from './attachments';
import { isMac } from './utils';

/**
 * Follow-ups while a turn runs (the reference app's queue and steer, composerDispatch.ts and QueuedRunsControl.tsx):
 * - Enter while a turn runs does the default follow-up action (Settings › General › Follow-up behavior, default
 *   steer); Ctrl/Cmd+Enter (or a Ctrl/Cmd-click on the button) does the other one for that message.
 * - Steer redirects the running turn now. As in the reference app, Claude subscription turns are steered natively
 *   (`chats.steer` puts the message into the live query; it shows in the turn where it was sent) and BYOK runs by
 *   interrupting and restarting the turn. A turn that can't be steered (a Stop already sent, a compaction) queues
 *   instead. A Claude steer the turn refuses (it was ending) goes first in the queue; one Claude never read (a Stop,
 *   or the turn ended without starting it) goes back to the front of the queue when the turn ends (reclaimSteers).
 * - Queued messages wait above the composer, per chat, and survive a reload. When a turn ends, the first one is sent
 *   (one at a time). A Stop or a failed turn holds the queue until "Resume" or a "Send now".
 */

export type FollowUpBehavior = 'steer' | 'queue';

/** The modifier's name in the follow-up hints ("Cmd" on a Mac, else "Ctrl"). */
export function modKey(): string {
    return isMac ? 'Cmd' : 'Ctrl';
}
export type DispatchMode = 'send' | 'steer' | 'queue';

/**
 * What a send does (the reference app's resolveComposerDispatchMode).
 * @param o.running a turn is running
 * @param o.canSteer the running turn can be steered
 * @param o.behavior the default follow-up action
 * @param o.alternate Ctrl/Cmd was held (the other action, for this message)
 */
export function dispatchMode(o: {
    running: boolean;
    canSteer: boolean;
    behavior: FollowUpBehavior;
    alternate?: boolean;
}): DispatchMode {
    if (!o.running) return 'send';
    if (!o.canSteer) return 'queue';
    const steer = o.behavior === 'steer';
    return (o.alternate ? !steer : steer) ? 'steer' : 'queue';
}

/** One queued message. */
export interface QueuedMessage {
    id: string;
    text: string;
    files: AttachmentFilePart[];
    /** ISO time it was queued (the bubble's hover). */
    at: string;
}

/** A chat's queue: its messages, in send order, and whether a Stop or failure holds it. */
export interface ChatQueue {
    items: QueuedMessage[];
    held: boolean;
}

const EMPTY: ChatQueue = { items: [], held: false };
const KEY = (chatId: string) => `forge.queue.${chatId}`;
const cache = new Map<string, ChatQueue>();
const listeners = new Set<() => void>();

/**
 * A chat's queue as saved (an unreadable entry is an empty queue).
 * @param chatId the chat
 */
export function readQueue(chatId: string): ChatQueue {
    const hit = cache.get(chatId);
    if (hit) return hit;
    let q = EMPTY;
    try {
        const v = JSON.parse(localStorage.getItem(KEY(chatId)) || 'null');
        if (v && Array.isArray(v.items)) q = { items: v.items, held: !!v.held };
    } catch {
        // A damaged entry: start empty.
    }
    cache.set(chatId, q);
    return q;
}

/**
 * Changes a chat's queue and saves it (an empty, unheld queue removes the entry).
 * @param chatId the chat
 * @param fn the new queue from the current one
 */
export function updateQueue(chatId: string, fn: (q: ChatQueue) => ChatQueue): ChatQueue {
    const next = fn(readQueue(chatId));
    cache.set(chatId, next);
    try {
        if (!next.items.length && !next.held) localStorage.removeItem(KEY(chatId));
        else localStorage.setItem(KEY(chatId), JSON.stringify(next));
    } catch {
        // Storage full or blocked: the queue still works for this tab.
    }
    for (const l of listeners) l();
    return next;
}

/**
 * Adds a message at the end of the queue.
 * @returns the queued message
 */
export function enqueue(chatId: string, text: string, files: AttachmentFilePart[] = []): QueuedMessage {
    const m: QueuedMessage = { id: crypto.randomUUID(), text, files, at: new Date().toISOString() };
    updateQueue(chatId, (q) => ({ ...q, items: [...q.items, m] }));
    return m;
}

/** Removes one queued message. */
export function removeQueued(chatId: string, id: string): void {
    updateQueue(chatId, (q) => ({ ...q, items: q.items.filter((m) => m.id !== id) }));
}

/**
 * Replaces a queued message's text (Edit, then "Update queued message"). It keeps its attachments, and takes the ones
 * added while editing (an annotation's screenshot, a pasted image).
 * @param chatId the chat
 * @param id the queued message
 * @param text its new text
 * @param files the attachments to add
 */
export function updateQueued(chatId: string, id: string, text: string, files: AttachmentFilePart[] = []): void {
    updateQueue(chatId, (q) => ({
        ...q,
        items: q.items.map((m) => (m.id === id ? { ...m, text, files: [...m.files, ...files] } : m)),
    }));
}

/** Moves a queued message to the front (it goes next). */
export function moveToFront(chatId: string, id: string): void {
    updateQueue(chatId, (q) => {
        const m = q.items.find((x) => x.id === id);
        return m ? { ...q, items: [m, ...q.items.filter((x) => x.id !== id)] } : q;
    });
}

/** Holds or releases the queue (a Stop holds it; Resume or Send now releases it). */
export function holdQueue(chatId: string, held: boolean): void {
    updateQueue(chatId, (q) => (q.held === held ? q : { ...q, held }));
}

/**
 * Takes the first queued message off the queue, unless the queue is held.
 * @returns the message, or null when the queue is empty or held
 */
export function takeNext(chatId: string): QueuedMessage | null {
    const q = readQueue(chatId);
    if (q.held || !q.items.length) return null;
    const [first, ...rest] = q.items;
    updateQueue(chatId, (cur) => ({ ...cur, items: rest }));
    return first!;
}

/**
 * Puts a message at the front of the queue (a steer the running turn couldn't take goes next).
 * @returns the queued message
 */
export function enqueueFirst(chatId: string, text: string, files: AttachmentFilePart[] = []): QueuedMessage {
    const m: QueuedMessage = { id: crypto.randomUUID(), text, files, at: new Date().toISOString() };
    updateQueue(chatId, (q) => ({ ...q, items: [m, ...q.items] }));
    return m;
}

/** A Claude steer the server took, until its turn ends (kept so an unread one can be sent again). */
export interface SentSteer {
    /** The steer's id (its `data-steer` part's id). */
    id: string;
    text: string;
    files: AttachmentFilePart[];
}

const STEERS_KEY = (chatId: string) => `forge.steers.${chatId}`;

/**
 * The chat's steers in flight (an unreadable entry is none).
 * @param chatId the chat
 */
export function sentSteers(chatId: string): SentSteer[] {
    try {
        const v = JSON.parse(localStorage.getItem(STEERS_KEY(chatId)) || '[]');
        return Array.isArray(v) ? v : [];
    } catch {
        return [];
    }
}

/**
 * Saves the chat's steers in flight (none removes the entry).
 * @param chatId the chat
 * @param list the steers
 */
function saveSteers(chatId: string, list: SentSteer[]): void {
    try {
        if (list.length) localStorage.setItem(STEERS_KEY(chatId), JSON.stringify(list));
        else localStorage.removeItem(STEERS_KEY(chatId));
    } catch {
        // Storage full or blocked: an unread steer then isn't sent again after a reload.
    }
}

/**
 * Remembers a steer the running Claude turn took (it survives a reload until the turn ends).
 * @param chatId the chat
 * @param s the steer
 */
export function noteSteer(chatId: string, s: SentSteer): void {
    saveSteers(chatId, [...sentSteers(chatId).filter((x) => x.id !== s.id), s]);
}

/**
 * After a Claude turn ends: its steers Claude never read (their part says dropped, or the turn has no part for them)
 * go back to the front of the queue, in the order they were sent; the others are forgotten.
 * @param chatId the chat
 * @param message the turn's assistant message (its `data-steer` parts)
 * @returns how many went back to the queue
 */
export function reclaimSteers(chatId: string, message: { parts: any[] } | undefined): number {
    const list = sentSteers(chatId);
    if (!list.length) return 0;
    const status = new Map<string, string>(
        (message?.parts || []).filter((p) => p?.type === 'data-steer').map((p) => [String(p.id), p.data?.status])
    );
    const unread = list.filter((s) => {
        const st = status.get(s.id);
        return st === undefined || st === 'dropped';
    });
    saveSteers(chatId, []);
    if (!unread.length) return 0;
    const items: QueuedMessage[] = unread.map((s) => ({
        id: crypto.randomUUID(),
        text: s.text,
        files: s.files,
        at: new Date().toISOString(),
    }));
    updateQueue(chatId, (q) => ({ ...q, items: [...items, ...q.items] }));
    return unread.length;
}

/** The chat's queue, re-rendering on changes. */
export function useQueue(chatId: string): ChatQueue {
    return useSyncExternalStore(
        (l) => {
            listeners.add(l);
            return () => listeners.delete(l);
        },
        () => readQueue(chatId)
    );
}
