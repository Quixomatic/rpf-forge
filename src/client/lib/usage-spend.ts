/**
 * The Usage chart's math (components/charts/usage-spend.tsx, ported from React Portal's chart-gallery "Cloud spend"
 * block): the value of a slice for the metric, the slices' wedges (each wedge's width is its share, laid clockwise
 * from 12 o'clock with a small gap; its length is this period against the previous one, the dashed ring), the rotation that turns a picked wedge to face the side panel by the shortest way
 * round, a slice's trend over the range, and the formatting. Pure, so it is unit-tested.
 */

/** Cost (money plus the API-equivalent estimate of subscription turns) or tokens (in plus out). */
export type SpendMetric = 'cost' | 'tokens';

/** How the rows are grouped (usage.slices). */
export type SpendGrouping = 'connection' | 'model' | 'project' | 'chat';

/** The figures the server sends per slice, part and day. */
export interface SpendFigures {
    cost: number;
    apiEquivalent: number;
    input: number;
    cachedInput: number;
    output: number;
    calls: number;
}

/** One slice as usage.slices sends it. */
export interface SpendSliceInput extends SpendFigures {
    key: string;
    label: string;
    parts: ({ key: string; label: string } & SpendFigures)[];
    days: ({ key: string } & SpendFigures)[];
    /** The same slice in the previous period of equal length (absent or zeros: none). */
    prev?: SpendFigures;
}

/** A slice laid out as a wedge. */
export interface SpendWedge extends SpendSliceInput {
    /** Its series key (`s0`, `s1`…: the --color-<key> variable). */
    id: string;
    /** Palette name for its color. */
    color: string;
    value: number;
    /** Its share of the total, 0..1. */
    share: number;
    /** The previous period's value. */
    prevValue: number;
    /** This period ÷ the previous one (1 = the dashed ring); null when the slice is new (nothing before). */
    use: number | null;
    /** above: past the ring; below: inside it; new: nothing in the previous period. */
    status: 'above' | 'below' | 'new';
    /** Start, end and middle angle in degrees, clockwise from 12 o'clock. */
    a0: number;
    a1: number;
    mid: number;
}

/** The wedge colors in order (Tailwind palette names; the chart's series()). */
export const SPEND_COLORS = [
    'indigo-500',
    'teal-500',
    'sky-500',
    'pink-500',
    'amber-500',
    'violet-500',
    'emerald-500',
    'orange-500',
];

/** Gap at each side of a wedge, in degrees (the original's PAD). */
export const WEDGE_PAD = 0.7;

/** How many slices get their own wedge; the rest are summed as "Other". */
export const MAX_WEDGES = SPEND_COLORS.length;

/**
 * A figure's value for the metric.
 * @param f the figures
 * @param metric cost or tokens
 */
export function spendValue(f: SpendFigures, metric: SpendMetric): number {
    return metric === 'cost' ? f.cost + (f.apiEquivalent || 0) : f.input + f.output;
}

/**
 * A share as a whole percent of a total (0 when the total is 0).
 * @param v the part
 * @param total the whole
 */
export function shareOf(v: number, total: number): number {
    return total > 0 ? v / total : 0;
}

/**
 * Sums figures (for "Other").
 * @param list the figures
 */
function sumFigures(list: SpendFigures[]): SpendFigures {
    const out: SpendFigures = { cost: 0, apiEquivalent: 0, input: 0, cachedInput: 0, output: 0, calls: 0 };
    for (const f of list) {
        out.cost += f.cost;
        out.apiEquivalent += f.apiEquivalent || 0;
        out.input += f.input;
        out.cachedInput += f.cachedInput;
        out.output += f.output;
        out.calls += f.calls;
    }
    return out;
}

/**
 * The wedges: slices with a value, largest first (the server's order), the ones past MAX_WEDGES summed as "Other";
 * each wedge's span is its share of 360 degrees, laid clockwise from 12 o'clock, with WEDGE_PAD at each side.
 * @param slices the slices
 * @param metric cost or tokens
 * @returns the wedges and the total
 */
