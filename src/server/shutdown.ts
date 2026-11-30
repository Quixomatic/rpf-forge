import { spawnSync, type ChildProcess } from 'node:child_process';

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
