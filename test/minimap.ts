/**
 * The timeline minimap's model (no browser): the items one per user turn with the turn's final reply, the plain-text
 * previews (ported from the reference app's item tests), and the rail's layout math.
 *
 *   bun run test/minimap.ts
 */
import {
    deriveMinimapItems,
    minimapCurrentIndex,
    minimapHitStrip,
    minimapIndexFromPointer,
    minimapMarkCount,
    minimapMarkIndex,
    minimapPreview,
    minimapTopPercent,
    minimapTurnVisible,
    markdownPlainText,
} from '../src/client/components/chat/minimap-items.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};
/** A message with text parts. */
const msg = (id: string, role: string, ...texts: string[]) => ({
    id,
    role,
    parts: texts.map((text) => ({ type: 'text', text })),
});

// Items: one per user message; the reply is the turn's last assistant text.
{
    const items = deriveMinimapItems([
        msg('u1', 'user', 'First question'),
        msg('a1', 'assistant', 'Thinking out loud'),
        { id: 'a1b', role: 'assistant', parts: [{ type: 'tool-read_file' }] },
        msg('a1c', 'assistant', 'Final answer'),
        msg('u2', 'user', 'Second'),
    ]);
    ok(
        'one item per user message, with the turn’s final reply',
        JSON.stringify(items) ===
            JSON.stringify([
                { id: 'u1', rowIndex: 0, userText: 'First question', assistantText: 'Final answer' },
                { id: 'u2', rowIndex: 4, userText: 'Second', assistantText: null },
            ]),
        JSON.stringify(items)
    );
    // An attachment-only message: empty label, and the preview falls back to "User message" (null).
    const only = deriveMinimapItems([{ id: 'img', role: 'user', parts: [{ type: 'file' }] }]);
    ok('attachment-only message has an empty label', only[0]?.userText === '');
    ok('and no preview text', minimapPreview(only[0]!)?.userText === null);
}

// Previews (the reference app's cases).
{
    const p = minimapPreview({
        id: 't',
        rowIndex: 0,
        userText: null,
        assistantText: 'Done:\n\n- **Cache**: warm on start.\n- Run `vp test`, then [ship](https://example.com/ship).',
    });
    ok(
        'a tight list item’s inline text runs together',
        p?.assistantText === 'Done: Cache: warm on start. Run vp test, then ship.',
        p?.assistantText || ''
    );
    const nested = minimapPreview({
        id: 't',
        rowIndex: 0,
        userText: null,
        assistantText: '- **One**\n  - two\n\n  three\n- ```\n  four\n  ```',
    });
    ok(
        'nested lists and code read as words',
        nested?.assistantText === 'One two three four',
        nested?.assistantText || ''
    );
    const foot = minimapPreview({
        id: 't',
        rowIndex: 0,
        userText: null,
        assistantText: 'Checked the cache first[^1] and it was stale.\n\n[^1]: Redis TTL is 60s.',
    });
    ok(
        'footnote markers and definitions are left out',
        foot?.assistantText === 'Checked the cache first and it was stale.',
        foot?.assistantText || ''
    );
    const linkStart = '[Build log](https://example.com/builds/1042/log?sig=';
    const linkEnd = ') ';
    const pad = 'a'.repeat(1499 - linkStart.length - linkEnd.length);
    const sur = minimapPreview({
        id: 't',
        rowIndex: 0,
        userText: `${linkStart}${pad}${linkEnd}🎉 the release build passed`,
        assistantText: null,
    });
    ok('the 1,500-character cut never splits a surrogate pair', sur?.userText === 'Build log', sur?.userText || '');
    ok('images read as their alt text', markdownPlainText('See ![the chart](x.png) here') === 'See the chart here');
    ok('line breaks become spaces', markdownPlainText('one  \ntwo') === 'one two');
}

// Layout.
{
    ok('top percent spreads items over the rail', minimapTopPercent(0, 5) === 0 && minimapTopPercent(4, 5) === 100);
    ok('one item sits at the top', minimapTopPercent(0, 1) === 0);
    ok('marks: all fit a tall rail', minimapMarkCount(10, 200) === 10);
    ok('marks: a short rail shares strips (5px apart)', minimapMarkCount(100, 50) === 11);
    ok('marks: never fewer than two', minimapMarkCount(10, 1) === 2);
    ok(
        'mark index maps to the nearest strip',
        minimapMarkIndex(99, 100, 11) === 10 && minimapMarkIndex(0, 100, 11) === 0
    );
    ok(
        'pointer picks the nearest item',
        minimapIndexFromPointer({ count: 5, railTop: 100, railHeight: 40, y: 111 }) === 1 &&
            minimapIndexFromPointer({ count: 5, railTop: 100, railHeight: 40, y: 500 }) === 4
    );
    ok('a turn spans to the next one', minimapTurnVisible(2, 8, 5, 6) && !minimapTurnVisible(2, 4, 5, 6));
    ok(
        'current: first visible user message, else the turn being read',
        minimapCurrentIndex({ visibleStart: 3, visibleEnd: 6, rowIndices: [0, 4, 9] }) === 1 &&
            minimapCurrentIndex({ visibleStart: 5, visibleEnd: 7, rowIndices: [0, 4, 9] }) === 1 &&
            minimapCurrentIndex({ visibleStart: null, visibleEnd: null, rowIndices: [0] }) === null
    );
    const wide = minimapHitStrip(120);
    const narrow = minimapHitStrip(20);
    ok('hit strip: 32px in, up to 40 wide', wide.left === 32 && wide.width === 40);
    ok('hit strip: a narrow gutter keeps an 8px edge target', narrow.left === 0 && narrow.width === 8);
}

console.log(failed ? `${failed} failed` : 'all ok');
process.exit(failed ? 1 : 0);
