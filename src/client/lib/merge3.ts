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
