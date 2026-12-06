/**
 * The floating agent preview's layout and gestures (client/lib/mini-player-layout.ts), after T3 Code's mini player
 * cases: it starts at the bottom right; the chat column moves aside while a 640 px column fits beside it and a drag
 * can't push into that column; with no such column it floats over the chat inside the chat area (which ends above the
 * composer) and the timeline's end grows; it stays 12 px inside the area; a press becomes a drag only after 6 px;
 * resizes keep the page's shape, the opposite edges and the 240 x 150 minimum; a chosen width comes back.
 *
 *   bun run test/mini-player.ts
 */
import {
    MINI_PLAYER_FRESH,
    MINI_PLAYER_GAP,
    MINI_PLAYER_MIN_CHAT,
    clampMiniPlayer,
    miniPlayerDefaultWidth,
    miniPlayerHeightFor,
    placeMiniPlayer,
    resizeMiniPlayer,
    stepMiniPlayerGesture,
    type MiniPlayerLayout,
    type MiniPlayerMemory,
} from '#src/client/lib/mini-player-layout.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra)})` : ''}`);
};

const PADDING = 48;
const MAX_CHAT = 736;
const SOURCE = { width: 1600, height: 1000 };
const gap = MINI_PLAYER_GAP;

/**
 * Lays out a chat area of the given size.
 * @param width the area's width
 * @param memory what the chat remembers (default: nothing)
 * @param height the area's height
 * @returns the layout
 */
const place = (width: number, memory: Partial<MiniPlayerMemory> = {}, height = 900) =>
    placeMiniPlayer({
        area: { width, height },
        padding: PADDING,
        maxChat: MAX_CHAT,
        source: SOURCE,
        memory: { ...MINI_PLAYER_FRESH, ...memory },
    });

/**
 * Where the timeline's column ends up for a layout: the scroller's right padding grows by the inset, and the column
 * is centered in what is left.
 * @param width the area's width
 * @param layout the layout
 * @returns the column's left and width
 */
const columnOf = (width: number, layout: MiniPlayerLayout) => {
    const box = width - PADDING * 2 - layout.chatInsetEnd;
    const column = Math.min(MAX_CHAT, box);
    return { left: PADDING + (box - column) / 2, width: column };
};

/** The column ends a gap short of the player, or starts a gap past it. */
const clear = (width: number, layout: MiniPlayerLayout) => {
    const col = columnOf(width, layout);
    const f = layout.frame;
    return col.left + col.width + gap <= f.x + 0.5 || f.x + f.width + gap <= col.left + 0.5;
};

/* ---------------- Where it starts ---------------- */
{
    const wide = place(1900);
    ok(
        'wide: it starts at the bottom right, 12 px in, 320 wide',
        wide.frame.width === 320 && wide.frame.x === 1900 - gap - 320 && wide.frame.y === 900 - gap - wide.frame.height,
        wide.frame
    );
    ok('wide: the page keeps its shape', wide.frame.height === miniPlayerHeightFor(320, SOURCE), wide.frame);
    ok(
        'wide: the chat stays centered and uncovered',
        wide.chatInsetEnd === 0 && !wide.overlapsChat && wide.timelineEndInset === 0 && clear(1900, wide),
        wide
    );
    const tall = miniPlayerDefaultWidth({ width: 390, height: 844 });
    ok(
        'a tall page starts narrower, no taller than 320',
        tall < 320 && miniPlayerHeightFor(tall, { width: 390, height: 844 }) <= 320,
        tall
    );
}

/* ---------------- The column moves aside while a readable one fits ---------------- */
{
    const mid = place(1150);
    const col = columnOf(1150, mid);
    ok('mid: the column moves left to clear the player', mid.chatInsetEnd > 0 && clear(1150, mid), { mid, col });
    ok('mid: the moved column keeps at least 640 px', col.width >= MINI_PLAYER_MIN_CHAT, col);
    ok('mid: nothing covers the chat', !mid.overlapsChat && mid.timelineEndInset === 0, mid);
}

/* ---------------- A drag can't push into that column ---------------- */
{
    const centered = columnOf(1344, place(1344, {}));
    for (const x of [1100, 800, 700, 600, 400, 12, -100]) {
        const l = place(1344, { position: { x, y: 500 } });
        const col = columnOf(1344, l);
        ok(
            `drag to x=${x}: stops at the readable column, which only ever moves left`,
            l.frame.x >= PADDING + MINI_PLAYER_MIN_CHAT + gap &&
                col.width >= MINI_PLAYER_MIN_CHAT &&
                col.left <= centered.left + 0.5 &&
                !l.overlapsChat &&
                clear(1344, l),
            { frame: l.frame, col }
        );
    }
    ok(
        'drag far left: it stops exactly at padding + 640 + gap',
        place(1344, { position: { x: 12, y: 500 } }).frame.x === PADDING + MINI_PLAYER_MIN_CHAT + gap
    );
    ok('a drag up keeps its height in the area', place(1344, { position: { x: 1000, y: 40 } }).frame.y === 40);
}

