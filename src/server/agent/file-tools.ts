import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tool, type ToolSet } from 'ai';
import { renameRetry } from '@quixomatic/rpf-core/fs-replace.ts';
import { z } from 'zod';
import { MAX_WRITE_BYTES, SKIP_DIRS, SandboxError, resolveInRoot, resolveReadable, writeRefusal } from './sandbox.ts';

/**
 * Forge's own file tools (design §5.1), scoped to the project folder. Reads run freely; writes run and report a line
 * diff stat and are recorded in the edit ledger through `onWrite` (their `editId` is in the result, for Undo); deletes
 * need an approval.
 */

/** Called after every successful write with the before/after contents (null = absent), for the ledger (F3). */
export type WriteHook = (rel: string, before: string | null, after: string | null) => string | void;

const MAX_READ_LINES = 2000;
const MAX_RESULTS = 200;

/** Lines added and removed between two texts (a multiset count, cheap and close enough for a row's +/− stat). */
export function lineStat(before: string | null, after: string | null): { added: number; removed: number } {
    const a = before === null ? [] : before.split('\n');
    const b = after === null ? [] : after.split('\n');
    const counts = new Map<string, number>();
    for (const l of a) counts.set(l, (counts.get(l) || 0) + 1);
    let added = 0;
    for (const l of b) {
        const n = counts.get(l) || 0;
        if (n > 0) counts.set(l, n - 1);
        else added++;
    }
    let removed = 0;
    for (const n of counts.values()) removed += n;
    return { added, removed };
}

/** True when a buffer looks binary (a NUL byte in the first 8 KB). */
function isBinary(buf: Buffer): boolean {
    return buf.subarray(0, 8192).includes(0);
}

/**
 * Converts a glob (`**`, `*`, `?`, `{a,b}`) to a RegExp over root-relative forward-slash paths.
 * @param glob e.g. `components/**\/*.tsx`
 */
export function globToRegExp(glob: string): RegExp {
    let re = '';
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i]!;
        if (c === '*') {
            if (glob[i + 1] === '*') {
                // `**/` matches zero or more folders.
                const slash = glob[i + 2] === '/';
                re += slash ? '(?:.*/)?' : '.*';
                i += slash ? 2 : 1;
            } else re += '[^/]*';
        } else if (c === '?') re += '[^/]';
        else if (c === '{') {
            const end = glob.indexOf('}', i);
            if (end < 0) re += '\\{';
            else {
                re +=
                    '(?:' +
                    glob
                        .slice(i + 1, end)
                        .split(',')
                        .map(escapeRe)
                        .join('|') +
                    ')';
                i = end;
            }
        } else re += escapeRe(c);
    }
    return new RegExp('^' + re + '$');
}

function escapeRe(s: string): string {
    return s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

/**
 * Walks the project (skipping SKIP_DIRS), yielding root-relative file paths.
 * @param root absolute project root
 * @param from root-relative folder to start in
 */
function* walk(root: string, from = '.'): Generator<string> {
    const start = resolveInRoot(root, from);
    const stack: string[] = [start.rel === '.' ? '' : start.rel];
    while (stack.length) {
        const rel = stack.pop()!;
        let entries;
        try {
            entries = readdirSync(join(root, rel), { withFileTypes: true });
        } catch {
            continue;
        }
        for (const e of entries) {
            const child = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) {
                if (!SKIP_DIRS.has(e.name)) stack.push(child);
            } else if (e.isFile()) yield child;
        }
    }
}

/** Matches the model sees from one grep (the UI's row keeps them all). */
export const GREP_MODEL_MATCHES = 80;
/** A matched line is cut at this length for the model (minified files make single lines of many kilobytes). */
const GREP_LINE_CHARS = 160;

/**
 * A read for the model: a header line and the raw text, instead of JSON, whose escaping of quotes and newlines makes
 * source files a good deal longer. Other results (errors, "unchanged") stay JSON.
 * @param o the read_file output
 */
export function readForModel(o: any): { type: 'text'; value: string } | { type: 'json'; value: any } {
    if (!o || typeof o.content !== 'string') return { type: 'json', value: o ?? null };
    return { type: 'text', value: `${o.path} (lines ${o.from}-${o.to} of ${o.totalLines})\n${o.content}` };
}

/**
 * A grep for the model: matches grouped by file as `line: text`, lines trimmed and cut, at most GREP_MODEL_MATCHES of
 * them with a note on the rest, so a broad pattern costs a few hundred tokens instead of several thousand.
 * @param o the grep output
 */
