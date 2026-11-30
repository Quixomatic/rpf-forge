import { diffArrays } from 'diff';

/**
 * A line-based three-way merge (diff3) for a file tab whose file changed on disk while the user was editing it: the
 * version the user started from (base), the user's text (mine) and the file now (theirs). Changes that touch
 * different lines are combined; lines both sides changed differently are a conflict, written with git's markers when
 * the caller asks for them. Adjacent changes count as a conflict (as in git), so a merge never guesses an order.
 */

/** One change of a side against the base: base lines [start, end) become `lines`. */
interface Region {
    start: number;
    end: number;
    lines: string[];
}

/** The result: the merged text and how many hunks conflict (0: clean). */
export interface MergeResult {
    text: string;
    conflicts: number;
}

/**
 * The changes that turn base into other, as regions over base's lines (a removal and the addition after it are one
 * region; a pure insertion has start === end).
 * @param base the base lines
 * @param other the other side's lines
 */
function regions(base: string[], other: string[]): Region[] {
    const out: Region[] = [];
    let at = 0;
    let open: Region | null = null;
    for (const c of diffArrays(base, other)) {
        if (!c.added && !c.removed) {
            if (open) out.push(open);
            open = null;
            at += c.count ?? c.value.length;
            continue;
        }
        if (!open) open = { start: at, end: at, lines: [] };
        if (c.removed) {
            at += c.count ?? c.value.length;
            open.end = at;
        } else open.lines.push(...c.value);
    }
    if (open) out.push(open);
    return out;
}

/**
 * A side's text for base lines [lo, hi) with its regions (all inside that range) applied.
 * @param base the base lines
 * @param lo the range start
 * @param hi the range end
 * @param rs the side's regions in the range, in order
 */
function applyIn(base: string[], lo: number, hi: number, rs: Region[]): string[] {
    const out: string[] = [];
    let at = lo;
    for (const r of rs) {
        out.push(...base.slice(at, r.start), ...r.lines);
        at = r.end;
    }
    out.push(...base.slice(at, hi));
    return out;
}

/** Whether two line lists are equal. */
const same = (a: string[], b: string[]) => a.length === b.length && a.every((l, i) => l === b[i]);

/**
 * Merges mine and theirs over base.
 * @param base the text both sides started from
 * @param mine the user's text
 * @param theirs the file's text now
 * @param labels the conflict markers' names (default "yours" / "on disk")
 * @returns the merged text (with conflict markers around each conflicting hunk) and the number of conflicts
 */
export function merge3(
    base: string,
    mine: string,
    theirs: string,
    labels: { mine: string; theirs: string } = { mine: 'yours', theirs: 'on disk' }
): MergeResult {
    if (mine === theirs) return { text: mine, conflicts: 0 };
    if (base === mine) return { text: theirs, conflicts: 0 };
    if (base === theirs) return { text: mine, conflicts: 0 };
    const b = base.split('\n');
    const a = regions(b, mine.split('\n'));
    const t = regions(b, theirs.split('\n'));
    const out: string[] = [];
    let conflicts = 0;
    let at = 0;
    let i = 0;
    let j = 0;
    while (i < a.length || j < t.length) {
        // Start a hunk with the earliest region, then pull in every region of either side that touches it.
        const first = j >= t.length || (i < a.length && a[i]!.start <= t[j]!.start) ? a[i]! : t[j]!;
        let lo = first.start;
        let hi = first.end;
        const mineIn: Region[] = [];
        const theirsIn: Region[] = [];
        let grew = true;
        while (grew) {
            grew = false;
            while (i < a.length && a[i]!.start <= hi && a[i]!.end >= lo) {
                mineIn.push(a[i]!);
                lo = Math.min(lo, a[i]!.start);
                hi = Math.max(hi, a[i]!.end);
                i++;
                grew = true;
            }
            while (j < t.length && t[j]!.start <= hi && t[j]!.end >= lo) {
                theirsIn.push(t[j]!);
                lo = Math.min(lo, t[j]!.start);
                hi = Math.max(hi, t[j]!.end);
                j++;
                grew = true;
            }
        }
        out.push(...b.slice(at, lo));
        const m = applyIn(b, lo, hi, mineIn);
        const th = applyIn(b, lo, hi, theirsIn);
        if (!theirsIn.length || same(m, th)) out.push(...m);
        else if (!mineIn.length) out.push(...th);
        else {
            conflicts++;
            out.push(`<<<<<<< ${labels.mine}`, ...m, '=======', ...th, `>>>>>>> ${labels.theirs}`);
        }
        at = hi;
    }
    out.push(...b.slice(at));
    return { text: out.join('\n'), conflicts };
}

/** One replacement in a text: old text offsets [start, end) become `text`. */
export interface OffsetEdit {
    start: number;
    end: number;
    text: string;
}

/**
 * Splits a text into lines that keep their line break, so joining them gives the text back exactly.
 * @param text the text
 */
const piecesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/**
 * The line-level replacements that turn one text into another, as offsets into the first. An editor applies them in
 * place of reloading the whole text, so its caret and selections stay on their lines (a file merged with a change
 * on disk keeps the caret where the user is typing, not at the end of the file).
 * @param from the text the editor shows
 * @param to the text it should show
 * @returns the edits in order, none overlapping (empty when the texts are equal)
 */
export function lineEdits(from: string, to: string): OffsetEdit[] {
    if (from === to) return [];
    const out: OffsetEdit[] = [];
    let at = 0;
    let open: OffsetEdit | null = null;
    for (const c of diffArrays(piecesOf(from), piecesOf(to))) {
        const len = c.value.reduce((n, p) => n + p.length, 0);
        if (!c.added && !c.removed) {
            if (open) out.push(open);
            open = null;
            at += len;
            continue;
        }
        if (!open) open = { start: at, end: at, text: '' };
        if (c.removed) {
            at += len;
            open.end = at;
        } else open.text += c.value.join('');
    }
    if (open) out.push(open);
    return out;
}

/**
 * Applies offset edits (as lineEdits returns them) to a text.
 * @param text the old text
 * @param edits the edits, in order
 */
export function applyOffsetEdits(text: string, edits: readonly OffsetEdit[]): string {
    let out = '';
    let at = 0;
    for (const e of edits) {
        out += text.slice(at, e.start) + e.text;
        at = e.end;
    }
    return out + text.slice(at);
}

/**
 * Where an offset of the old text lands after the edits (an offset inside a replaced range moves to its end), the
 * way an editor carries a caret through them.
 * @param offset the offset in the old text
 * @param edits the edits, in order
 */
export function mapOffset(offset: number, edits: readonly OffsetEdit[]): number {
    let shift = 0;
    for (const e of edits) {
        // Edits after the offset (an insertion right at it included) don't move it.
        if (e.start > offset || (e.start === offset && e.end === offset)) break;
        if (offset < e.end) return e.start + shift + e.text.length;
        shift += e.text.length - (e.end - e.start);
    }
    return offset + shift;
}
