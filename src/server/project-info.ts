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
            ahead: Number(/ahead (\d+)/.exec(flags)?.[1] || 0),
            behind: Number(/behind (\d+)/.exec(flags)?.[1] || 0),
            changes,
        };
    } catch {
        return { repo: false, changes: {} };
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
