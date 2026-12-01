import { execFile, spawnSync, type ChildProcess } from 'node:child_process';

/**
 * Helpers for stopping things that may not want to stop: a deadline on a promise, and killing a process with its
 * children. Used by the update's pre-hand-off steps (updater.ts) and Forge's close() (index.ts), where one stuck
 * close used to hold the whole update at "updating".
 */

/** The timer functions a deadline uses (the updater injects a fake clock in tests). */
export interface DeadlineTimers {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}

const realTimers: DeadlineTimers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * Waits for `work`, but at most `ms`. A rejection counts as finished (the error is returned, not thrown): callers
 * of a best-effort stop only need to know whether it ended in time.
 * @param work what to wait for
 * @param ms the deadline
 * @param timers the timer functions (default: the real ones)
 * @returns `{ done: true, value }` (value undefined when it rejected, with `error` set), or `{ done: false }` on timeout
 */
export async function withDeadline<T>(
    work: Promise<T>,
    ms: number,
    timers: DeadlineTimers = realTimers
): Promise<{ done: true; value?: T; error?: unknown } | { done: false }> {
    let handle: unknown;
    const late = new Promise<{ done: false }>((r) => {
        handle = timers.setTimeout(() => r({ done: false }), ms);
    });
    try {
        return await Promise.race([
            work.then(
                (value) => ({ done: true as const, value }),
                (error: unknown) => ({ done: true as const, error })
            ),
            late,
        ]);
    } finally {
        timers.clearTimeout(handle);
    }
}

/**
 * Kills a process and everything it started. On Windows a plain kill ends only the process itself, and its children
 * (Chrome's network process, an esbuild service) keep running and keep files and connections open: taskkill /T ends
 * the tree. Elsewhere SIGKILL. Never throws (the process may already be gone).
 * @param pid the process id
 */
export function killTree(pid: number | undefined): void {
    if (!pid) return;
    try {
        if (process.platform === 'win32')
            spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        else process.kill(pid, 'SIGKILL');
    } catch {
        // Already gone.
    }
}

/**
 * Kills a child process with its children (killTree) and waits for it to exit, at most `ms`.
 * @param proc the child process
 * @param ms how long to wait for the exit
 * @returns whether it exited in time (true when it had already)
 */
export async function stopProcess(proc: ChildProcess, ms = 3000): Promise<boolean> {
    if (proc.exitCode !== null || proc.signalCode !== null) return true;
    const exited = new Promise<void>((r) => proc.once('exit', () => r()));
    killTree(proc.pid);
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    return (await withDeadline(exited, ms)).done;
}
/*
 * Process trees. A clean exit used to stop only what Forge tracks (its MCP children, agent browsers, dev servers,
 * terminals, Claude sessions). Anything those started on their own (Claude Code's tool shells and their `rpf dev`,
 * MCP servers, a terminal command that detached) could outlive Forge, holding ports and the install's native modules
 * open. On Windows a hard-killed parent takes the children libuv put in its job object with it, but a process that
 * left the job (a detached spawn, Chrome's helpers) or one started by a non-libuv parent doesn't go. So Forge's exit
 * (and the desktop app's fallback kill) works from a process-table snapshot instead: taken while every intermediate
 * parent is still alive, so the links that make a process "ours" are all there, then whatever survives the ordered
 * stop is killed.
 */

/** One row of the process table. */
export interface ProcessRow {
    pid: number;
    ppid: number;
    /** When the process started (ms since the epoch), when the OS says (Windows does; guards against reused pids). */
    created?: number;
}

/** How long the process-table query may take (PowerShell's CIM query takes about a second on Windows). */
const TABLE_TIMEOUT_MS = 8000;

/**
 * Parses the Windows query's lines: `<pid> <ppid> <creation FILETIME>`.
 * @param text the query's output
 * @returns the rows (malformed lines skipped)
 */
export function parseWindowsTable(text: string): ProcessRow[] {
    const rows: ProcessRow[] = [];
    for (const line of text.split(/\r?\n/)) {
        const m = /^\s*(\d+)\s+(\d+)(?:\s+(\d+))?\s*$/.exec(line);
        if (!m) continue;
        // FILETIME: 100 ns ticks since 1601-01-01.
        const created = m[3] ? Number(BigInt(m[3]) / 10_000n) - 11_644_473_600_000 : undefined;
        rows.push({ pid: Number(m[1]), ppid: Number(m[2]), ...(created && created > 0 ? { created } : {}) });
    }
    return rows;
}

/**
 * Parses `ps -A -o pid=,ppid=` output.
 * @param text the output
 * @returns the rows
 */
