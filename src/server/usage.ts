import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import bundled from './prices.json' with { type: 'json' };
import { projectDir, projectsRoot } from './paths.ts';
import type { ForgeSettings } from './settings.ts';

/**
 * Usage and cost (design §4.1, §10, decision 10: no budgets). Each run, compaction and title call appends one row to
 * `~/.rpforge/projects/<id>/usage.jsonl`; the Usage view and the composer's chat cost read them back. Money is shown
 * only when a price is known (the user's own price, else the bundled table); tokens are always shown. Claude
 * subscription rows carry the SDK's API-equivalent figure, never presented as money spent.
 */

/** USD per million tokens. */
export interface Price {
    input: number;
    cached?: number;
    output: number;
    source?: string;
}

/** Token counts of one call (input includes cached reads, as the AI SDK reports it). */
export interface Tokens {
    input: number;
    cachedInput: number;
    output: number;
    reasoning: number;
}

export interface UsageRow extends Tokens {
    at: string;
    projectId: string;
    chatId: string;
    /** The assistant message the run produced ('' for compactions and titles). */
    messageId: string;
    kind: 'run' | 'compaction' | 'title' | 'caption';
    connectionId: string;
    connectionKind: string;
    model: string;
    /** USD, or null when no price is known. */
    cost: number | null;
    /** Claude subscription: the SDK's API-equivalent cost (not money spent). */
    apiEquivalent?: number;
    /** A sub-agent's row (.plans/forge-portal-builder.md §8.2): the parent chat; `chatId` is the child's. */
    parentChatId?: string;
    /**
     * The tokens are already in the parent's row (a Claude sub-agent: the parent turn's result counts its children),
     * so totals skip it; the row says what the child used.
     */
    inParent?: boolean;
}

/**
 * The price of a model: the user's override (`<kind>:<model>` in Settings), else the bundled table.
 * @returns null when neither knows the model
 */
export function priceFor(settings: ForgeSettings, kind: string, model: string): Price | null {
    const key = `${kind}:${model}`;
    const own = settings.prices[key];
    if (own) return { ...own, source: 'set by you' };
    const b = (bundled as Record<string, unknown>)[key] as Price | undefined;
    return b && typeof b === 'object' ? b : null;
}

/**
 * The cost of a call in USD: uncached input, cached input (at the cached price, or the input price when the table has
 * none) and output (reasoning tokens are part of output).
 */
export function costOf(t: Tokens, p: Price | null): number | null {
    if (!p) return null;
    const cached = Math.min(t.cachedInput, t.input);
    return ((t.input - cached) * p.input + cached * (p.cached ?? p.input) + t.output * p.output) / 1e6;
}

/** Appends one usage row to the project's usage.jsonl. */
export function recordUsage(home: string, row: UsageRow): void {
    const dir = projectDir(home, row.projectId);
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'usage.jsonl'), JSON.stringify(row) + '\n', 'utf8');
}

/** Every usage row of one project (a bad line is skipped). */
export function readUsage(home: string, projectId: string): UsageRow[] {
    const f = join(projectDir(home, projectId), 'usage.jsonl');
    if (!existsSync(f)) return [];
    const out: UsageRow[] = [];
    for (const line of readFileSync(f, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
            out.push(JSON.parse(line));
        } catch {
            // A torn last line after a crash: skip it.
        }
    }
    return out;
}

/** Every usage row of every project. */
export function readAllUsage(home: string): UsageRow[] {
    const root = projectsRoot(home);
    if (!existsSync(root)) return [];
    const out: UsageRow[] = [];
    for (const name of readdirSync(root)) {
        if (name === 'index.json') continue;
        out.push(...readUsage(home, name));
    }
    return out;
}

/** Totals of a set of rows. `unpriced` counts tokens of rows without a price (the "API estimate excludes" note). */
export interface Totals extends Tokens {
    cost: number;
    apiEquivalent: number;
    calls: number;
    chats: number;
    unpricedTokens: number;
}

/** Sums rows. */
export function totals(rows: UsageRow[]): Totals {
    const t: Totals = {
        input: 0,
        cachedInput: 0,
        output: 0,
        reasoning: 0,
        cost: 0,
        apiEquivalent: 0,
        calls: rows.length,
        chats: new Set(rows.map((r) => `${r.projectId}/${r.chatId}`)).size,
        unpricedTokens: 0,
    };
    for (const r of rows) {
        // A Claude sub-agent's tokens are in its parent's row already.
        if (r.inParent) continue;
        t.input += r.input;
        t.cachedInput += r.cachedInput;
        t.output += r.output;
        t.reasoning += r.reasoning;
        // A subscription turn has no per-token price: its API estimate (the SDK's figure) stands in, as the reference
        // app's usage shows it, so it never counts as tokens waiting for a price.
        if (r.cost !== null) t.cost += r.cost;
        else if (!(r.apiEquivalent && r.apiEquivalent > 0)) t.unpricedTokens += r.input + r.output;
        t.apiEquivalent += r.apiEquivalent || 0;
    }
    return t;
}

