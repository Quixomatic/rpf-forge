/**
 * Where the floating agent preview (agent-tab.tsx AgentMiniPlayer) sits over the chat, how far the chat column moves
 * for it, and what a drag or a resize does to it. The rules follow T3 Code's mini player (its preview's
 * previewMiniPlayerLayout.ts and previewMiniPlayerGesture.ts, its chat's chatCanvasLayout.ts), fitted to Forge's chat
 * area, which ends above the composer, so the player can never cover the composer:
 * - It starts at the bottom right, 12 px from the edges, 320 px wide (narrower for a tall page), in the page's shape.
 * - When a chat column at least 640 px wide fits beside it, the column moves left to clear it (the timeline's right
 *   padding grows), and a drag stops where that column would have to get narrower.
 * - When no such column fits, the chat stays where it is and the player floats over it; the timeline's end grows so
 *   the newest rows can scroll up clear of it.
 * - A drag moves it within the area once the pointer has gone 6 px; an edge or a corner resizes it in the page's
 *   shape, from 240 x 150 up to the area's size. The chat remembers both for the session (agent-tab.tsx).
 */

/** The gap to the chat area's edges and to the chat column (px). */
export const MINI_PLAYER_GAP = 12;
/** The widest the player starts (px); a tall page starts narrower so the player is at most this tall too. */
export const MINI_PLAYER_DEFAULT_SIZE = 320;
/** The smallest player (px). */
export const MINI_PLAYER_MIN_SIZE = { width: 240, height: 150 } as const;
/** The narrowest chat column the player sits beside; below it, the player floats over the chat instead (px). */
export const MINI_PLAYER_MIN_CHAT = 640;
/** How far the pointer moves before a press on the handle becomes a drag (px). */
export const MINI_PLAYER_DRAG_THRESHOLD = 6;
/**
 * The player's own parts around the page (px): the borders and padding across, and the header, borders and padding
 * down. The page fills the rest in its own shape.
 */
export const MINI_PLAYER_CHROME = { x: 14, y: 46 } as const;
/** The page shape assumed before the first frame arrives. */
export const MINI_PLAYER_DEFAULT_SOURCE = { width: 1280, height: 800 } as const;

/** A width and a height (px). */
export interface Size {
    width: number;
    height: number;
}

/** A point in the chat area (px from its top left). */
export interface Point {
    x: number;
    y: number;
}

/** The player's box in the chat area. */
export interface MiniPlayerFrame extends Point, Size {}

/** A resize handle: an edge or a corner, by compass direction. */
export type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

/** What a chat remembers about its player: where it was dragged, how wide it was made, and which came last. */
export interface MiniPlayerMemory {
    /** The top left the user chose (null: the default corner). */
    position: Point | null;
    /** The width the user chose (null: the default). */
    width: number | null;
    /** A resize lets the player cover the chat column; a drag keeps a readable column beside it when one fits. */
    lastInteraction: 'drag' | 'resize';
}

/** A player nobody has moved or resized. */
export const MINI_PLAYER_FRESH: MiniPlayerMemory = { position: null, width: null, lastInteraction: 'drag' };

/** Where everything sits for one chat area. */
export interface MiniPlayerLayout {
    /** The player's box. */
    frame: MiniPlayerFrame;
    /** How much more right padding the timeline takes so its column clears the player (px; 0: none). */
    chatInsetEnd: number;
    /** The player covers part of the chat column (no readable column fits beside it). */
    overlapsChat: boolean;
    /** How tall the timeline's end has to be so its last rows scroll clear of a covering player (px; 0: as usual). */
    timelineEndInset: number;
}

/**
 * The player's height for a width, the page keeping its shape.
 * @param width the player's width (px)
 * @param source the page's size
 * @returns the height (px)
 */
export function miniPlayerHeightFor(width: number, source: Size): number {
    return Math.round(((width - MINI_PLAYER_CHROME.x) * source.height) / source.width) + MINI_PLAYER_CHROME.y;
}

/**
 * The player's width for a height, the page keeping its shape.
 * @param height the player's height (px)
 * @param source the page's size
 * @returns the width (px, unrounded)
 */
function widthForHeight(height: number, source: Size): number {
    return ((height - MINI_PLAYER_CHROME.y) * source.width) / source.height + MINI_PLAYER_CHROME.x;
}

/**
 * The narrowest player for a page: 240 wide, or wider when the page is so wide that 240 would be under 150 tall.
 * @param source the page's size
 * @returns the width (px)
 */
