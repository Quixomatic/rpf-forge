import { readFileSync, statSync } from 'node:fs';
import { resolveInRoot } from './sandbox.ts';

/** Instruction files a project may carry for agents, read in this order. */
const NOTE_FILES = ['AGENTS.md', 'CLAUDE.md'];

/** The most characters of one file, imports included: a huge notes file would crowd out the conversation. */
export const NOTES_LIMIT = 24_000;

/** The largest notes file read at all. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** A line that is only an import: `@docs/style.md`. */
const IMPORT = /^\s*@(\S+)\s*$/;

/** A notes file that resolves inside the project, as `{ abs, text }`, or null (missing, outside, a folder, binary). */
function read(root: string, path: string): { abs: string; text: string } | null {
    try {
        const { abs } = resolveInRoot(root, path);
        const st = statSync(abs);
        // Far over the limit in any encoding: an import stays a line, without reading the file.
        if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
        const text = readFileSync(abs, 'utf8')
            .replace(/^\uFEFF/, '')
            .replace(/\r\n/g, '\n');
        return text.includes('\0') ? null : { abs, text: text.trim() };
    } catch {
        return null;
    }
}

/**
 * The project's instructions for agents: AGENTS.md, then CLAUDE.md unless it says the same (many projects keep one as
 * a copy of the other, a link to it, or a one-line `@AGENTS.md`). Import lines are replaced by the files they name, one
 * level deep; a path that isn't a file inside the project, or no longer fits the limit, stays as written so the agent
 * can open it.
 * @param root the project folder
 * @returns the files to show, with their text
 */
export function projectNotes(root: string): { file: string; text: string }[] {
    const notes = NOTE_FILES.flatMap((file) => {
        const hit = read(root, file);
        return hit?.text ? [{ file, ...hit }] : [];
    });
    /** Files already in the prompt, so nothing is shown twice. */
    const shown = new Set(notes.map((n) => n.abs));
    const out: { file: string; text: string }[] = [];
    for (const note of notes) {
        // Compared as written: a copy stays a copy whatever its imports turn into.
        if (notes.slice(0, notes.indexOf(note)).some((n) => n.text === note.text)) continue;
        let size = note.text.length;
        let fence = false;
        const lines: string[] = [];
        for (const line of note.text.split('\n')) {
            if (/^\s*(?:```|~~~)/.test(line)) fence = !fence;
            const path = fence ? undefined : IMPORT.exec(line)?.[1];
            const hit = path ? read(root, path) : null;
            if (hit && shown.has(hit.abs)) continue;
            if (!hit || size + hit.text.length > NOTES_LIMIT) {
                lines.push(line);
                continue;
            }
            shown.add(hit.abs);
            size += hit.text.length;
            lines.push(hit.text);
        }
        const text = lines.join('\n').trim();
        if (text) out.push({ file: note.file, text: text.slice(0, NOTES_LIMIT) });
    }
    return out;
}