/**
 * The Usage view's data: totals, per day, and broken down by project, model and connection, for rows since a time.
 * @param since ISO time (inclusive), or '' for all
 * @param names project id → display name
 */
export function usageReport(rows: UsageRow[], since: string, names: Record<string, string>) {
    const sel = since ? rows.filter((r) => r.at >= since) : rows;
    const group = (key: (r: UsageRow) => string) => {
        const m = new Map<string, UsageRow[]>();
        for (const r of sel) {
            const k = key(r);
            m.set(k, [...(m.get(k) || []), r]);
        }
        return [...m.entries()].map(([k, rs]) => ({ key: k, ...totals(rs) }));
    };
    // Ranked by money plus the subscription turns' API-equivalent estimate (the Usage view shows both as cost).
    const byCost = (a: Totals, b: Totals) =>
        b.cost + b.apiEquivalent - (a.cost + a.apiEquivalent) || b.input + b.output - (a.input + a.output);
    return {
        totals: totals(sel),
        days: group((r) => r.at.slice(0, 10)).sort((a, b) => a.key.localeCompare(b.key)),
        projects: group((r) => r.projectId)
            .map((g) => ({ ...g, name: names[g.key] || g.key }))
            .sort(byCost),
        models: group((r) => `${r.connectionId}:${r.model}`)
            .map((g) => {
                const r = sel.find((x) => `${x.connectionId}:${x.model}` === g.key)!;
                return { ...g, model: r.model, connectionId: r.connectionId, connectionKind: r.connectionKind };
            })
            .sort(byCost),
        connections: group((r) => r.connectionId).sort(byCost),
        /** Per connection and day (the chart's series): `<connection id>|<YYYY-MM-DD>` → value figures. */
        connectionDays: Object.fromEntries(
            group((r) => `${r.connectionId}|${r.at.slice(0, 10)}`).map((g) => [
                g.key,
                { cost: g.cost, apiEquivalent: g.apiEquivalent, input: g.input, output: g.output },
            ])
        ),
        kinds: group((r) => r.kind),
    };
}

/** One chat's totals (the composer's cost and the per-message figures). */
export function chatUsage(home: string, projectId: string, chatId: string) {
    const all = readUsage(home, projectId);
    const rows = all.filter((r) => r.chatId === chatId);
    // A parent's cost includes its sub-agents' runs (their rows carry its id).
    const children = all.filter((r) => r.parentChatId === chatId);
    return {
        totals: totals([...rows, ...children]),
        /** Per sub-agent chat: what each child used (tokens always; cost when known and not already in the parent). */
        children: Object.fromEntries(
            [...new Set(children.map((r) => r.chatId))].map((id) => {
                const rs = children.filter((r) => r.chatId === id);
                return [
                    id,
                    {
                        tokens: rs.reduce((n, r) => n + r.input + r.output, 0),
                        cost: rs.some((r) => r.cost !== null && !r.inParent)
                            ? rs.reduce((n, r) => n + (r.inParent ? 0 : r.cost || 0), 0)
                            : null,
                    },
                ];
            })
        ),
        messages: Object.fromEntries(
            rows.filter((r) => r.messageId).map((r) => [r.messageId, { cost: r.cost, tokens: r.input + r.output }])
        ),
    };
}

/** How the Usage chart groups the rows. */
export type UsageGrouping = 'connection' | 'model' | 'project' | 'chat';

/** The value figures of a set of rows (what the chart reads for cost or tokens). */
export interface UsageFigures {
    cost: number;
    apiEquivalent: number;
    input: number;
    cachedInput: number;
    output: number;
    calls: number;
}

/** One slice of the Usage chart: its totals, what it splits into (the side panel's list) and its days. */
export interface UsageSlice extends UsageFigures {
    key: string;
    label: string;
    /** What the slice splits into: chats of a project, projects of a model or connection, models of a chat. */
    parts: ({ key: string; label: string } & UsageFigures)[];
    /** Per day (YYYY-MM-DD, oldest first) over the range, zero-filled. */
    days: ({ key: string } & UsageFigures)[];
    /** The same slice in the previous period of equal length (zeros when it had none, or for all time). */
    prev: UsageFigures;
}

/**
 * The figures of rows (sub-agent rows counted in their parent are skipped, as in totals()).
 * @param rows the rows
 */
function figures(rows: UsageRow[]): UsageFigures {
    const t = totals(rows);
    return {
        cost: t.cost,
        apiEquivalent: t.apiEquivalent,
        input: t.input,
        cachedInput: t.cachedInput,
        output: t.output,
        calls: t.calls,
    };
}