export function miniPlayerMinWidth(source: Size): number {
    return Math.max(MINI_PLAYER_MIN_SIZE.width, widthForHeight(MINI_PLAYER_MIN_SIZE.height, source));
}

/**
 * The width a player starts at: 320, or narrower so a tall page's player is no taller than 320.
 * @param source the page's size
 * @returns the width (px)
 */
export function miniPlayerDefaultWidth(source: Size): number {
    return Math.min(MINI_PLAYER_DEFAULT_SIZE, widthForHeight(MINI_PLAYER_DEFAULT_SIZE, source));
}

/**
 * The player's size for a wanted width: no smaller than its minimum and no bigger than the room it has.
 * @param wanted the width asked for (px)
 * @param source the page's size
 * @param room the most width and height it may take (px)
 * @param floor the narrowest it may get (default: the page's minimum)
 * @returns the size, in the page's shape
 */
export function fitMiniPlayer(wanted: number, source: Size, room: Size, floor = miniPlayerMinWidth(source)): Size {
    // The room wins over the minimum: a tiny chat area gets a tiny player rather than one hanging off its edges.
    const width = Math.round(
        Math.min(Math.max(wanted, floor), Math.max(1, room.width), Math.max(1, widthForHeight(room.height, source)))
    );
    return { width, height: miniPlayerHeightFor(width, source) };
}

/**
 * Keeps a player inside the chat area, 12 px from its edges.
 * @param at the top left wanted
 * @param area the chat area's size
 * @param size the player's size
 * @param minX the leftmost the player may go (default: the edge gap)
 * @returns the top left it gets
 */
export function clampMiniPlayer(at: Point, area: Size, size: Size, minX = MINI_PLAYER_GAP): Point {
    const gap = MINI_PLAYER_GAP;
    return {
        x: Math.min(Math.max(at.x, minX, gap), Math.max(gap, area.width - size.width - gap)),
        y: Math.min(Math.max(at.y, gap), Math.max(gap, area.height - size.height - gap)),
    };
}

/**
 * Places the player in a chat area and works out what the chat does around it.
 * @param input.area the chat area's size (the timeline's box; the composer is below it)
 * @param input.padding the timeline's padding on each side (px)
 * @param input.maxChat the chat column's widest (px)
 * @param input.minChat the narrowest column the player sits beside (default 640)
 * @param input.source the page's size
 * @param input.memory what the chat remembers about its player
 * @returns the layout
 */
export function placeMiniPlayer(input: {
    area: Size;
    padding: number;
    maxChat: number;
    minChat?: number;
    source: Size;
    memory: MiniPlayerMemory;
}): MiniPlayerLayout {
    const { area, padding, maxChat, minChat = MINI_PLAYER_MIN_CHAT, source, memory } = input;
    const gap = MINI_PLAYER_GAP;
    const column = Math.max(0, Math.min(maxChat, area.width - padding * 2));
    const columnLeft = (area.width - column) / 2;
    const size = fitMiniPlayer(memory.width ?? miniPlayerDefaultWidth(source), source, {
        width: area.width - gap * 2,
        height: area.height - gap * 2,
    });
    const wanted = memory.position ?? { x: area.width - gap - size.width, y: area.height - gap - size.height };
    // While a readable column fits beside the player, a drag can't push into it; a resize may (the user asked for a
    // bigger player), and so may anything in an area too narrow for a column beside it at all.
    const columnFits = area.width > padding + minChat + size.width + gap * 2;
    const minX = memory.lastInteraction === 'resize' || !columnFits ? gap : padding + minChat + gap;
    const frame = { ...clampMiniPlayer(wanted, area, size, minX), ...size };
    let chatInsetEnd = 0;
    let overlapsChat = false;
    if (frame.x < columnLeft + column + gap) {
        // The column moves left (and narrows, down to its minimum) to end a gap short of the player.
        const width = Math.min(maxChat, frame.x - gap - padding);
        if (width >= minChat) {
            const left = Math.min(columnLeft, frame.x - gap - width);
            chatInsetEnd = Math.max(0, area.width - left * 2 - width);
        } else {
            overlapsChat = true;
            // A player resized over the column takes the right: the column keeps to the left at its minimum.
            if (memory.lastInteraction === 'resize') {
                chatInsetEnd = Math.max(0, area.width - padding * 2 - Math.min(column, minChat));
            }
        }
    }
    // A covering player in the lower half hides the newest rows: the timeline's end grows to scroll them above it.
    const lower = frame.y + frame.height / 2 >= area.height / 2;
    const timelineEndInset = overlapsChat && lower ? Math.ceil(area.height - frame.y) + gap : 0;
    return { frame, chatInsetEnd, overlapsChat, timelineEndInset };
}

