/**
 * Where the floating agent preview sits over the chat (agent-tab.tsx AgentMiniPlayer), the reference app's rules
 * (chatCanvasLayout.ts, previewMiniPlayerLayout.ts) cut down to Forge's chat: the player keeps a 12 px gap to the
 * edges and never covers the chat column. When there is room beside the column it sits at the bottom right; when the
 * column would have to shrink below its minimum, the column moves aside (the timeline reserves the player's width
 * on its right) as the reference app's chat lane does; when even that leaves too little room it sits at the top
 * right, smaller, away from the newest messages, the plan card's actions and the composer at the bottom (B9 hr2: the
 * player covered "Approve again").
 */

/** The gap to the chat area's edges and to the chat column. */
export const MINI_PLAYER_GAP = 12;
/** The player's width when there is room. */
export const MINI_PLAYER_WIDTH = 320;
/** The smallest player. */
export const MINI_PLAYER_MIN_WIDTH = 240;
/** The narrowest the chat column gets to make room for the player beside it. */
export const MINI_PLAYER_MIN_CHAT = 560;

/** The player's placement. */
export interface MiniPlayerPlacement {
    /** `beside`: bottom right, clear of the chat column; `top`: top right, over older messages. */
    mode: 'beside' | 'top';
    /** The player's width (px). */
    width: number;
    /** How much the timeline reserves on its right so the column clears the player (px; 0: none needed). */
    reserve: number;
}

/**
 * Places the player.
 * @param container the chat area's width (the timeline and the player share it)
 * @param chatMax the chat column's widest (its max-width in px)
 * @param padding the timeline's padding on each side (px)
 * @returns the placement
 */
export function miniPlayerPlacement(container: number, chatMax: number, padding: number): MiniPlayerPlacement {
    const gap = MINI_PLAYER_GAP;
    const player = MINI_PLAYER_WIDTH;
    const column = Math.max(0, Math.min(chatMax, container - padding * 2));
    // The centered column's right edge, and the room right of it.
    const right = (container + column) / 2;
    if (container - right >= player + gap * 2) return { mode: 'beside', width: player, reserve: 0 };
    // The column moves left (its right padding grows) to clear the player, while it stays wide enough.
    const reserve = player + gap * 2 - padding;
    if (container - padding * 2 - reserve >= MINI_PLAYER_MIN_CHAT) return { mode: 'beside', width: player, reserve };
    return { mode: 'top', width: Math.max(160, Math.min(MINI_PLAYER_MIN_WIDTH, container - gap * 2)), reserve: 0 };
}