export function spendSlices(slices: SpendSliceInput[], metric: SpendMetric): { wedges: SpendWedge[]; total: number } {
    let list = slices.filter((s) => spendValue(s, metric) > 0);
    list = [...list].sort((a, b) => spendValue(b, metric) - spendValue(a, metric));
    if (list.length > MAX_WEDGES) {
        const head = list.slice(0, MAX_WEDGES - 1);
        const rest = list.slice(MAX_WEDGES - 1);
        const days = (rest[0]?.days || []).map((d, i) => ({
            key: d.key,
            ...sumFigures(rest.map((r) => r.days[i] || d)),
        }));
        const other: SpendSliceInput = {
            key: '__other',
            label: `Other (${rest.length})`,
            ...sumFigures(rest),
            parts: rest.map((r) => ({ key: r.key, label: r.label, ...sumFigures([r]) })),
            days,
            prev: sumFigures(rest.map((r) => r.prev || sumFigures([]))),
        };
        list = [...head, other];
    }
    const total = list.reduce((a, s) => a + spendValue(s, metric), 0);
    let angle = 0;
    const wedges = list.map((s, i) => {
        const value = spendValue(s, metric);
        const share = shareOf(value, total);
        const prevValue = s.prev ? spendValue(s.prev, metric) : 0;
        const use = vsPrevious(value, prevValue);
        const span = share * 360;
        const a0 = angle + WEDGE_PAD;
        const a1 = angle + span - WEDGE_PAD;
        angle += span;
        return {
            ...s,
            id: `s${i}`,
            color: SPEND_COLORS[i % SPEND_COLORS.length]!,
            value,
            share,
            prevValue,
            use,
            status: use === null ? ('new' as const) : use > 1 ? ('above' as const) : ('below' as const),
            a0,
            a1,
            mid: (a0 + a1) / 2,
        };
    });
    return { wedges, total };
}

/**
 * This period against the previous one: the ratio (1 = the same; the chart's dashed ring), or null when the previous
 * period had nothing (a new slice: never a division by zero).
 * @param value this period's value
 * @param prev the previous period's value
 */
export function vsPrevious(value: number, prev: number): number | null {
    return prev > 0 ? value / prev : null;
}

/**
 * The change against the previous period in words: "+32%", "−8%", "new".
 * @param use the ratio (vsPrevious)
 */
export function changeText(use: number | null): string {
    if (use === null) return 'new';
    const pct = Math.round((use - 1) * 100);
    return `${pct > 0 ? '+' : pct < 0 ? '−' : '±'}${Math.abs(pct)}%`;
}

/**
 * The rotation (degrees) that turns a wedge's middle to face the side panel at 3 o'clock (90°), by the shortest way
 * round: always in (-180, 180].
 * @param mid the wedge's middle angle
 */
export function faceRotation(mid: number): number {
    let rotation = 90 - mid;
    while (rotation > 180) rotation -= 360;
    while (rotation <= -180) rotation += 360;
    return rotation;
}

/**
 * A slice's trend over the range: the day values, and the change of the second half against the first (null when
 * the first half has nothing to compare with).
 * @param days the day series
 * @param metric cost or tokens
 */
export function sliceTrend(days: SpendFigures[], metric: SpendMetric): { values: number[]; change: number | null } {
    const values = days.map((d) => spendValue(d, metric));
    const half = Math.floor(values.length / 2);
    const first = values.slice(0, half).reduce((a, v) => a + v, 0);
    const second = values.slice(values.length - half).reduce((a, v) => a + v, 0);
    return { values, change: half && first > 0 ? ((second - first) / first) * 100 : null };
}

/**
 * A value as Usage shows it: "$1.24" (with "~" when part of it is an API-equivalent estimate), or "1.2M" tokens.
 * @param v the value
 * @param metric cost or tokens
 * @param estimated part of the cost is an estimate
 */
export function formatSpend(v: number, metric: SpendMetric, estimated = false): string {
    if (metric === 'tokens') {
        const a = Math.abs(v);
        if (a >= 1e9) return `${(v / 1e9).toFixed(1).replace(/\.0$/, '')}B`;
        if (a >= 1e6) return `${(v / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
        if (a >= 1e3) return `${(v / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
        return String(Math.round(v));
    }
    const s = v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v > 0 ? v.toFixed(v < 0.01 ? 4 : 3) : '0.00';
    return `${estimated ? '~' : ''}$${s}`;
}
