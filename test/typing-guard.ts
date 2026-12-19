/**
 * Decline and redirect (as T3 Code does it): the composer's typing guard holds an approval that arrives
 * while the person types, and a message sent while a Claude approval waits goes to Claude as the decline's feedback
 * ("The user declined this tool call and said: …"), not as a bare refusal plus a separate steer.
 *
 *   bun run test/typing-guard.ts
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initialTypingGuard, stepTypingGuard, TYPING_IDLE_MS } from '#src/client/lib/typing-guard.ts';
import { declineMessage } from '#src/shared/decline.ts';
import { makeGate } from '#src/server/claude/gate.ts';

let failed = 0;
/**
 * Prints one check.
 * @param name what it checks
 * @param cond whether it held
 * @param extra shown on failure
 */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(
        `${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra).slice(0, 400)})` : ''}`
    );
};

// The guard: arrivals while typing are held; a pause, a blur or a send shows them.
let g = initialTypingGuard();
g = stepTypingGuard(g, { type: 'approvals', ids: ['a1'], now: 1000 });
ok('guard: an approval while not typing shows at once', !g.held.has('a1') && g.seen.has('a1'));
g = stepTypingGuard(g, { type: 'focus' });
g = stepTypingGuard(g, { type: 'typed', now: 2000 });
g = stepTypingGuard(g, { type: 'approvals', ids: ['a1', 'a2'], now: 2500 });
ok('guard: an approval arriving mid-typing is held', g.held.has('a2') && !g.held.has('a1'), [...g.held]);
const same = stepTypingGuard(g, { type: 'approvals', ids: ['a1', 'a2'], now: 2600 });
ok('guard: the same list again changes nothing (same object)', same === g);
g = stepTypingGuard(g, { type: 'idle' });
ok('guard: a pause shows held approvals', g.held.size === 0 && g.focused);
g = stepTypingGuard(g, { type: 'typed', now: 5000 });
g = stepTypingGuard(g, { type: 'approvals', ids: ['a3'], now: 5000 + TYPING_IDLE_MS + 1 });
ok('guard: an approval after typing paused shows', !g.held.has('a3'));
g = stepTypingGuard(g, { type: 'typed', now: 9000 });
g = stepTypingGuard(g, { type: 'approvals', ids: ['a3', 'a4'], now: 9100 });
ok('guard: held again while typing', g.held.has('a4'));
g = stepTypingGuard(g, { type: 'approvals', ids: ['a3'], now: 9200 });
ok('guard: an answered approval leaves the held set', !g.held.has('a4'));
g = stepTypingGuard(g, { type: 'approvals', ids: ['a3', 'a5'], now: 9300 });
g = stepTypingGuard(g, { type: 'sent' });
ok('guard: a send releases what was held', g.held.size === 0);
g = stepTypingGuard(g, { type: 'blur' });
g = stepTypingGuard(g, { type: 'typed', now: 20_000 });
g = stepTypingGuard(g, { type: 'approvals', ids: ['a6'], now: 20_100 });
ok('guard: an unfocused composer holds nothing', !g.held.has('a6'));

// The deny text.
ok(
    'decline: feedback rides with the refusal',
    declineMessage('  try Replace first ', 'no') === 'The user declined this tool call and said:\ntry Replace first'
);
ok(
    'decline: no feedback keeps the plain refusal',
    declineMessage('  ', 'The user declined this command') === 'The user declined this command'
);

// The gate: a shell command and an rpf write declined with feedback carry the words to Claude.
const tmp = mkdtempSync(join(process.env.TEMP || tmpdir(), 'typing-guard-'));
const PROJ = join(tmp, 'demo');
mkdirSync(PROJ, { recursive: true });
let answer: { approved: boolean; feedback?: string } = { approved: false, feedback: 'replace takes a still image' };
const gate = makeGate({
    root: PROJ,
    hosts: [],
    safety: { remoteWrites: false, browserWrites: false },
    allowPrefixes: [],
    mcpReadOnly: () => false,
    mcpPinned: () => true,
    ask: async () => answer,
    remember: () => {},
});
const shell: any = await gate('PowerShell', { command: 'Get-CimInstance Win32_Process' });
ok(
    'gate: a declined command carries the feedback',
    shell.behavior === 'deny' &&
        shell.message === 'The user declined this tool call and said:\nreplace takes a still image',
    shell
);
answer = { approved: false };
const plain: any = await gate('PowerShell', { command: 'Get-CimInstance Win32_Process' });
ok('gate: a plain Decline keeps the old text', plain.message === 'The user declined this command', plain);
answer = { approved: false, feedback: 'use the other page' };
const write: any = await gate('mcp__rpf__workspace_pull', {});
ok(
    'gate: a declined workspace change carries the feedback',
    write.behavior === 'deny' && write.message.endsWith('said:\nuse the other page'),
    write
);

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
