/**
 * The agent cursor's pacing on the Agent tab and the floating preview (agent-tab.tsx), kept apart from React so tests
 * can import it.
 */

/** The reference app's pacing (ServerBrowser.ts): the cursor glides this long before a click lands… */
export const AGENT_CURSOR_MOVE_MS = 160;
/** …and the click shows this long before the next event. */
export const AGENT_CURSOR_CLICK_LEAD_MS = 40;

/**
 * When to show each pointer event, the reference app's schedule: it reports a move, waits 160 ms so the cursor glides
 * there, then reports the click and waits 40 ms before the real click. rpf's dev tools move and press back to back, so
 * both events arrive at once; spacing them the same way here shows the glide and then the ripple, as there.
 * @param phase the event's phase
 * @param now the time it arrived (ms)
 * @param nextAt the earliest time the next event may show (ms; 0 at first)
 * @returns when to show this event and the next event's earliest time
 */
export function pointerSchedule(
    phase: 'move' | 'click',
    now: number,
    nextAt: number
): { showAt: number; nextAt: number } {
    const showAt = Math.max(now, nextAt);
    return { showAt, nextAt: showAt + (phase === 'move' ? AGENT_CURSOR_MOVE_MS : AGENT_CURSOR_CLICK_LEAD_MS) };
}
