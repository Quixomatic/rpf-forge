import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

/**
 * The file tools' boundary (design §11): every path the model gives is resolved against the project root, followed
 * through symlinks with realpath, and must stay under the root. Writes are refused for `.git/`, `.forge/`,
 * `forge.workspace.json` (the workspace engine owns it) and files over 2 MB.
 */

export const MAX_WRITE_BYTES = 2 * 1024 * 1024;

/** Folders the tools never descend into when listing or searching (noise, or not the agent's business). */
export const SKIP_DIRS = new Set(['.git', '.forge', 'node_modules', '.now', 'dist', 'target']);

export class SandboxError extends Error {
    constructor(
        message: string,
        readonly code = 'path_refused'
    ) {
        super(message);
    }
}

/** True when `child` is `root` or inside it (both absolute, normalized). */
function inside(root: string, child: string): boolean {
    const rel = relative(root, child);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * The real path of the deepest existing ancestor of `p` plus the rest, so a new file inside a symlinked folder is
 * still checked against where it would really land.
 */
function realish(p: string): string {
    let cur = p;
    const tail: string[] = [];
    while (!existsSync(cur)) {
        const up = dirname(cur);
        if (up === cur) break;
        tail.unshift(cur.slice(up.length + (up.endsWith(sep) ? 0 : 1)));
        cur = up;
    }
    const base = existsSync(cur) ? realpathSync.native(cur) : cur;
    return tail.length ? resolve(base, ...tail) : base;
}

/**
 * Resolves a model-supplied path inside the project.
 * @param root the project root (absolute)
 * @param p a path relative to the root (absolute paths are accepted only when they point inside it)
 * @returns `{ abs, rel }`: the absolute real path and the root-relative path with forward slashes
 * @throws SandboxError when the path escapes the root
 */
export function resolveInRoot(root: string, p: string): { abs: string; rel: string } {
    const realRoot = realpathSync.native(root);
    const raw = String(p ?? '').trim() || '.';
    const joined = isAbsolute(raw) ? resolve(raw) : resolve(realRoot, raw);
    const abs = realish(joined);
    if (!inside(realRoot, abs)) throw new SandboxError(`${raw} is outside the project folder`);
    return { abs, rel: relative(realRoot, abs).split(sep).join('/') || '.' };
}

/**
 * Resolves a path for a read: inside the project (resolveInRoot), or inside one of the extra read-only roots (the
 * chat attachment store, whose saved paths the model is given). Writes never use this.
 * @param root the project root
 * @param p the model's path
 * @param extra absolute folders readable besides the project
 * @returns `{ abs, rel }`; rel is the absolute path (forward slashes) for a file under an extra root
 * @throws SandboxError when the path is in none of them
 */
export function resolveReadable(root: string, p: string, extra: string[] = []): { abs: string; rel: string } {
    try {
        return resolveInRoot(root, p);
    } catch (e) {
        const raw = String(p ?? '').trim();
        if (!isAbsolute(raw)) throw e;
        for (const x of extra) {
            if (!existsSync(x)) continue;
            const base = realpathSync.native(x);
            const abs = realish(resolve(raw));
            if (inside(base, abs)) return { abs, rel: abs.split(sep).join('/') };
        }
        throw e;
    }
}

/**
 * A root-relative path as the protected-path rules compare it: lower case (Windows and macOS folders ignore case),
 * `\\` read as `/`, and each part without what Windows drops or reads as a stream (`.git.`, `.git `,
 * `forge.workspace.json::$DATA`), so no spelling of a protected path is more permissive than the plain one. The same
 * on every OS: stricter than Linux needs, never looser than Windows.
 * @param rel the path inside the project
 * @returns the comparison key, with `/`
 */
export function protectedKey(rel: string): string {
    return rel
        .toLowerCase()
        .split(/[\\/]/)
        .map((seg) => seg.replace(/:.*$/, '').replace(/[. ]+$/, '') || seg)
        .join('/');
}

/**
 * Whether the agent may write a root-relative path. Returns the reason when it may not.
 * @param rel root-relative path (forward slashes)
 */
export function writeRefusal(rel: string): string {
    const parts = protectedKey(rel).split('/');
    const key = parts.join('/');
    if (parts.includes('.git')) return 'Forge never writes inside .git/';
    if (parts[0] === '.forge') return '.forge/ is the workspace engine’s cache; Forge never writes it';
    if (key === 'forge.workspace.json')
        return 'forge.workspace.json is owned by the workspace engine (pull and push update it)';
    if (rel === '.') return 'refusing to write the project folder itself';
    return '';
}

/** Whether a path is a symlink (lstat), for listings. */
export function isLink(abs: string): boolean {
    try {
        return lstatSync(abs).isSymbolicLink();
    } catch {
        return false;
    }
}
