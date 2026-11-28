import { spawn } from 'node:child_process';
import type { ForgeContext } from './context.ts';

/**
 * Settings › Doctor and Skills run the CLI itself (`rpf doctor --json`, `rpf skills list / install / update --json`)
 * through the same entry Forge uses for `rpf mcp`, so the checks, rules and output are exactly the terminal's
 * (design §3.8). The user's own environment passes through (their rpf home, keyring settings); only the JSON result
 * on stdout is read.
 */

/**
 * Runs one rpf command with `--json` and returns its result object.
 * @param ctx the Forge context (for the CLI entry)
 * @param args the command and its flags, without `--json`
 * @param o.timeoutMs give up after this long (default 90 s; doctor's instance checks have their own timeouts)
 * @throws when the command prints no JSON (a crash before the result)
 */
export function runRpfJson(
    ctx: ForgeContext,
    args: string[],
    o: { timeoutMs?: number } = {}
): Promise<Record<string, any>> {
    const entry = ctx.core.mcpCommand();
    // mcpCommand ends in 'mcp'; the rest is how to start the CLI (node + cli.mjs, or bun run src/cli.ts).
    const base = entry.args[entry.args.length - 1] === 'mcp' ? entry.args.slice(0, -1) : entry.args;
    return new Promise((resolve, reject) => {
        const child = spawn(entry.command, [...base, ...args, '--json'], {
            env: { ...process.env, RPF_NO_UPDATE_CHECK: '1' },
            windowsHide: true,
        });
        let out = '';
        let err = '';
        const timer = setTimeout(() => child.kill(), o.timeoutMs ?? 90_000);
        child.stdout.on('data', (b) => (out += b));
        child.stderr.on('data', (b) => (err += b));
        child.on('error', (e) => {
            clearTimeout(timer);
            reject(e);
        });
        child.on('close', () => {
            clearTimeout(timer);
            // The result is the last JSON object on stdout.
            const at = out.indexOf('{');
            try {
                resolve(JSON.parse(out.slice(at)));
            } catch {
                reject(new Error((err || out || 'rpf printed no result').trim().split('\n').slice(-3).join(' ')));
            }
        });
    });
}