export function grepForModel(o: any): { type: 'text'; value: string } | { type: 'json'; value: any } {
    if (!o || !Array.isArray(o.matches)) return { type: 'json', value: o ?? null };
    const shown = o.matches.slice(0, GREP_MODEL_MATCHES);
    const out = [
        `${o.matches.length}${o.truncated ? '+' : ''} matches in ${o.files} files for /${o.pattern}/` +
            (shown.length < o.matches.length ? ` (first ${shown.length} shown)` : ''),
    ];
    let file = '';
    for (const m of shown) {
        if (m.path !== file) {
            file = m.path;
            out.push(file);
        }
        const text = String(m.text).trim();
        out.push(`  ${m.line}: ${text.length > GREP_LINE_CHARS ? text.slice(0, GREP_LINE_CHARS - 1) + '…' : text}`);
    }
    if (shown.length < o.matches.length || o.truncated)
        out.push('… more matches: narrow the pattern, or pass path / glob to search fewer files.');
    return { type: 'text', value: out.join('\n') };
}

/**
 * The file tool set for a project.
 * @param root the project folder (absolute)
 * @param onWrite ledger hook
 * @param readRoots folders read_file may also read (absolute paths only): the chat attachment store
 * @param guard a sub-agent's ownership check (.plans/forge-portal-builder.md §8.3): rel → refusal ('' = allowed),
 *   applied to every write, rename and delete after the sandbox's own refusals
 * @param warn a note for the model with a write's result ('' = none): the file's record changed on the instance since
 *   the last pull (sync.ts behindWarning), so the edit lands on an old version
 */