/** A press on the player's handle or one of its edges, and what it has done so far. */
export interface MiniPlayerGesture {
    /** Where the pointer went down (client px). */
    origin: Point;
    /** The player's box when it went down. */
    frame: MiniPlayerFrame;
    /** The edge being resized (null: the player is being dragged). */
    edge: ResizeEdge | null;
    /** The page's size when it went down (a resize keeps this shape until it ends). */
    source: Size;
    /** The pointer has passed the drag threshold. */
    moved: boolean;
}

/** What a pointer move does: nothing yet, a new position, or a new box. */
export type MiniPlayerGestureStep =
    | { kind: 'wait' }
    | { kind: 'move'; position: Point }
    | { kind: 'resize'; frame: MiniPlayerFrame };

/**
 * What a pointer move does to a gesture in progress.
 * @param gesture the gesture
 * @param pointer the pointer's position (client px)
 * @param area the chat area's size
 * @returns the step
 */
export function stepMiniPlayerGesture(gesture: MiniPlayerGesture, pointer: Point, area: Size): MiniPlayerGestureStep {
    const delta = { x: pointer.x - gesture.origin.x, y: pointer.y - gesture.origin.y };
    // A press that wobbles a little is still a press (a click on the header shouldn't nudge the player).
    if (!gesture.moved && Math.hypot(delta.x, delta.y) < MINI_PLAYER_DRAG_THRESHOLD) return { kind: 'wait' };
    if (gesture.edge === null) {
        const at = { x: gesture.frame.x + delta.x, y: gesture.frame.y + delta.y };
        return { kind: 'move', position: clampMiniPlayer(at, area, gesture.frame) };
    }
    return {
        kind: 'resize',
        frame: resizeMiniPlayer({ start: gesture.frame, edge: gesture.edge, delta, source: gesture.source, area }),
    };
}

/**
 * The player's box after its edge or corner is pulled: the page keeps its shape, the opposite edges stay put, and
 * the player stays inside the area.
 * @param input.start the box when the resize began
 * @param input.edge the edge or corner pulled
 * @param input.delta how far the pointer has moved since (px)
 * @param input.source the page's size
 * @param input.area the chat area's size
 * @returns the new box
 */
export function resizeMiniPlayer(input: {
    start: MiniPlayerFrame;
    edge: ResizeEdge;
    delta: Point;
    source: Size;
    area: Size;
}): MiniPlayerFrame {
    const { start, edge, delta, source, area } = input;
    const gap = MINI_PLAYER_GAP;
    const east = edge.includes('e');
    const west = edge.includes('w');
    const north = edge.startsWith('n');
    const south = edge.startsWith('s');
    const right = start.x + start.width;
    const bottom = start.y + start.height;
    // The room on the pulled side, the opposite edges staying where they are.
    const room = {
        width: west ? right - gap : east ? area.width - gap - start.x : area.width - gap * 2,
        height: north ? bottom - gap : south ? area.height - gap - start.y : area.height - gap * 2,
    };
    const growX = east ? delta.x : west ? -delta.x : 0;
    const growY = south ? delta.y : north ? -delta.y : 0;
    // Height per width of the page. A corner follows the pointer's projection onto the page's diagonal, so the size
    // changes smoothly when the pointer goes one way across and the other way down.
    const ratio = source.height / source.width;
    const across = east || west;
    const down = north || south;
    const grow = across && down ? (growX + growY * ratio) / (1 + ratio * ratio) : across ? growX : growY / ratio;
    // A player already under the minimum (a small area) may stay that small.
    const size = fitMiniPlayer(start.width + grow, source, room, Math.min(start.width, miniPlayerMinWidth(source)));
    const at = clampMiniPlayer(
        { x: west ? right - size.width : start.x, y: north ? bottom - size.height : start.y },
        area,
        size
    );
    return { ...at, ...size };
}

/**
 * The cursor for a resize handle (and for the whole page while it is pulled).
 * @param edge the edge or corner
 * @returns the CSS cursor
 */
export function resizeCursor(edge: ResizeEdge): string {
    if (edge === 'n' || edge === 's') return 'ns-resize';
    if (edge === 'e' || edge === 'w') return 'ew-resize';
    return edge === 'ne' || edge === 'sw' ? 'nesw-resize' : 'nwse-resize';
}
