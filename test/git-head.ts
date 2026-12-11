/**
 * "vs git HEAD" in the Diff tab: a repository without commits and a folder that isn't a repository have nothing to
 * compare with (an empty list and the reason), a normal repository lists its changes.
 *
 *   bun run test/git-head.ts
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changedFiles, headState } from '#src/server/diffs.ts';
import { gitInfo } from '#src/server/project-info.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra)})` : ''}`);
};

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'forge-head-')));
// A repository somewhere above the temp folder must not count as the test folder's.
process.env.GIT_CEILING_DIRECTORIES = TMP;
// Nor the user's git settings (a background file monitor would keep the folder open).
writeFileSync(join(TMP, 'gitconfig'), '');
process.env.GIT_CONFIG_GLOBAL = join(TMP, 'gitconfig');
const dir = join(TMP, 'proj');
mkdirSync(dir);
writeFileSync(join(dir, 'a.txt'), 'one\n');
/** Runs git in the project. */
const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
        cwd: dir,
        stdio: 'ignore',
        windowsHide: true,
    });
/** Just what the two functions read: the project's folder and an empty ledger. */
const ctx = { store: { project: () => ({ id: 'p', path: dir }) }, ledger: { all: () => [] } } as any;
const files = () => changedFiles(ctx, 'p', '', 'head');

try {
    ok(
        'no repository: its own state',
        (await headState(ctx, 'p')).state === 'no-repository',
        await headState(ctx, 'p')
    );
    ok('no repository: no files', (await files()).length === 0);

    git('init', '-b', 'main');
    ok('no commits: its own state', (await headState(ctx, 'p')).state === 'no-commits');
    ok('no commits: files are not listed as added', (await files()).length === 0, await files());
    const info = await gitInfo(dir);
    ok(
        'no commits: the branch and the changes still show elsewhere',
        info.branch === 'main' && info.changes['a.txt'] === '??'
    );

    git('add', '.');
    git('commit', '-m', 'first');
    ok('a commit: ready, nothing changed', (await headState(ctx, 'p')).state === 'ready' && !(await files()).length);
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    writeFileSync(join(dir, 'b.txt'), 'new\n');
    const changed = await files();
    ok(
        'a commit: changes are listed against it',
        changed.map((f) => `${f.path} ${f.status}`).join() === 'a.txt modified,b.txt added',
        changed
    );

    // git that can't run says so instead of "not a repository".
    const path = process.env.PATH;
    process.env.PATH = '';
    const none = await headState(ctx, 'p');
    process.env.PATH = path;
    ok('git missing: says why', none.state === 'unavailable' && !!none.problem, none);
} finally {
    // Bun lets go of a finished child's working folder only a moment later, and never while rmSync blocks to retry.
    for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 100));
        try {
            rmSync(TMP, { recursive: true, force: true });
            break;
        } catch {
            // Still held.
        }
    }
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
