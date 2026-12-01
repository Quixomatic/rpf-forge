/**
 * Forge's process-tree teardown (src/server/shutdown.ts and close()): the process-table parsers, the descendant walk
 * (orphans through recorded parent pids, reused pids, spared subtrees), reapTree's grace and kill, and a real close()
 * that ends a child and its detached grandchild while a spared process keeps running.
 *
 *   bun run test/shutdown.ts
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startForge, type ForgeCore } from '#src/server/index.ts';
import {
    descendantsOf,
    parsePsTable,
    parseWindowsTable,
    pidAlive,
    reapTree,
    snapshotTree,
    type ProcessRow,
} from '#src/server/shutdown.ts';

let failed = 0;
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${!cond && extra !== '' ? `  (${JSON.stringify(extra)})` : ''}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits for a condition, polling. */
async function until(fn: () => boolean, ms = 10_000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (fn()) return true;
        await sleep(100);
    }
    return fn();
}

// --- parsers ---
{
    // 2026-12-01T00:00:00Z as a FILETIME.
    const ft = (BigInt(Date.UTC(2026, 11, 1)) + 11_644_473_600_000n) * 10_000n;
    const rows = parseWindowsTable(`\r\n4 0 \r\n100 4 ${ft}\r\njunk line\r\n`);
    ok('windows table: rows with and without a start time', rows.length === 2 && rows[0]!.created === undefined);
    ok('windows table: FILETIME becomes epoch ms', rows[1]!.created === Date.UTC(2026, 11, 1), rows[1]);
    const ps = parsePsTable('    1     0\n  200     1\nPID PPID\n');
    ok('ps table: pid and ppid', ps.length === 2 && ps[1]!.pid === 200 && ps[1]!.ppid === 1);
}

// --- the descendant walk ---
{
    const rows: ProcessRow[] = [
        { pid: 10, ppid: 1, created: 1000 },
        { pid: 11, ppid: 10, created: 1100 },
        { pid: 12, ppid: 11, created: 1200 },
        // An orphan: its parent 13 is gone from the table, so it can't be linked (it's not ours to find).
        { pid: 14, ppid: 13, created: 1300 },
        // A process older than 10 whose recorded parent pid happens to be 10 (a reused pid): not a child.
        { pid: 15, ppid: 10, created: 500 },
        // A spared subtree.
        { pid: 16, ppid: 10, created: 1400 },
        { pid: 17, ppid: 16, created: 1500 },
        // A row naming itself as its parent (the System Idle Process) never loops.
        { pid: 0, ppid: 0 },
    ];
    const d = descendantsOf(rows, 10).map((r) => r.pid);
    ok('walk: children and grandchildren, parents first', d.join() === '11,16,12,17', d);
    ok('walk: a reused pid adopts nothing', !d.includes(15));
    const spared = descendantsOf(rows, 10, new Set([16])).map((r) => r.pid);
    ok('walk: a spared process keeps its subtree', spared.join() === '11,12', spared);
    // Without start times (POSIX ps) the walk trusts the recorded parents.
    const plain = descendantsOf(
        rows.map(({ pid, ppid }) => ({ pid, ppid })),
        10
    ).map((r) => r.pid);
    ok('walk: no start times, no reuse guard', plain.includes(15));
}

// --- reapTree ---
{
    const alive = new Set([1, 2, 3]);
    const killed: number[][] = [];
    setTimeout(() => alive.delete(2), 150);
    const r = await reapTree(
        [
            { pid: 1, ppid: 0 },
            { pid: 2, ppid: 1 },
            { pid: 3, ppid: 1 },
            { pid: 4, ppid: 1 },
        ],
        400,
        {
            isAlive: (p) => alive.has(p),
            kill: (p) => killed.push(p),
        }
    );
    ok('reap: what exits in the grace period is left alone', r.join() === '1,3' && killed[0]?.join() === '1,3', r);
    const none = await reapTree([{ pid: 9, ppid: 1 }], 400, { isAlive: () => false, kill: () => killed.push([9]) });
    ok('reap: nothing to kill, no kill', none.length === 0 && killed.length === 1);
}

// --- a real close(): a child and its detached grandchild go, a spared process stays ---
{
    const TMP = mkdtempSync(join(tmpdir(), 'forge-shutdown-'));
    const core: ForgeCore = {
        version: '0.0.0-test',
        home: join(TMP, 'home'),
        secrets: null,
        findWorkspace: () => '',
        workspaceFacts: () => null,
        mcpCommand: () => ({ command: 'false', args: [] }),
        agentGuide: () => '',
    };
    const node = process.platform === 'win32' ? 'node.exe' : 'node';
    // The child starts a detached grandchild (out of any job object, its own process group) and prints its pid.
    const script =
        "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});" +
        'c.unref();console.log(c.pid);setInterval(()=>{},1000);';
    const child = spawn(node, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    const grandchild = await new Promise<number>((r) => child.stdout!.once('data', (d) => r(parseInt(String(d), 10))));
    const helper = spawn(node, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', detached: true });
    const tree = (await snapshotTree(process.pid)).map((r) => r.pid);
    ok(
        'snapshot: finds the child, its detached grandchild and the helper',
        tree.includes(child.pid!) && tree.includes(grandchild) && tree.includes(helper.pid!),
        { tree, child: child.pid, grandchild, helper: helper.pid }
    );
    const srv = await startForge({ core, appDir: join(TMP, 'noapp') });
    srv.spare(helper.pid!);
    const t0 = Date.now();
    await srv.close();
    const took = Date.now() - t0;
    ok('close: the child is gone', await until(() => !pidAlive(child.pid!)));
    ok('close: the detached grandchild is gone', await until(() => !pidAlive(grandchild)));
    ok('close: the spared process still runs', pidAlive(helper.pid!));
    ok('close: within the grace period plus the table read', took < 15_000, took);
    try {
        process.kill(helper.pid!);
    } catch {
        // already gone
    }
    rmSync(TMP, { recursive: true, force: true, maxRetries: 5 });
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
