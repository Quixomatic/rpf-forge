/**
 * Forge's JSON files are replaced in one step: no temp file stays behind, and on Windows a save waits out a program
 * that has the old file open for a moment (a virus scanner) instead of failing.
 *
 *   bun run test/writes.ts
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readJson, writeJson } from '#src/server/paths.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra)})` : ''}`);
};

const TMP = mkdtempSync(join(tmpdir(), 'forge-writes-'));
const file = join(TMP, 'chat.json');
try {
    writeJson(file, { n: 1 });
    writeJson(file, { n: 2 });
    ok(
        'a save replaces the file and leaves no temp file',
        readJson(file, { n: 0 }).n === 2 && readdirSync(TMP).length === 1
    );

    if (process.platform === 'win32') {
        // PowerShell holds the file open, shared with nobody, for a moment.
        const holder = spawn(
            'powershell',
            [
                '-NoProfile',
                '-Command',
                `$f = [IO.File]::Open('${file.replace(/'/g, "''")}', 'Open', 'Read', 'None'); 'held'; Start-Sleep -Milliseconds 250; $f.Close()`,
            ],
            { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
        );
        const held = await new Promise<boolean>((resolve) => {
            holder.stdout.once('data', () => resolve(true));
            holder.once('close', () => resolve(false));
        });
        let error = '';
        try {
            writeJson(file, { n: 3 });
        } catch (e) {
            error = (e as Error).message;
        }
        ok('a save waits out a short lock', held && !error && readJson(file, { n: 0 }).n === 3, { held, error });
        ok('and leaves no temp file', readdirSync(TMP).length === 1, readdirSync(TMP));
    }

    // Every rename goes through rpf-core's retrying helpers.
    const SRC = join(import.meta.dirname, '..', 'src', 'server');
    const bare = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
        .filter((f) => f.endsWith('.ts'))
        .filter((f) => /\brename(Sync)?\(/.test(readFileSync(join(SRC, f), 'utf8')));
    ok('no bare rename in the server', bare.length === 0, bare);
} finally {
    rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
