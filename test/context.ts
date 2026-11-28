/**
 * Context management and usage (design §4.1, §4.2, §10): output trimming with read_output, image pruning, re-read
 * dedupe, the compaction cut, cost math and the usage report, and the same-file warning between running chats.
 *
 *   bun run test/context.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tool } from 'ai';
import { z } from 'zod';
import { Ledger, sha } from '../src/server/ledger.ts';
import {
    TRIM_CHARS,
    compactionCut,
    dedupeReads,
    pruneImages,
    readOutputTool,
    trimText,
    trimTools,
    visibleFrom,
} from '../src/server/agent/context.ts';
import { costOf, recordUsage, readAllUsage, totals, usageReport } from '../src/server/usage.ts';
import { overlaps } from '../src/server/diffs.ts';

let failed = 0;
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};
const TMP = mkdtempSync(join(tmpdir(), 'forge-context-'));
const home = join(TMP, 'home');
const pid = 'p1';
const L = new Ledger(home);

try {
    // Trimming: head + digest + tail, the full text stored and readable by id.
    const big = Array.from({ length: 3000 }, (_, i) => `line ${i + 1} ${'x'.repeat(10)}`).join('\n');
    const t = trimText(big, (full) => L.putText(pid, full)!);
    const id = /id: "([0-9a-f]{16})"/.exec(t)?.[1] || '';
    ok(
        'trim: long output cut to head and tail',
        t.length < big.length && t.includes('line 1 ') && t.includes('line 3000')
    );
    ok('trim: short output untouched', trimText('short', () => '') === 'short');
    const ro: any = readOutputTool(L, pid);
    const part = await ro.execute({ id, from: 1500, to: 1502 }, {} as any);
    ok(
        'read_output: lines of the stored output',
        part.content === 'line 1500 xxxxxxxxxx\nline 1501 xxxxxxxxxx\nline 1502 xxxxxxxxxx'
    );
    const wrapped: any = trimTools(
        { big: tool({ description: 'x', inputSchema: z.object({}), execute: async () => ({ text: big }) }) },
        L,
        pid
    );
    const mo = await wrapped.big.toModelOutput({ output: { text: big }, toolCallId: 'c', input: {} });
    ok(
        'trimTools: JSON outputs over the limit become trimmed text',
        mo.type === 'text' && mo.value.length < TRIM_CHARS
    );

    // Image pruning: only the two newest images stay.
    const img = (n: number) => ({
        role: 'tool',
        content: [
            {
                type: 'tool-result',
                toolCallId: `c${n}`,
                toolName: 'dev_screenshot',
                output: {
                    type: 'content',
                    value: [
                        { type: 'text', text: `shot ${n}` },
                        { type: 'file', mediaType: 'image/png', data: 'x' },
                    ],
                },
            },
        ],
    });
    const pruned: any[] = pruneImages([img(1), img(2), img(3)] as any);
    const kinds = pruned.map((m) => m.content[0].output.value[1].type);
    ok('images: the two newest kept, older become text', kinds.join() === 'text,file,file', kinds.join());

    // Re-read dedupe: an unchanged file read in full earlier answers "unchanged".
    const content = 'a\nb';
    const chat: any = {
        messages: [
            { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
            {
                id: 'a1',
                role: 'assistant',
                parts: [
                    {
                        type: 'tool-read_file',
                        state: 'output-available',
                        input: { path: 'f.txt' },
                        output: { path: 'f.txt', totalLines: 2, from: 1, to: 2, content },
                    },
                ],
            },
        ],
    };
    let reads = 0;
    const tools: any = dedupeReads(
        {
            read_file: tool({
                description: 'r',
                inputSchema: z.object({
                    path: z.string(),
                    offset: z.number().optional(),
                    limit: z.number().optional(),
                }),
                execute: async ({ path }) => {
                    reads++;
                    return { path, totalLines: 2, from: 1, to: 2, content };
                },
            }),
        },
        chat,
        () => sha(content),
        sha
    );
    const r1 = await tools.read_file.execute({ path: 'f.txt' }, {});
    const readsAfterFirst = reads;
    const r2 = await tools.read_file.execute({ path: 'f.txt', force: true }, {});
    ok(
        're-read: unchanged file answered without reading',
        r1.unchanged === true && /turn 1/.test(r1.note) && readsAfterFirst === 0,
        JSON.stringify(r1)
    );
    ok('re-read: force reads again', r2.content === content && reads === 1);

    // Compaction cut: the newest four user turns stay.
    const turns = (n: number) =>
        Array.from({ length: n }, (_, i) => [
            { id: `u${i}`, role: 'user', parts: [] },
            { id: `a${i}`, role: 'assistant', parts: [] },
        ]).flat();
    ok('compaction: nothing to cut with four turns', compactionCut({ messages: turns(4) } as any) === null);
    ok('compaction: cut before the fourth-newest turn', compactionCut({ messages: turns(6) } as any) === 'a1');
    ok(
        'compaction: the model sees what follows the cut',
        visibleFrom({ messages: turns(6), compactions: [{ upTo: 'a1' }] } as any) === 4
    );

    // Cost and usage report.
    const tk = { input: 1_000_000, cachedInput: 400_000, output: 100_000, reasoning: 0 };
    ok(
        'cost: uncached + cached + output',
        Math.abs(costOf(tk, { input: 1.4, cached: 0.26, output: 4.4 })! - (0.84 + 0.104 + 0.44)) < 1e-9
    );
    ok('cost: unknown price is null', costOf(tk, null) === null);
    const row = (over: any) => ({
        at: '2026-11-27T10:00:00.000Z',
        projectId: pid,
        chatId: 'c1',
        messageId: 'm',
        kind: 'run' as const,
        connectionId: 'z',
        connectionKind: 'zai',
        model: 'glm-5.3',
        input: 100,
        cachedInput: 0,
        output: 10,
        reasoning: 0,
        cost: 0.01,
        ...over,
    });
    recordUsage(home, row({}));
    recordUsage(home, row({ chatId: 'c2', model: 'x', connectionId: 'o', cost: null, at: '2026-11-26T10:00:00.000Z' }));
    const all = readAllUsage(home);
    const rep = usageReport(all, '', { [pid]: 'Proj' });
    ok('usage: rows read back', all.length === 2);
    ok(
        'usage: totals with unpriced tokens',
        totals(all).cost === 0.01 && totals(all).unpricedTokens === 110 && totals(all).chats === 2
    );
    ok(
        'usage: by day, model, project',
        rep.days.length === 2 && rep.models.length === 2 && rep.projects[0]!.name === 'Proj'
    );
    ok('usage: since filter', usageReport(all, '2026-11-27', {}).totals.calls === 1);

    // Same-file warning: two chats' latest turns edited one file, one of them running.
    const recs = [
        { chatId: 'c1', turnId: 'u1', path: 'main.tsx', kind: 'agent' },
        { chatId: 'c2', turnId: 'v1', path: 'main.tsx', kind: 'agent' },
        { chatId: 'c2', turnId: 'v1', path: 'other.ts', kind: 'agent' },
    ];
    const chats: Record<string, any> = {
        c1: { id: 'c1', title: 'One', messages: [{ id: 'u1', role: 'user' }] },
        c2: { id: 'c2', title: 'Two', messages: [{ id: 'v1', role: 'user' }] },
    };
    const runs = new Map<string, any>([['c2', {}]]);
    const fake: any = {
        store: { chat: (_p: string, id: string) => chats[id], chats: () => Object.values(chats) },
        ledger: { all: () => recs },
        runs,
    };
    const ov = overlaps(fake, pid, 'c1');
    ok(
        'overlap: shared file with a running chat',
        ov.length === 1 && ov[0]!.path === 'main.tsx' && ov[0]!.title === 'Two'
    );
    runs.clear();
    ok('overlap: none when neither runs', overlaps(fake, pid, 'c1').length === 0);
} finally {
    rmSync(TMP, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