/**
 * The Usage chart's slices for one grouping: the groups ranked by cost plus API estimate (then tokens), each with
 * its parts (up to `partLimit`, the rest summed as "Other") and its zero-filled day series.
 * @param rows the rows in range
 * @param grouping connection, model, project or chat
 * @param names labels: `project:<id>`, `chat:<projectId>/<chatId>`, `connection:<id>` → display name
 * @param dayKeys the range's days, oldest first (the series' x axis)
 * @param partLimit how many parts to list before "Other"
 * @param prevRows the rows of the previous period of equal length (each slice's `prev`)
 */
export function usageSlices(
    rows: UsageRow[],
    grouping: UsageGrouping,
    names: Record<string, string>,
    dayKeys: string[],
    partLimit = 6,
    prevRows: UsageRow[] = []
): UsageSlice[] {
    const keyOf: Record<UsageGrouping, (r: UsageRow) => string> = {
        connection: (r) => r.connectionId,
        model: (r) => `${r.connectionId}:${r.model}`,
        project: (r) => r.projectId,
        chat: (r) => `${r.projectId}/${r.parentChatId || r.chatId}`,
    };
    // What a slice splits into: a project into its chats, a chat into its models, a connection or model into projects.
    const partOf: Record<UsageGrouping, (r: UsageRow) => string> = {
        connection: (r) => `project:${r.projectId}`,
        model: (r) => `project:${r.projectId}`,
        project: (r) => `chat:${r.projectId}/${r.parentChatId || r.chatId}`,
        chat: (r) => `model:${r.model}`,
    };
    const labelOf = (grouping: UsageGrouping, key: string, sample: UsageRow): string => {
        if (grouping === 'connection') return names[`connection:${key}`] || key;
        if (grouping === 'model') return sample.model;
        if (grouping === 'project') return names[`project:${key}`] || key;
        return names[`chat:${key}`] || 'Untitled chat';
    };
    const partLabel = (key: string): string => {
        if (key.startsWith('model:')) return key.slice(6);
        return names[key] || (key.startsWith('chat:') ? 'Untitled chat' : key.replace(/^project:/, ''));
    };
    const rank = (a: UsageFigures, b: UsageFigures) =>
        b.cost + b.apiEquivalent - (a.cost + a.apiEquivalent) || b.input + b.output - (a.input + a.output);
    const by = new Map<string, UsageRow[]>();
    for (const r of rows) {
        const k = keyOf[grouping](r);
        const list = by.get(k);
        if (list) list.push(r);
        else by.set(k, [r]);
    }
    const prevBy = new Map<string, UsageRow[]>();
    for (const r of prevRows) {
        const k = keyOf[grouping](r);
        const list = prevBy.get(k);
        if (list) list.push(r);
        else prevBy.set(k, [r]);
    }
    const slices: UsageSlice[] = [];
    for (const [key, rs] of by) {
        const parts = new Map<string, UsageRow[]>();
        const days = new Map<string, UsageRow[]>();
        for (const r of rs) {
            const p = partOf[grouping](r);
            (parts.get(p) || parts.set(p, []).get(p)!).push(r);
            const d = r.at.slice(0, 10);
            (days.get(d) || days.set(d, []).get(d)!).push(r);
        }
        const ranked = [...parts.entries()]
            .map(([k, prs]) => ({ key: k, label: partLabel(k), ...figures(prs) }))
            .sort(rank);
        const shown = ranked.slice(0, partLimit);
        const rest = ranked.slice(partLimit);
        if (rest.length) {
            const other = figures(rest.flatMap((x) => parts.get(x.key)!));
            shown.push({ key: 'other', label: `Other (${rest.length})`, ...other });
        }
        slices.push({
            key,
            label: labelOf(grouping, key, rs[0]!),
            ...figures(rs),
            parts: shown,
            days: dayKeys.map((d) => ({ key: d, ...figures(days.get(d) || []) })),
            prev: figures(prevBy.get(key) || []),
        });
    }
    return slices.sort(rank);
}

/**
 * The days of a range, oldest first: the last `days` days up to `now`, or (for all time, days = 0) from the first
 * row's day.
 * @param days the range in days (0: all)
 * @param rows the rows (their first day starts an all-time range)
 * @param now today
 */
export function rangeDays(days: number, rows: UsageRow[], now: Date = new Date()): string[] {
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    let start: Date;
    if (days > 0) start = new Date(end.getTime() - (days - 1) * 86400_000);
    else {
        const first = rows.reduce((m, r) => (r.at < m ? r.at : m), end.toISOString());
        start = new Date(first.slice(0, 10) + 'T00:00:00Z');
    }
    const out: string[] = [];
    for (let t = start.getTime(); t <= end.getTime() && out.length < 3660; t += 86400_000)
        out.push(new Date(t).toISOString().slice(0, 10));
    return out;
}
