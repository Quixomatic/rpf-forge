/**
 * The sidebar's row status (no browser): `chatStatus` against the reference sidebar's rules (resolveSidebarThreadStatus
 * and shouldRecedeSidebarThread): a pending request wins, then a live run, then an unseen failure, then a finished
 * turn not visited since; active rows and rows asking for input never recede, working and read rows do.
 *
 *   bun run test/sidebar.ts
 */
import { chatStatus, type CardChat } from '../src/client/components/sidebar-card.tsx';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};

const T0 = '2026-11-28T10:00:00.000Z';
const T1 = '2026-11-28T10:05:00.000Z';
const T2 = '2026-11-28T10:10:00.000Z';
/** A chat summary with defaults (read, idle). */
const chat = (over: Partial<CardChat> = {}): CardChat => ({
    id: 'c',
    title: 'Chat',
    projectId: 'p',
    updatedAt: T0,
    visitedAt: T1,
    ...over,
});
const is = (c: CardChat, active: boolean, status: string | null, recede: boolean) => {
    const r = chatStatus(c, active);
    return r.status === status && r.recede === recede;
};
const show = (c: CardChat, active = false) => JSON.stringify(chatStatus(c, active));

{
    const read = chat();
    ok('a read, idle chat has no status and recedes', is(read, false, null, true), show(read));
    ok('the open chat never recedes', is(read, true, null, false), show(read, true));

    const neverOpened = chat({ visitedAt: null, finishedAt: T1 });
    ok(
        'a never-opened chat is not "Done" (no visit to compare)',
        chatStatus(neverOpened, false).status === null,
        show(neverOpened)
    );

    const done = chat({ finishedAt: T2, visitedAt: T1 });
    ok('a turn finished after the last visit is Done and does not recede', is(done, false, 'done', false), show(done));
    ok('visiting it clears Done', is(chat({ finishedAt: T1, visitedAt: T2 }), false, null, true));

    const working = chat({ running: true, finishedAt: T2 });
    ok(
        'a running chat is Working and recedes (dimmed until hover)',
        is(working, false, 'working', true),
        show(working)
    );

    const approval = chat({ running: true, waiting: 'approval' });
    ok('a pending approval wins over the live run', chatStatus(approval, false).status === 'approval', show(approval));
    ok(
        'a read chat waiting for approval recedes like a read row',
        chatStatus(approval, false).recede === true,
        show(approval)
    );
    ok(
        'an approval on an unread chat does not recede',
        chatStatus(chat({ waiting: 'approval', finishedAt: T2 }), false).recede === false
    );

    const input = chat({ running: true, waiting: 'input' });
    ok('a question for the user is Input and never recedes', is(input, false, 'input', false), show(input));

    const failedUnseen = chat({ waiting: 'failed', updatedAt: T2, visitedAt: T1 });
    ok(
        'a failure after the last visit is Failed',
        chatStatus(failedUnseen, false).status === 'failed',
        show(failedUnseen)
    );
    const failedSeen = chat({ waiting: 'failed', updatedAt: T1, visitedAt: T2 });
    ok('a failure already seen shows nothing', chatStatus(failedSeen, false).status === null, show(failedSeen));
    ok(
        'a live run wins over an older failure',
        chatStatus(chat({ running: true, waiting: 'failed', updatedAt: T2 }), false).status === 'working'
    );
}

console.log(failed ? `${failed} failed` : 'all ok');
process.exit(failed ? 1 : 0);
