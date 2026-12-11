import { useSyncExternalStore } from 'react';

/**
 * When a chat's agent opens a page in the agent browser, counted per chat from the server's events. The floating
 * preview follows this count and not the chat's `dev_open` calls: some models reuse call ids from turn to turn, and a
 * chat opened while its turn runs doesn't stream those calls at all.
 */

const opens = new Map<string, number>();
const listeners = new Set<() => void>();

/** When this page loaded: a new connection replays the server's recent events, and those opens are over. */
const LOADED_AT = Date.now();

/**
 * Counts one open.
 * @param chatId the chat whose agent opens the page
 * @param at when the server sent the event (ISO)
 * @param since opens before this are ignored (ms; default: the page load)
 */
export function noteAgentOpen(chatId: string, at: string, since = LOADED_AT): void {
    if (!(Date.parse(at) >= since)) return;
    opens.set(chatId, agentOpens(chatId) + 1);
    for (const l of listeners) l();
}

/**
 * How many pages a chat's agent has opened since this page loaded.
 * @param chatId the chat
 */
export function agentOpens(chatId: string): number {
    return opens.get(chatId) || 0;
}

/**
 * agentOpens, re-rendering on each new one.
 * @param chatId the chat
 */
export function useAgentOpens(chatId: string): number {
    return useSyncExternalStore(
        (l) => {
            listeners.add(l);
            return () => listeners.delete(l);
        },
        () => agentOpens(chatId)
    );
}
