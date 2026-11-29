/**
 * In-step saves of a Claude turn (B9 Run A: a stuck tool call was invisible on disk): a tool input that becomes
 * available is saved (throttled to one save per 2 s) with the step's text, its parts carry startedAt, the step
 * end's own save becomes the base, and nothing is saved after the turn ends.
 *
 *   bun run test/live-save.ts
 */
import { LIVE_SAVE_MS, LiveSave, applyChunks, stampStarted } from '../src/server/claude/live-save.ts';

let failed = 0;
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${!cond ? `  (${JSON.stringify(extra)})` : ''}`);
};

const user: any = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] };
let clock = 1_000_000;
const saves: any[][] = [];
const live = new LiveSave(
    [user],
    'a1',
    (m) => saves.push(JSON.parse(JSON.stringify(m))),
    () => clock
);
const written: any[] = [];
const writer = live.wrap({ write: (c: any) => written.push(c), merge: () => {} });

writer.write({ type: 'start', messageId: 'a1' });
writer.write({ type: 'start-step' });
writer.write({ type: 'text-start', id: 't1' });
writer.write({ type: 'text-delta', id: 't1', delta: 'Opening ' });
writer.write({ type: 'text-delta', id: 't1', delta: 'the page.' });
writer.write({ type: 'text-end', id: 't1' });
ok('chunks still reach the stream', written.length === 6, written.length);
ok('no save before a tool input', saves.length === 0);

writer.write({ type: 'tool-input-available', toolCallId: 'c1', toolName: 'dev_open', input: { route: 'home' } });
ok('a tool input saves at once', saves.length === 1, saves.length);
const s1 = saves[0];
const a1 = s1[s1.length - 1];
ok('the save has the user message and the assistant message', s1.length === 2 && a1.id === 'a1', s1);
ok(
    'with the step text',
    a1.parts.some((p: any) => p.type === 'text' && p.text === 'Opening the page.'),
    a1.parts
);
const t1 = a1.parts.find((p: any) => p.toolCallId === 'c1');
ok('and the running tool part', t1 && t1.type === 'tool-dev_open' && t1.state === 'input-available', t1);
ok('stamped with startedAt', t1 && t1.startedAt === new Date(1_000_000).toISOString(), t1);

// A second tool within 2 s: throttled to the end of the window.
clock += 500;
writer.write({ type: 'tool-input-available', toolCallId: 'c2', toolName: 'dev_eval', input: {} });
ok('a second tool within the window waits', saves.length === 1, saves.length);
await new Promise((r) => setTimeout(r, LIVE_SAVE_MS - 500 + 100));
clock += LIVE_SAVE_MS;
ok('then saves', saves.length === 2, saves.length);
ok('with both tools', saves[1][1].parts.filter((p: any) => p.toolCallId).length === 2, saves[1][1].parts);

// The step ends: tool results, finish-step, then the SDK's own save (a little later).
writer.write({ type: 'tool-output-available', toolCallId: 'c1', output: { ok: 1 } });
writer.write({ type: 'tool-output-error', toolCallId: 'c2', errorText: 'boom' });
writer.write({ type: 'finish-step' });
// The next step starts before onStepEnd arrives: its chunks must survive the step end.
writer.write({ type: 'start-step' });
const sdk = [user, { id: 'a1', role: 'assistant', parts: [...saves[1][1].parts.map((p: any) => ({ ...p }))] }];
sdk[1].parts.find((p: any) => p.toolCallId === 'c1').state = 'output-available';
live.stepEnd(sdk as any);
clock += LIVE_SAVE_MS;
writer.write({ type: 'tool-input-available', toolCallId: 'c3', toolName: 'dev_screenshot', input: {} });
const s3 = saves[saves.length - 1][1];
ok(
    'a later step builds on the step end save',
    s3.parts.some((p: any) => p.toolCallId === 'c1' && p.state === 'output-available'),
    s3.parts
);
ok(
    'and keeps the new step',
    s3.parts.some((p: any) => p.toolCallId === 'c3') &&
        s3.parts.filter((p: any) => p.type === 'step-start').length === 2,
    s3.parts
);

live.end();
const n = saves.length;
clock += LIVE_SAVE_MS;
writer.write({ type: 'tool-input-available', toolCallId: 'c4', toolName: 'x', input: {} });
ok('nothing is saved after the turn ends', saves.length === n, saves.length);

// The helpers on their own.
const parts = applyChunks(
    [],
    [
        { type: 'tool-input-available', toolCallId: 'x', toolName: 'a', input: {} },
        { type: 'tool-approval-request', toolCallId: 'x', approvalId: 'ap' },
        { type: 'tool-approval-response', approvalId: 'ap', approved: true },
        { type: 'tool-output-denied', toolCallId: 'x' },
    ]
);
ok('approval and denial states', parts[0].state === 'output-denied' && parts[0].approval.approved === true, parts);
const msgs: any[] = [
    {
        id: 'a',
        role: 'assistant',
        parts: [
            { type: 'tool-a', toolCallId: 'x', startedAt: 'keep' },
            { type: 'tool-b', toolCallId: 'y' },
        ],
    },
];
stampStarted(
    msgs,
    new Map([
        ['x', 'new'],
        ['y', 'then'],
    ])
);
ok(
    'stampStarted keeps an existing time and fills a missing one',
    msgs[0].parts[0].startedAt === 'keep' && msgs[0].parts[1].startedAt === 'then',
    msgs[0].parts
);

// A steer (shared/steers.ts) is a data part: added where it was written, its later status replaces the data in place.
{
    const parts = applyChunks(
        [{ type: 'text', text: 'Before', state: 'done' }],
        [
            { type: 'data-steer', id: 's1', data: { text: 'Use blue', status: 'pending' } },
            { type: 'text-start', id: 't9' },
            { type: 'text-delta', id: 't9', delta: 'After' },
            { type: 'text-end', id: 't9' },
            { type: 'data-steer', id: 's1', data: { text: 'Use blue', status: 'delivered' } },
            { type: 'data-ping', id: 'p', data: 1, transient: true },
        ]
    );
    ok(
        'steer: kept in place, updated by id, transient data skipped',
        parts.map((p) => p.type).join() === 'text,data-steer,text' && parts[1].data.status === 'delivered',
        parts
    );
}

console.log(failed ? `\n${failed} failure(s)` : '\nall passed');
process.exit(failed ? 1 : 0);
