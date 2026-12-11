import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

/**
 * Local facts about a project folder for the projects table and the workspace bar (design §3.1, §2): git branch and
 * changes, the newest activity, and a lazy file listing with git badges. Instance-side checks come later and lazily.
 */

const run = promisify(execFile);

export interface GitInfo {
    /** false when the folder isn't a git repository (or git isn't installed). */
    repo: boolean;
    /** The repository has no commits yet, so there is no HEAD to compare with. */
    unborn?: boolean;
    /** Why git could not answer, when that isn't simply "not a repository". */
    problem?: string;
    branch?: string;
    ahead?: number;
    behind?: number;
    /** Changed paths (root-relative, forward slashes) → porcelain status code ("M", "A", "??", "D", …). */
    changes: Record<string, string>;
}

/**
 * `git status --porcelain=v1 -b` for a folder (5 s timeout; never throws).
 * @param dir the project folder
 */
export async function gitInfo(dir: string): Promise<GitInfo> {
    try {
        const { stdout } = await run('git', ['status', '--porcelain=v1', '-b', '-uall'], {
            cwd: dir,
            timeout: 5000,
            windowsHide: true,
            maxBuffer: 4 * 1024 * 1024,
            // git's messages are matched below: keep them in English.
            env: { ...process.env, LC_ALL: 'C' },
        });
        const lines = stdout.split('\n').filter(Boolean);
        const head = lines[0]?.startsWith('## ') ? lines.shift()!.slice(3) : '';
        // "main...origin/main [ahead 2, behind 1]" or "No commits yet on main" or "HEAD (no branch)"
        const m = /^(?:No commits yet on )?([^.\s]+)(?:\.\.\.\S+)?(?: \[(.+)\])?/.exec(head);
        const flags = m?.[2] || '';
        const changes: Record<string, string> = {};
        for (const l of lines) {
            const code = l.slice(0, 2).trim() || l.slice(0, 2);
            let path = l.slice(3);
            if (path.includes(' -> ')) path = path.split(' -> ')[1]!;
            changes[path.replace(/^"|"$/g, '')] = code;
        }
        return {
            repo: true,
            branch: m?.[1],
            ...(/^No commits yet on /.test(head) ? { unborn: true } : {}),
            ahead: Number(/ahead (\d+)/.exec(flags)?.[1] || 0),
            behind: Number(/behind (\d+)/.exec(flags)?.[1] || 0),
            changes,
        };
    } catch (e) {
        const err = e as { code?: unknown; killed?: boolean; stderr?: string };
        const said = String(err.stderr || '').trim();
        if (/not a git repository/i.test(said)) return { repo: false, changes: {} };
        const problem =
            err.code === 'ENOENT'
                ? 'git is not installed, or not on the PATH.'
                : err.killed
                  ? 'git took too long to answer.'
                  : said.split('\n')[0] || 'git did not answer.';
        return { repo: false, problem, changes: {} };
    }
}

/** Folders the file tree hides (noise, or the engine's own). */
const HIDDEN = new Set(['.git', '.forge', 'node_modules', '.now']);

export interface TreeEntry {
    name: string;
    path: string;
    type: 'dir' | 'file';
    /** Git status of the file, or "changed" for a folder containing changes. */
    git?: string;
}

export interface SearchEntry {
    path: string;
    kind: 'file' | 'directory';
}

/**
 * Scores a path against a query for the file search: a match in the file name beats one in the folders, a contiguous
 * match beats a scattered one (the letters in order), and shorter paths win ties.
 * @param path the root-relative path (forward slashes)
 * @param q the lower-cased query (no slashes trimmed)
 * @returns the score, or -1 when the letters don't all appear in order
 */
function scorePath(path: string, q: string): number {
    const lower = path.toLowerCase();
    const name = lower.slice(lower.lastIndexOf('/') + 1);
    if (name.startsWith(q)) return 400 - path.length / 100;
    if (name.includes(q)) return 300 - path.length / 100;
    if (lower.includes(q)) return 200 - path.length / 100;
    // Subsequence: every query character appears in order.
    let at = 0;
    for (const ch of q) {
        at = lower.indexOf(ch, at);
        if (at < 0) return -1;
        at += 1;
    }
    return 100 - path.length / 100;
}

/**
 * Finds files and folders whose path matches a query, for the Files tree's search field. Walks the project (the tree's
 * hidden folders skipped, at most `scanCap` entries), best matches first.
 * @param root the project folder
 * @param query what the user typed
 * @param limit how many results to return
 * @param scanCap how many entries to look at before giving up (a huge folder stays responsive)
 * @returns the matches, and whether more were left out
 */
export function searchFiles(
    root: string,
    query: string,
    limit = 200,
    scanCap = 50_000
): { entries: SearchEntry[]; truncated: boolean } {
    const q = query.trim().toLowerCase().split('\\').join('/');
    if (!q) return { entries: [], truncated: false };
    const hits: { path: string; kind: SearchEntry['kind']; score: number }[] = [];
    const stack = [''];
    let scanned = 0;
    let capped = false;
    while (stack.length) {
        const rel = stack.pop()!;
        let items;
        try {
            items = readdirSync(join(root, rel), { withFileTypes: true });
        } catch {
            continue;
        }
        for (const e of items) {
            if (e.isDirectory() && HIDDEN.has(e.name)) continue;
            if (++scanned > scanCap) {
                capped = true;
                break;
            }
            const path = rel ? `${rel}/${e.name}` : e.name;
            const kind = e.isDirectory() ? 'directory' : 'file';
            if (e.isDirectory()) stack.push(path);
            const score = scorePath(path, q);
            if (score >= 0) hits.push({ path, kind, score });
        }
        if (capped) break;
    }
    hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    return {
        entries: hits.slice(0, limit).map(({ path, kind }) => ({ path, kind })),
        truncated: capped || hits.length > limit,
    };
}

/**
 * One folder level of the project tree, folders first.
 * @param root the project folder
 * @param rel a root-relative folder ('' for the root); must not escape the root (checked by the caller)
 * @param git the project's git changes (for badges)
 */
export function listTree(root: string, rel: string, git: GitInfo): TreeEntry[] {
    const abs = join(root, rel);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) return [];
    const changed = Object.keys(git.changes);
    return readdirSync(abs, { withFileTypes: true })
        .filter((e) => !(e.isDirectory() && HIDDEN.has(e.name)))
        .map((e) => {
            const path = rel ? `${rel}/${e.name}` : e.name;
            const type: TreeEntry['type'] = e.isDirectory() ? 'dir' : 'file';
            const g =
                type === 'file'
                    ? git.changes[path]
                    : changed.some((c) => c.startsWith(path + '/'))
                      ? 'changed'
                      : undefined;
            return { name: e.name, path, type, ...(g ? { git: g } : {}) };
        })
        .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
}
