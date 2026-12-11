/**
 * Chat state the browser keeps (no browser needed): files added while a queued message is edited stay with it, and
 * every page the agent opens is counted once for the floating preview.
 *
 *   bun run test/chat-state.ts
 */
import { agentOpens, noteAgentOpen } from '#src/client/lib/agent-opens.ts';
import { enqueue, readQueue, updateQueued } from '#src/client/lib/follow-ups.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra)})` : ''}`);
};

/** An image attachment part. */
const image = (id: string) => ({
    type: 'file' as const,
    mediaType: 'image/png',
    filename: `${id}.png`,
    url: `forge-attachment:${id}`,
});
const m = enqueue('c1', 'first', [image('a')]);
enqueue('c1', 'second');
updateQueued('c1', m.id, 'first, with the note', [image('shot')]);
const [first, second] = readQueue('c1').items;
ok(
    'an annotation sent while editing keeps its screenshot',
    first?.files.map((f) => f.filename).join() === 'a.png,shot.png',
    first
);
ok('the text is replaced, the place kept', first?.text === 'first, with the note' && second?.text === 'second');
updateQueued('c1', m.id, 'again');
ok('an edit without files keeps them', readQueue('c1').items[0]?.files.length === 2);

const start = Date.parse('2026-01-01T10:00:00Z');
noteAgentOpen('c1', '2026-01-01T09:59:59Z', start);
ok('opens replayed from before the page loaded do not count', agentOpens('c1') === 0);
noteAgentOpen('c1', '2026-01-01T10:00:01Z', start);
noteAgentOpen('c1', '2026-01-01T10:05:00Z', start);
ok('each later open counts, whatever its call id', agentOpens('c1') === 2);
ok('per chat', agentOpens('c2') === 0);

console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