export function parsePsTable(text: string): ProcessRow[] {
    const rows: ProcessRow[] = [];
    for (const line of text.split(/\r?\n/)) {
        const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
        if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]) });
    }
    return rows;
}

/**
 * Reads the process table. Never throws: an empty list when the query fails or times out (the caller then only has
 * what it tracks itself).
 * @returns every process's pid, parent pid and (Windows) start time
 */
export function listProcesses(): Promise<ProcessRow[]> {
    return new Promise((resolve) => {
        const win = process.platform === 'win32';
        const file = win ? 'powershell.exe' : 'ps';
        const args = win
            ? [
                  '-NoProfile',
                  '-NonInteractive',
                  '-Command',
                  'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { ' +
                      '"$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() })" }',
              ]
            : ['-A', '-o', 'pid=,ppid='];
        try {
            execFile(
                file,
                args,
                { encoding: 'utf8', timeout: TABLE_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 << 20 },
                (err, stdout) => resolve(err && !stdout ? [] : win ? parseWindowsTable(stdout) : parsePsTable(stdout))
            );
        } catch {
            resolve([]);
        }
    });
}

/**
 * Every descendant of a process in a table, by recorded parent pids. Windows keeps a process's parent pid after the
 * parent exits, so a grandchild whose parent died is still found while the parent's row is in the table. A row
 * counts as a child only if it started after its parent (when both times are known): a pid the OS reused for an
 * unrelated process otherwise adopts that process's old children.
 * @param rows the table
 * @param root the process whose tree this is (not included)
 * @param spare pids left out with their whole subtree (a detached update helper meant to outlive Forge)
 * @returns the descendants, parents before children
 */
export function descendantsOf(rows: ProcessRow[], root: number, spare: ReadonlySet<number> = new Set()): ProcessRow[] {
    const byParent = new Map<number, ProcessRow[]>();
    for (const r of rows) {
        if (r.pid === r.ppid) continue;
        const list = byParent.get(r.ppid);
        if (list) list.push(r);
        else byParent.set(r.ppid, [r]);
    }
    const started = new Map<number, number | undefined>();
    for (const r of rows) started.set(r.pid, r.created);
    const out: ProcessRow[] = [];
    const seen = new Set<number>([root]);
    const queue = [root];
    while (queue.length) {
        const parent = queue.shift()!;
        const parentStart = started.get(parent);
        for (const child of byParent.get(parent) ?? []) {
            if (seen.has(child.pid) || spare.has(child.pid)) continue;
            if (parentStart !== undefined && child.created !== undefined && child.created < parentStart) continue;
            seen.add(child.pid);
            out.push(child);
            queue.push(child.pid);
        }
    }
    return out;
}

/**
 * The live descendants of a process (one process-table read).
 * @param root the process
 * @param spare pids left out with their subtrees
 * @returns the descendants, parents first (empty when the table couldn't be read)
 */
export async function snapshotTree(root: number, spare: ReadonlySet<number> = new Set()): Promise<ProcessRow[]> {
    return descendantsOf(await listProcesses(), root, spare);
}

/**
 * Whether a pid is running (signal 0; EPERM means it runs as another user).
 * @param pid the process id
 */
export function pidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/**
 * Kills processes at once, each one with what it started (taskkill /T on Windows, SIGKILL elsewhere). Never throws.
 * @param pids the processes
 */
export function killPids(pids: number[]): void {
    if (!pids.length) return;
    if (process.platform !== 'win32') {
        for (const pid of pids) killTree(pid);
        return;
    }
    // One taskkill per batch of pids keeps this fast; the command line stays well under Windows' limit.
    for (let i = 0; i < pids.length; i += 50) {
        const args = ['/T', '/F'];
        for (const pid of pids.slice(i, i + 50)) args.push('/PID', String(pid));
        try {
            spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true });
        } catch {
            // Already gone.
        }
    }
}

/**
 * Ends what is left of a snapshot: waits up to `graceMs` for its processes to exit on their own (an ordered stop
 * already asked them to), then kills the survivors.
 * @param tree the snapshot (snapshotTree)
 * @param graceMs how long they get
 * @param o.isAlive the liveness check (tests)
 * @param o.kill the kill (tests)
 * @returns the pids that had to be killed
 */
export async function reapTree(
    tree: ProcessRow[],
    graceMs = 2000,
    o: { isAlive?: (pid: number) => boolean; kill?: (pids: number[]) => void } = {}
): Promise<number[]> {
    const isAlive = o.isAlive ?? pidAlive;
    const until = Date.now() + graceMs;
    let left = tree.map((r) => r.pid).filter(isAlive);
    while (left.length && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 100));
        left = left.filter(isAlive);
    }
    if (left.length) (o.kill ?? killPids)(left);
    return left;
}
