import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { replaceFile } from '@quixomatic/rpf-core/fs-replace.ts';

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
 * The newest `format` this build writes in any of Forge's JSON files (forge.json, the projects index, project.json,
 * chat records, the approval key). A file with a higher number came from a newer rpf or Forge app sharing this rpf
 * home (.plans/forge-desktop.md §4.3): Forge still reads it, but writeJson refuses to replace it.
 */
export const FORGE_FORMAT = 1;

/** The error code of a refused write (the same code forge-core's format guard uses for config.json). */
export const FORMAT_TOO_NEW = 'format_too_new';

/** A write refused because the data came from a newer Forge. */
export class FormatTooNewError extends Error {
    readonly code = FORMAT_TOO_NEW;
    /**
     * @param file the file that wasn't written
     * @param found the data's format
     */
    constructor(
        readonly file: string,
        readonly found: number
    ) {
        super(
            `${file} was written by a newer rpf or Forge app (format ${found}; this one knows up to ${FORGE_FORMAT}), so this one won't change it. Update rpf (npm i -g @quixomatic/rpf) or the Forge app. Nothing was changed.`
        );
    }
}

/**
 * Writes JSON atomically (temp file + rename) with owner-only permissions, creating the folder.
 * @param file absolute path
 * @param value any JSON-serializable value
 * @throws FormatTooNewError when `value.format` is newer than FORGE_FORMAT (the record was read from a file a newer
 *   Forge wrote, and writing it back would drop what this build doesn't understand)
 */
export function writeJson(file: string, value: unknown): void {
    // Records keep the `format` they were read with, so checking the value catches every read-modify-write of a newer
    // file without reading the file again on each save (chats are saved often while a turn streams).
    const found = (value as { format?: unknown } | null)?.format;
    if (typeof found === 'number' && found > FORGE_FORMAT) throw new FormatTooNewError(file, found);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    // Windows refuses the rename for a moment while a scanner or an indexer has the old file open: it tries again.
    replaceFile(tmp, file);
}
