import { spawn } from 'node:child_process';
import { tool } from 'ai';
import { z } from 'zod';
import type { ForgeContext } from '#src/server/context.ts';
import { userShell } from '#src/server/pty.ts';
import { classifyCommand, cleanEnv, prefixAllows } from './commands.ts';

/**
 * The agent's `shell` tool (design §5.3): one command, non-interactive, in the project folder, with a cleaned
 * environment (no rpf, Forge or model credentials) and a timeout. Whether it may run is decided before it runs
 * (`shellApproval`, from the rules in commands.ts); while it runs, its output is mirrored into a read-only terminal
 * session the user can open. The model gets the exit code and the tail of the output.
 *
 * Honest limit (§5.3): a shell runs as the user and isn't confined to the project folder the way the file tools are,
 * so for everything outside the read-only list the approval is the protection.
 */

const MAX_TAIL = 16_000;

export const ShellInput = z.object({
    command: z
        .string()
        .min(1)
        .max(4000)
        .describe('one command line (PowerShell on Windows, the login shell elsewhere)'),
    timeoutSeconds: z.number().int().min(1).max(600).optional().describe('default 120'),
});

/**
 * The shell tool for a project and chat.
 * @param ctx the server context
 * @param projectId the project (its folder is the working directory)
 */
export function shellTool(ctx: ForgeContext, projectId: string) {
    return tool({
        description:
            'Run one shell command in the project folder and get its exit code and output. Read-only commands (git status/diff/log, rpf status/diff/check, listing and reading project files, the project’s check scripts) run directly; anything else waits for the user’s approval. Never use it to push to the instance: plan a push with workspace_push dryRun instead.',
        inputSchema: ShellInput,
        // A generator: while the command runs, its output so far goes to the chat as preliminary tool results (the
        // command row streams it, as the reference app's command output panel does); the last value is the result
        // the model gets.
        execute: async function* ({ command, timeoutSeconds }, { abortSignal }) {
            const project = ctx.store.project(projectId);
            if (!project) {
                yield { error: 'Unknown project' };
                return;
            }
            const shell = userShell();
            // PowerShell's -Command reports any failure as exit code 1: pass a native program's own code through
            // (and 1 when a cmdlet failed), so the agent sees the real exit status.
            const ps = `${command}\n$__ok = $?; $__code = $LASTEXITCODE; if ($__code) { exit $__code } elseif (-not $__ok) { exit 1 }`;
            const args =
                process.platform === 'win32'
                    ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ps]
                    : ['-c', command];
            const mirror = ctx.ptys.createMirror(projectId, command);
            mirror.feed(`$ ${command}\n`);
            const started = Date.now();
            let out = '';
            let total = 0;
            // Wakes the loop below when output arrives or the command ends.
            let wake: (() => void) | null = null;
            let dirty = false;
            const final = new Promise<Record<string, unknown>>((resolve) => {
                const child = spawn(shell.file, args, {
                    cwd: project.path,
                    env: cleanEnv(process.env),
                    windowsHide: true,
                });
                const take = (d: Buffer) => {
                    const s = d.toString();
                    total += s.length;
                    out = (out + s).slice(-MAX_TAIL);
                    mirror.feed(s);
                    dirty = true;
                    wake?.();
                };
                child.stdout.on('data', take);
                child.stderr.on('data', take);
                const limit = (timeoutSeconds || 120) * 1000;
                let timedOut = false;
                const timer = setTimeout(() => {
                    timedOut = true;
                    child.kill();
                }, limit);
                const onAbort = () => child.kill();
                abortSignal?.addEventListener('abort', onAbort);
                child.on('close', (code) => {
                    clearTimeout(timer);
                    abortSignal?.removeEventListener('abort', onAbort);
                    const exitCode = code ?? -1;
                    mirror.end(exitCode);
                    resolve({
                        command,
                        exitCode,
                        durationMs: Date.now() - started,
                        output: out,
                        ...(total > MAX_TAIL
                            ? { truncated: `the first ${total - MAX_TAIL} characters are not shown` }
                            : {}),
                        ...(timedOut ? { timedOut: true } : {}),
                        sessionId: mirror.id,
                    });
                });
                child.on('error', (e) => {
                    clearTimeout(timer);
                    mirror.end(-1);
                    resolve({ command, exitCode: -1, error: e.message, sessionId: mirror.id });
                });
            });
            let done: Record<string, unknown> | null = null;
            void final.then((r) => {
                done = r;
                wake?.();
            });
            // At most about four updates a second: enough to watch, little enough for the stream and the store.
            while (!done) {
                await new Promise<void>((r) => {
                    wake = r;
                    setTimeout(r, 250);
                });
                wake = null;
                if (done) break;
                if (dirty) {
                    dirty = false;
                    yield { command, running: true, output: out, sessionId: mirror.id };
                }
            }
            yield done;
        },
    });
}

/**
 * The approval decision for one shell call (the AI SDK's `toolApproval` for `shell`): read-only commands run,
 * commands whose prefix the user allowed for this chat run, `rpf push` is refused, and everything else asks, with the
 * reason the UI needs ("instance" ones never offer "Always allow").
 * @param root the project folder
 * @param hosts instance hostnames of the project
 * @param allowed prefixes the user chose "Always allow this session" for
 * @param planMode plan mode: everything but the read-only commands is refused
 */
export function shellApproval(root: string, hosts: string[], allowed: string[], planMode = false) {
    return (input: { command?: string }) => {
        const v = classifyCommand(String(input?.command || ''), root, hosts);
        if (v.kind === 'read') return 'not-applicable' as const;
        if (v.kind === 'refused') return { type: 'denied' as const, reason: v.reason };
        // Plan mode is read-only: only the read-only commands run.
        if (planMode)
            return { type: 'denied' as const, reason: 'Plan mode is read-only: only read-only commands run.' };
        if (v.kind === 'command' && prefixAllows(allowed, String(input?.command || '')))
            return 'not-applicable' as const;
        return { type: 'user-approval' as const, reason: `${v.kind}: ${v.reason}` };
    };
}