/* ---------------- No readable column beside it: it floats over the chat ---------------- */
{
    const narrow = place(1000);
    ok(
        'narrow: it starts at the bottom right of the chat area (above the composer)',
        narrow.frame.x === 1000 - gap - narrow.frame.width && narrow.frame.y + narrow.frame.height === 900 - gap,
        narrow.frame
    );
    ok('narrow: the chat does not move', narrow.chatInsetEnd === 0 && narrow.overlapsChat, narrow);
    ok(
        'narrow: the timeline end grows so the newest rows scroll clear of it',
        narrow.timelineEndInset >= 900 - narrow.frame.y,
        narrow
    );
    const dragged = place(1000, { position: { x: 12, y: 700 } });
    ok(
        'narrow: a drag goes anywhere in the area and stays above the composer',
        dragged.frame.x === 12 && dragged.frame.y + dragged.frame.height <= 900 - gap && dragged.chatInsetEnd === 0,
        dragged.frame
    );
    const top = place(1000, { position: { x: 12, y: 12 } });
    ok(
        'narrow: a player in the top half leaves the timeline end alone',
        top.overlapsChat && top.timelineEndInset === 0
    );
}

/* ---------------- It stays inside the area ---------------- */
{
    const off = place(1000, { position: { x: 5000, y: 5000 } });
    ok(
        'a position past the edges is pulled 12 px inside',
        off.frame.x === 1000 - gap - off.frame.width && off.frame.y === 900 - gap - off.frame.height,
        off.frame
    );
    const tiny = place(200, {}, 120);
    ok(
        'a tiny area gets a player that fits inside it',
        tiny.frame.x >= gap &&
            tiny.frame.y >= gap &&
            tiny.frame.x + tiny.frame.width <= 200 - gap &&
            tiny.frame.y + tiny.frame.height <= 120 - gap,
        tiny.frame
    );
    const p = clampMiniPlayer({ x: -50, y: -50 }, { width: 800, height: 600 }, { width: 300, height: 200 });
    ok('clamp: never closer than 12 px to the top left', p.x === gap && p.y === gap, p);
}

/* ---------------- A chosen size ---------------- */
{
    ok(
        'a chosen 480 narrows the column in a 1200 px area',
        columnOf(1200, place(1200, { width: 480 })).width < MAX_CHAT
    );
    const back = place(1800, { width: 480 });
    ok(
        'the full column comes back when the area grows, the width kept',
        columnOf(1800, back).width === MAX_CHAT && back.frame.width === 480,
        back
    );
    const covering = place(1344, { width: 320, position: { x: 200, y: 500 }, lastInteraction: 'resize' });
    ok(
        'a resize may cover the column, which keeps to the left at 640',
        covering.frame.x === 200 &&
            covering.overlapsChat &&
            columnOf(1344, covering).left === PADDING &&
            columnOf(1344, covering).width === MINI_PLAYER_MIN_CHAT,
        covering
    );
}

/* ---------------- The 6 px threshold ---------------- */
{
    const frame = place(1900).frame;
    const area = { width: 1900, height: 900 };
    const gesture = { origin: { x: 100, y: 100 }, frame, edge: null, source: SOURCE, moved: false };
    ok('a 5 px wobble is still a press', stepMiniPlayerGesture(gesture, { x: 103, y: 104 }, area).kind === 'wait');
    const step = stepMiniPlayerGesture(gesture, { x: 106, y: 100 }, area);
    ok(
        'at 6 px it moves, by the full distance',
        step.kind === 'move' && step.position.x === Math.min(frame.x + 6, 1900 - gap - frame.width),
        step
    );
    const after = stepMiniPlayerGesture({ ...gesture, moved: true }, { x: 99, y: 100 }, area);
    ok('once moving, a 1 px move counts', after.kind === 'move' && after.position.x === frame.x - 1, after);
    const out = stepMiniPlayerGesture(gesture, { x: -5000, y: -5000 }, area);
    ok('a drag stays inside the area', out.kind === 'move' && out.position.x === gap && out.position.y === gap, out);
}

/* ---------------- Resizes ---------------- */
{
    const area = { width: 1000, height: 900 };
    for (const height of [300, 600, 900]) {
        for (const x of [12, 200, 500]) {
            const start = place(1000, { position: { x, y: 100 } }, height).frame;
            const r = resizeMiniPlayer({ start, edge: 'e', delta: { x: -30, y: 0 }, source: SOURCE, area });
            ok(
                `pulling the right edge in never enlarges it (h=${height}, x=${x})`,
                r.width <= start.width && r.x === start.x,
                { start, r }
            );
        }
    }
    const start = place(1900).frame;
    const big = { width: 1900, height: 900 };
    const nw = resizeMiniPlayer({ start, edge: 'nw', delta: { x: -100, y: -60 }, source: SOURCE, area: big });
    ok(
        'a corner pull keeps the shape and the opposite corner',
        nw.height === miniPlayerHeightFor(nw.width, SOURCE) &&
            nw.x + nw.width === start.x + start.width &&
            nw.y + nw.height === start.y + start.height &&
            nw.width > start.width,
        { start, nw }
    );
    const small = resizeMiniPlayer({ start, edge: 'w', delta: { x: 500, y: 0 }, source: SOURCE, area: big });
    ok('it never goes under 240 wide', small.width === 240 && small.x + small.width === start.x + start.width, small);
    const huge = resizeMiniPlayer({ start, edge: 'n', delta: { x: 0, y: -5000 }, source: SOURCE, area: big });
    ok(
        'it never grows past the area (12 px in), the bottom edge kept',
        huge.y >= gap && huge.y + huge.height === start.y + start.height && huge.x + huge.width <= 1900 - gap,
        huge
    );
    const step = stepMiniPlayerGesture(
        { origin: { x: 0, y: 0 }, frame: start, edge: 's', source: SOURCE, moved: false },
        { x: 0, y: 3 },
        big
    );
    ok('a resize waits for the threshold too', step.kind === 'wait');
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