export function fileTools(
    root: string,
    onWrite: WriteHook = () => {},
    readRoots: string[] = [],
    guard?: (rel: string) => string,
    warn?: (rel: string) => string
): ToolSet {
    /** The write's note as an optional result field. */
    const warning = (rel: string) => {
        const w = warn?.(rel) || '';
        return w ? { warning: w } : {};
    };
    /** The sandbox's refusals, then the ownership guard. */
    const refusal = (rel: string) => writeRefusal(rel) || guard?.(rel) || '';
    /** Writes a file inside the root after the refusal checks, creating folders. */
    const write = (path: string, content: string) => {
        const { abs, rel } = resolveInRoot(root, path);
        const why = refusal(rel);
        if (why) throw new SandboxError(why);
        if (Buffer.byteLength(content) > MAX_WRITE_BYTES) throw new SandboxError(`${rel}: over 2 MB, refused`);
        const before = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content);
        const editId = onWrite(rel, before, content) || undefined;
        return { rel, before, editId };
    };

    return {
        read_file: tool({
            description:
                'Read a text file in the project. Returns its lines (up to 2000 per call; use offset/limit for more). Paths are relative to the project folder.',
            inputSchema: z.object({
                path: z.string().describe('path relative to the project folder'),
                offset: z.number().int().min(1).optional().describe('first line (1-based)'),
                limit: z.number().int().min(1).max(MAX_READ_LINES).optional(),
            }),
            execute: async ({ path, offset, limit }) => {
                const { abs, rel } = resolveReadable(root, path, readRoots);
                if (!existsSync(abs)) return { path: rel, error: 'not found' };
                const st = statSync(abs);
                if (st.isDirectory()) return { path: rel, error: 'is a folder (use list_dir)' };
                const buf = readFileSync(abs);
                if (isBinary(buf)) return { path: rel, binary: true, bytes: st.size };
                const lines = buf.toString('utf8').split('\n');
                const from = (offset || 1) - 1;
                const slice = lines.slice(from, from + (limit || MAX_READ_LINES));
                return {
                    path: rel,
                    totalLines: lines.length,
                    from: from + 1,
                    to: from + slice.length,
                    content: slice.join('\n'),
                };
            },
            toModelOutput: ({ output }: { output: any }) => readForModel(output),
        }),
        list_dir: tool({
            description: 'List a folder in the project (names, file or folder, sizes).',
            inputSchema: z.object({ path: z.string().default('.') }),
            execute: async ({ path }) => {
                const { abs, rel } = resolveInRoot(root, path);
                if (!existsSync(abs)) return { path: rel, error: 'not found' };
                const entries = readdirSync(abs, { withFileTypes: true })
                    .filter((e) => !(e.isDirectory() && (e.name === '.git' || e.name === '.forge')))
                    .map((e) => ({
                        name: e.name,
                        type: e.isDirectory() ? 'dir' : 'file',
                        ...(e.isFile() ? { bytes: statSync(join(abs, e.name)).size } : {}),
                    }))
                    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
                return { path: rel, entries };
            },
        }),
        glob: tool({
            description: 'Find files by glob pattern (e.g. "components/**/*.tsx"), relative to the project folder.',
            inputSchema: z.object({ pattern: z.string() }),
            execute: async ({ pattern }) => {
                const re = globToRegExp(pattern.replace(/^\.\//, ''));
                const files: string[] = [];
                for (const f of walk(root)) {
                    if (re.test(f)) files.push(f);
                    if (files.length >= MAX_RESULTS) break;
                }
                return { pattern, files: files.sort(), truncated: files.length >= MAX_RESULTS };
            },
        }),
        grep: tool({
            description:
                'Search file contents with a regular expression. Returns matching lines with paths and line numbers.',
            inputSchema: z.object({
                pattern: z.string(),
                path: z.string().optional().describe('folder to search in (default: the whole project)'),
                glob: z.string().optional().describe('only files matching this glob'),
                ignoreCase: z.boolean().optional(),
            }),
            execute: async ({ pattern, path, glob, ignoreCase }) => {
                let re: RegExp;
                try {
                    re = new RegExp(pattern, ignoreCase ? 'i' : '');
                } catch (e) {
                    return { error: `invalid pattern: ${(e as Error).message}` };
                }
                const only = glob ? globToRegExp(glob) : null;
                const matches: { path: string; line: number; text: string }[] = [];
                const files = new Set<string>();
                for (const f of walk(root, path || '.')) {
                    if (only && !only.test(f) && !only.test(f.split('/').pop()!)) continue;
                    const buf = readFileSync(join(root, f));
                    if (buf.length > MAX_WRITE_BYTES || isBinary(buf)) continue;
                    const lines = buf.toString('utf8').split('\n');
                    for (let i = 0; i < lines.length; i++) {
                        if (re.test(lines[i]!)) {
                            matches.push({ path: f, line: i + 1, text: lines[i]!.slice(0, 300) });
                            files.add(f);
                            if (matches.length >= MAX_RESULTS) break;
                        }
                    }
                    if (matches.length >= MAX_RESULTS) break;
                }
                return { pattern, matches, files: files.size, truncated: matches.length >= MAX_RESULTS };
            },
            toModelOutput: ({ output }: { output: any }) => grepForModel(output),
        }),
        write_file: tool({
            description: 'Create or overwrite a text file in the project with the full content given.',
            inputSchema: z.object({ path: z.string(), content: z.string() }),
            execute: async ({ path, content }) => {
                const { rel, before, editId } = write(path, content);
                return {
                    path: rel,
                    created: before === null,
                    editId,
                    ...lineStat(before, content),
                    ...warning(rel),
                };
            },
        }),
        edit_file: tool({
            description:
                'Edit a text file with exact replacements. Each oldText must match exactly once in the file (include surrounding lines to make it unique). All edits apply together or not at all.',
            inputSchema: z.object({
                path: z.string(),
                edits: z.array(z.object({ oldText: z.string().min(1), newText: z.string() })).min(1),
            }),
            execute: async ({ path, edits }) => {
                const { abs, rel } = resolveInRoot(root, path);
                if (!existsSync(abs)) return { path: rel, error: 'not found (use write_file to create it)' };
                const before = readFileSync(abs, 'utf8');
                let next = before;
                for (const [i, e] of edits.entries()) {
                    const count = next.split(e.oldText).length - 1;
                    if (count !== 1)
                        return {
                            path: rel,
                            error: `edit ${i + 1}: oldText ${count === 0 ? 'not found' : `matches ${count} times`} (0 changes made)`,
                        };
                    next = next.replace(e.oldText, () => e.newText);
                }
                const { editId } = write(path, next);
                return { path: rel, edits: edits.length, editId, ...lineStat(before, next), ...warning(rel) };
            },
        }),
        rename_path: tool({
            description: 'Rename or move a file or folder inside the project.',
            inputSchema: z.object({ from: z.string(), to: z.string() }),
            execute: async ({ from, to }) => {
                const a = resolveInRoot(root, from);
                const b = resolveInRoot(root, to);
                for (const r of [a.rel, b.rel]) {
                    const why = refusal(r);
                    if (why) throw new SandboxError(why);
                }
                if (!existsSync(a.abs)) return { error: `${a.rel} not found` };
                if (existsSync(b.abs)) return { error: `${b.rel} already exists` };
                mkdirSync(dirname(b.abs), { recursive: true });
                renameRetry(a.abs, b.abs);
                return { from: a.rel, to: b.rel };
            },
        }),
        delete_path: tool({
            description: 'Delete a file or folder in the project. Always asks the user first.',
            inputSchema: z.object({ path: z.string() }),
            // Decision 5 / §5.2: deletes are local-risky, so the user approves each one.
            needsApproval: true,
            execute: async ({ path }) => {
                const { abs, rel } = resolveInRoot(root, path);
                const why = refusal(rel);
                if (why) throw new SandboxError(why);
                if (!existsSync(abs)) return { path: rel, error: 'not found' };
                const isDir = statSync(abs).isDirectory();
                const before = isDir ? null : readFileSync(abs, 'utf8');
                rmSync(abs, { recursive: true });
                const editId = isDir ? undefined : onWrite(rel, before, null) || undefined;
                return { path: rel, deleted: true, folder: isDir, editId, ...(isDir ? {} : lineStat(before, null)) };
            },
        }),
    };
}
