import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * Where Forge keeps per-user state (design §4): everything under the rpf home, never in the project folder.
 *
 *   ~/.rpforge/forge.json                    Forge settings (connections, defaults, prices): no secrets
 *   ~/.rpforge/projects/index.json           known projects: id → path, last opened
 *   ~/.rpforge/projects/<id>/project.json    the exact path (two paths never share a folder)
 *   ~/.rpforge/projects/<id>/chats/<chat>.json
 *
 * As built: Forge's settings live in their own forge.json, not under a `forge` key of config.json, because the CLI
 * rewrites config.json from a fixed shape (readProfiles/writeProfiles) and would drop a key it doesn't know.
 */

/**
 * The project id for a workspace path, the way Claude Code names its project folders: every character that isn't a
 * letter, digit or '-' becomes '-'. `C:\Users\dana\rpf-projects\hr-portal` → `C--Users-dana-rpf-projects-hr-portal`.
 * @param dir an absolute folder path
 * @returns a folder-name-safe id (case kept; project.json disambiguates the rare collision)
 */
export function projectId(dir: string): string {
    return resolve(dir).replace(/[^A-Za-z0-9-]/g, '-');
}

/** The projects root under the rpf home. */
export function projectsRoot(home: string): string {
    return join(home, 'projects');
}

/** One project's state folder. */
export function projectDir(home: string, id: string): string {
    if (!/^[A-Za-z0-9-]+$/.test(id)) throw new Error('invalid project id');
    return join(projectsRoot(home), id);
}

/**
 * Reads a JSON file, or returns the fallback when it is missing. A file that exists but doesn't parse throws: Forge
 * never silently replaces user state it can't read.
 * @param file absolute path
 * @param fallback value for a missing file
 */
export function readJson<T>(file: string, fallback: T): T {
    if (!existsSync(file)) return fallback;
    const text = readFileSync(file, 'utf8');
    try {
        return JSON.parse(text) as T;
    } catch (e) {
        throw new Error(`${file} is not valid JSON (${(e as Error).message}); nothing was changed`);
    }
}

/**
 * Writes JSON atomically (temp file + rename) with owner-only permissions, creating the folder.
 * @param file absolute path
 * @param value any JSON-serializable value
 */
export function writeJson(file: string, value: unknown): void {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, file);
}
