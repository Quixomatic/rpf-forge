import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { InfoIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { AppModal, AppModalClose } from '@/components/app-modal';
import { Bone, LoadError, Loading, SkeletonTable } from '@/components/ui/loading';
import { Tip } from '@/components/ui/primitives';
import { fmtTokens, fmtUsd } from '@/components/chat/timeline';
import { UsageSpend } from '@/components/charts/usage-spend';
import type { SpendGrouping } from '@/lib/usage-spend';

/**
 * The Usage view (design §3.7, decision 10: no budgets), laid out like the reference app's usage page: a route modal
 * with a breadcrumb header and the metric / range controls; a big total with the chat count ("API estimate" where
 * prices are known); one row per connection with its share; a daily chart; totals (processed, cached, uncached,
 * output, cache savings); tokens by type; and the models and projects ranked. Money only where a price is known.
 */

type Metric = 'cost' | 'tokens';

/** Series colors for connections (the reference page's provider palette idea; ours are neutral hues). */
const COLORS = ['var(--primary)', '#d97757', '#4d9f8a', '#8c7bd1', '#5b9bbd', '#c2a14d', '#8b8b8b'];

/** A two- to four-way segmented control, as the reference header's selects read at a glance. */
function Segmented<T extends string | number>({
    value,
    options,
    onChange,
}: {
    value: T;
    options: { id: T; label: string }[];
    onChange: (v: T) => void;
}) {
    return (
        <div className="inline-flex rounded-md bg-accent p-0.5">
            {options.map((o) => (
                <button
                    key={String(o.id)}
                    onClick={() => onChange(o.id)}
                    className={cn(
                        'h-6 rounded px-2 text-xs',
                        value === o.id
                            ? 'bg-background font-medium text-foreground shadow-xs/5'
                            : 'text-muted-foreground hover:text-foreground'
                    )}
                >
                    {o.label}
                </button>
            ))}
        </div>
    );
}

/** One figure of the totals row. */
function Metric({ label, value }: { label: string; value: string }) {
    return (
        <div className="flex min-w-0 flex-col gap-0.5">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="text-base font-medium text-foreground tabular-nums">{value}</dd>
        </div>
    );
}

/** A share bar with its legend (segments of one whole). */
function ShareBar({
    label,
    segments,
    format,
}: {
    label: string;
    segments: { label: string; value: number; color: string }[];
    format: (n: number) => string;
}) {
    const total = segments.reduce((a, s) => a + s.value, 0) || 1;
    const shown = segments.filter((s) => s.value > 0);
    return (
        <div className="flex min-w-0 flex-col gap-2.5">
            <h3 className="text-sm font-medium text-foreground">{label}</h3>
            <div aria-hidden className="flex h-2 gap-0.5">
                {shown.map((s) => (
                    <div
                        key={s.label}
                        className="h-full min-w-1 rounded-xs first:rounded-l-full last:rounded-r-full"
                        style={{ width: `${(s.value / total) * 100}%`, backgroundColor: s.color }}
                    />
                ))}
            </div>
            <ul aria-label={label} className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                {shown.map((s) => (
                    <li key={s.label} className="flex items-center gap-1.5">
                        <span className="size-2 rounded-xs" style={{ backgroundColor: s.color }} />
                        <span className="text-muted-foreground">{s.label}</span>{' '}
                        <span className="text-foreground tabular-nums">{format(s.value)}</span>
                    </li>
                ))}
            </ul>
        </div>
    );
}

/**
 * The daily chart: one layered area per connection over the range (each starts at zero, as the reference chart
 * does), a y-axis column with three ticks, and a hover readout of the day.
 */
function DailyChart({
    days,
    series,
    metric,
}: {
    days: string[];
    series: { key: string; label: string; color: string; values: number[] }[];
    metric: Metric;
}) {
    const [hover, setHover] = React.useState<number | null>(null);
    const max = Math.max(1e-9, ...series.flatMap((s) => s.values));
    const fmt = metric === 'cost' ? fmtUsd : fmtTokens;
    const W = 600;
    const H = 200;
    const x = (i: number) => (days.length <= 1 ? W / 2 : (i / (days.length - 1)) * W);
    const y = (v: number) => H - (v / max) * (H - 8);
    return (
        <div className="flex flex-col gap-1">
            <div className="flex gap-2">
                <div aria-hidden className="relative h-56 w-14 shrink-0">
                    {[1, 0.5, 0].map((f) => (
                        <span
                            key={f}
                            className="absolute right-0 -translate-y-1/2 text-2xs text-muted-foreground tabular-nums"
                            style={{ top: `${(1 - f) * 100 * ((H - 8) / H) + (8 / H) * 100 * (1 - f === 0 ? 1 : 0)}%` }}
                        >
                            {fmt(max * f)}
                        </span>
                    ))}
                </div>
                <div
                    className="relative h-56 flex-1"
                    onMouseLeave={() => setHover(null)}
                    onMouseMove={(e) => {
                        const r = e.currentTarget.getBoundingClientRect();
                        const i = Math.round(((e.clientX - r.left) / r.width) * (days.length - 1));
                        setHover(Math.max(0, Math.min(days.length - 1, i)));
                    }}
                >
                    <svg
                        viewBox={`0 0 ${W} ${H}`}
                        preserveAspectRatio="none"
                        className="h-full w-full overflow-visible"
                    >
                        {[0, 0.5, 1].map((f) => (
                            <line
                                key={f}
                                x1={0}
                                x2={W}
                                y1={y(max * f)}
                                y2={y(max * f)}
                                className="text-border"
                                stroke="currentColor"
                                strokeDasharray={f ? '3 3' : undefined}
                                vectorEffect="non-scaling-stroke"
                            />
                        ))}
                        {series.map((s) => {
                            const pts = s.values.map((v, i) => `${x(i)},${y(v)}`).join(' ');
                            return (
                                <g key={s.key}>
                                    <polygon points={`0,${H} ${pts} ${W},${H}`} fill={s.color} opacity={0.12} />
                                    <polyline
                                        points={pts}
                                        fill="none"
                                        stroke={s.color}
                                        strokeWidth={1.5}
                                        vectorEffect="non-scaling-stroke"
                                    />
                                </g>
                            );
                        })}
                        {hover !== null && (
                            <line
                                x1={x(hover)}
                                x2={x(hover)}
                                y1={0}
                                y2={H}
                                stroke="currentColor"
                                className="text-foreground/40"
                                vectorEffect="non-scaling-stroke"
                            />
                        )}
                    </svg>
                    {hover !== null && (
                        <div
                            className="glass pointer-events-none absolute top-2 z-10 min-w-36 rounded-xl border border-border/50 px-2.5 py-2 text-xs shadow-lg"
                            style={{ left: `min(calc(${(x(hover) / W) * 100}% + 8px), calc(100% - 10rem))` }}
                        >
                            <div className="mb-1 text-muted-foreground">{days[hover]}</div>
                            {series.map((s) => (
                                <div key={s.key} className="flex items-center justify-between gap-3">
                                    <span className="flex items-center gap-1.5 text-muted-foreground">
                                        <span className="size-2 rounded-full" style={{ backgroundColor: s.color }} />
                                        {s.label}
                                    </span>
                                    <span className="text-foreground tabular-nums">{fmt(s.values[hover] || 0)}</span>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            </div>
            <div className="flex justify-between ps-16 text-2xs text-muted-foreground tabular-nums">
                <span>{days[0]}</span>
                <span>{days[days.length - 1]}</span>
            </div>
        </div>
    );
}

/** The days of a range as YYYY-MM-DD (oldest first); for "All", from the first day with usage. */
function dayList(rangeDays: number, firstDay?: string): string[] {
    const end = new Date();
    const start = rangeDays ? new Date(Date.now() - (rangeDays - 1) * 86400_000) : new Date(firstDay || end);
    const out: string[] = [];
    for (let d = new Date(start.toISOString().slice(0, 10)); d <= end; d = new Date(d.getTime() + 86400_000))
        out.push(d.toISOString().slice(0, 10));
    return out.length ? out : [end.toISOString().slice(0, 10)];
}

/** The view Usage was opened from: its breadcrumb's first step. */
export interface UsageParent {
    label: string;
    open: () => void;
}

/**
 * The Usage view. Its breadcrumb is T3 Code's (`apps/web/src/components/WorkspaceBreadcrumb.tsx` in
 * `usage/UsagePage.tsx`) and the Settings modal's own: "Settings / Usage" with Settings leading back when it was
 * opened from there, "Usage" alone when it was opened at the top level.
 * @param props.parent where it was opened from
 */
export function UsagePage({ parent }: { parent?: UsageParent } = {}) {
    const trpc = useTRPC();
    const [metric, setMetric] = React.useState<Metric>('cost');
    const [range, setRange] = React.useState(30);
    const q = useQuery(trpc.usage.report.queryOptions({ days: range }));
    // The spend chart's slices (the centerpiece): the same range, grouped as its toolbar picks. The previous grouping's
    // slices stay on screen while the next ones load (no placeholder for a regrouping).
    const [grouping, setGrouping] = React.useState<SpendGrouping>('connection');
    const slices = useQuery({
        ...trpc.usage.slices.queryOptions({ days: range, grouping }),
        placeholderData: (prev) => prev,
    });
    const r = q.data;
    const t = r?.totals;
    // Cost is money where a price is known plus the API-equivalent estimate of subscription turns (Claude's list-price
    // figure), so a subscription chat no longer reads $0.00; the "~" and the note say it's an estimate.
    const value = (x: { cost: number; apiEquivalent?: number; input: number; output: number }) =>
        metric === 'cost' ? x.cost + (x.apiEquivalent || 0) : x.input + x.output;
    const estimated = metric === 'cost' && !!t && t.apiEquivalent > 0;
    const fmtValue = (v: number, est = estimated) => (metric === 'cost' && est ? `~${fmtUsd(v)}` : fmt(v));
    const fmt = metric === 'cost' ? fmtUsd : fmtTokens;
    const conns = (r?.connections || []).map((c, i) => ({
        ...c,
        label: r?.connectionNames[c.key] || c.key,
        color: COLORS[i % COLORS.length]!,
    }));
    const days = dayList(range, r?.days[0]?.key);
    const series = conns.map((c) => ({
        key: c.key,
        label: c.label,
        color: c.color,
        values: days.map((d) => {
            const v = r?.connectionDays[`${c.key}|${d}`];
            return v ? value(v) : 0;
        }),
    }));
    const total = t ? value(t) : 0;
    const uncached = t ? t.input - t.cachedInput : 0;
    return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <header className="flex min-h-12 shrink-0 items-center gap-2 border-b ps-5 pe-2">
                <nav aria-label="Usage breadcrumb" className="flex min-w-0 items-center gap-2 text-sm font-medium">
                    {parent && (
                        <>
                            <button
                                type="button"
                                onClick={parent.open}
                                className="shrink-0 rounded-sm text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                                data-forge-usage-parent=""
                            >
                                {parent.label}
                            </button>
                            <span className="text-icon-muted" aria-hidden>
                                /
                            </span>
                        </>
                    )}
                    <span className="truncate" aria-current="page">
                        Usage
                    </span>
                </nav>
                <div className="ms-auto flex shrink-0 items-center gap-2">
                    <Segmented
                        value={metric}
                        onChange={setMetric}
                        options={[
                            { id: 'cost', label: 'Cost' },
                            { id: 'tokens', label: 'Tokens' },
                        ]}
                    />
                    <Segmented
                        value={range}
                        onChange={setRange}
                        options={[
                            { id: 7, label: '7 days' },
                            { id: 30, label: '30 days' },
                            { id: 90, label: '90 days' },
                            { id: 0, label: 'All' },
                        ]}
                    />
                    <AppModalClose />
                </div>
            </header>
            <div className="fade-top min-h-0 flex-1 overflow-y-auto">
                <div className="mx-auto flex max-w-6xl flex-col gap-6 px-5 pt-6 pb-12 sm:px-6">
                    {q.isLoading ? (
                        // The totals column and the chart, then the breakdown table.
                        <Loading label="Loading usage…" className="flex flex-col gap-6">
                            <div className="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
                                <div className="flex flex-col gap-4">
                                    {[0, 1, 2].map((i) => (
                                        <div key={i} className="flex flex-col gap-2">
                                            <Bone className="h-2 w-20" />
                                            <Bone className="h-5 w-28" strong />
                                        </div>
                                    ))}
                                </div>
                                <Bone className="h-48 w-full rounded-lg" />
                            </div>
                            <SkeletonTable columns={['30%', '18%', '14%', '14%', '12%']} rows={5} />
                        </Loading>
                    ) : q.error && !q.data ? (
                        <LoadError title="Couldn't load usage" error={q.error} onRetry={() => void q.refetch()} />
                    ) : !t || !t.calls ? (
                        <div className="space-y-2 py-12 text-center text-sm text-muted-foreground">
                            <p>No usage in this range yet.</p>
                            <p>
                                Each chat run, compaction and title is counted here, by project, model and connection.
                            </p>
                        </div>
                    ) : (
                        <>
                            {slices.data && slices.data.slices.length > 0 && (
                                <UsageSpend
                                    slices={slices.data.slices}
                                    hasPrevious={slices.data.hasPrevious}
                                    metric={metric}
                                    grouping={grouping}
                                    onGrouping={setGrouping}
                                    rangeLabel={range ? `Last ${range} days` : 'All time'}
                                    rangeDates={rangeDatesText(slices.data.slices[0]!.days)}
                                />
                            )}
                            <section className="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
                                <div className="flex min-w-0 flex-col gap-5">
                                    <div className="flex flex-col gap-1">
                                        <p className="text-4xl font-semibold text-foreground tabular-nums">
                                            {fmtValue(total)}
                                        </p>
                                        <p className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                                            <span>
                                                {t.chats} chat{t.chats === 1 ? '' : 's'} · {t.calls} call
                                                {t.calls === 1 ? '' : 's'}
                                                {metric === 'cost' && ' · API estimate'}
                                            </span>
                                            {estimated && (
                                                <Tip
                                                    label={`Includes ~${fmtUsd(t.apiEquivalent)} API-equivalent cost of subscription turns: what they would cost at API prices, not money spent. A stopped turn's share is estimated from its tokens.`}
                                                >
                                                    <InfoIcon
                                                        className="size-3"
                                                        aria-label="Subscription estimate details"
                                                    />
                                                </Tip>
                                            )}
                                            {metric === 'cost' && t.unpricedTokens > 0 && (
                                                <Tip
                                                    label={`Excludes ${fmtTokens(t.unpricedTokens)} tokens of models without a price (set prices in Settings › Providers and models).`}
                                                >
                                                    <InfoIcon className="size-3" aria-label="Unpriced usage details" />
                                                </Tip>
                                            )}
                                        </p>
                                    </div>
                                    {conns.map((c) => {
                                        const share = total ? value(c) / total : 0;
                                        return (
                                            <div key={c.key} className="flex flex-col gap-1">
                                                <dl className="flex items-baseline justify-between gap-4">
                                                    <dt className="flex min-w-0 items-center gap-2 text-sm text-foreground">
                                                        <span
                                                            aria-hidden
                                                            className="size-2 shrink-0 rounded-full"
                                                            style={{ backgroundColor: c.color }}
                                                        />
                                                        <span className="flex min-w-0 items-baseline gap-1.5">
                                                            <span className="truncate">{c.label}</span>
                                                            <span className="text-xs text-muted-foreground">
                                                                {c.chats} chat{c.chats === 1 ? '' : 's'}
                                                            </span>
                                                        </span>
                                                    </dt>
                                                    <dd className="text-sm text-foreground tabular-nums">
                                                        {fmtValue(value(c), c.apiEquivalent > 0)}
                                                    </dd>
                                                </dl>
                                                <div className="h-[3px] rounded-full bg-muted-foreground/20">
                                                    <div
                                                        className="h-full rounded-full"
                                                        style={{ width: `${share * 100}%`, backgroundColor: c.color }}
                                                    />
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                                <div className="flex min-w-0 flex-col gap-3">
                                    <h2 className="text-sm font-medium text-foreground">
                                        {metric === 'tokens' ? 'Daily processed tokens' : 'Daily cost'}
                                    </h2>
                                    <DailyChart days={days} series={series} metric={metric} />
                                </div>
                            </section>
                            <section className="flex flex-col gap-2">
                                <h2 className="text-sm font-medium text-foreground">Totals</h2>
                                <dl className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-5">
                                    <Metric label="Processed tokens" value={fmtTokens(t.input + t.output)} />
                                    <Metric label="Cached input" value={fmtTokens(t.cachedInput)} />
                                    <Metric label="Uncached input" value={fmtTokens(uncached)} />
                                    <Metric label="Output" value={fmtTokens(t.output)} />
                                    <Metric label="Reasoning" value={t.reasoning ? fmtTokens(t.reasoning) : '—'} />
                                </dl>
                            </section>
                            <section className="grid gap-x-12 gap-y-8 lg:grid-cols-2">
                                <ShareBar
                                    label="Tokens by type"
                                    format={fmtTokens}
                                    segments={[
                                        { label: 'Uncached input', value: uncached, color: COLORS[0]! },
                                        { label: 'Cached input', value: t.cachedInput, color: COLORS[2]! },
                                        { label: 'Output', value: t.output, color: COLORS[1]! },
                                    ]}
                                />
                                <ShareBar
                                    label={metric === 'cost' ? 'Cost by kind' : 'Tokens by kind'}
                                    format={(v) => fmtValue(v)}
                                    segments={(r?.kinds || []).map((k, i) => ({
                                        label:
                                            k.key === 'run'
                                                ? 'Chat runs'
                                                : k.key === 'compaction'
                                                  ? 'Compactions'
                                                  : k.key === 'caption'
                                                    ? 'Image descriptions'
                                                    : 'Titles',
                                        value: value(k),
                                        color: COLORS[(i + 3) % COLORS.length]!,
                                    }))}
                                />
                            </section>
                            <RankTable
                                title="Models"
                                rows={(r?.models || []).map((m) => ({
                                    ...m,
                                    name: m.model,
                                    sub: r?.connectionNames[m.connectionId] || m.connectionId,
                                }))}
                                metric={metric}
                            />
                            <RankTable
                                title="Projects"
                                rows={(r?.projects || []).map((p) => ({ ...p, sub: '' }))}
                                metric={metric}
                            />
                        </>
                    )}
                </div>
            </div>
        </div>
    );
}

/** A ranked table (models, projects): #, name with a share line, tokens, chats, and cost or tokens. */
function RankTable({
    title,
    rows,
    metric,
}: {
    title: string;
    rows: {
        key: string;
        name: string;
        sub: string;
        cost: number;
        apiEquivalent: number;
        input: number;
        output: number;
        chats: number;
        unpricedTokens: number;
    }[];
    metric: Metric;
}) {
    // Cost = priced money + the subscription turns' API-equivalent estimate (shown with "~").
    const money = (x: { cost: number; apiEquivalent: number }) => x.cost + (x.apiEquivalent || 0);
    const top = Math.max(1e-9, ...rows.map((x) => (metric === 'cost' ? money(x) : x.input + x.output)));
    return (
        <section className="flex flex-col gap-3">
            <h2 className="text-sm font-medium text-foreground">{title}</h2>
            <table className="w-full text-sm">
                <thead>
                    <tr className="border-b border-border text-right text-xs text-muted-foreground">
                        <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
                        <th className="w-full py-2 text-left font-normal">
                            {title === 'Models' ? 'Model' : 'Project'}
                        </th>
                        <th className="py-2 pl-6 font-normal">Tokens</th>
                        <th className="hidden py-2 pl-6 font-normal sm:table-cell">Chats</th>
                        <th className="py-2 pr-2 pl-6 font-normal">Cost</th>
                    </tr>
                </thead>
                <tbody>
                    {rows.map((x, i) => {
                        const v = metric === 'cost' ? money(x) : x.input + x.output;
                        return (
                            <tr
                                key={x.key}
                                className="border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50"
                            >
                                <td className="py-2.5 pr-3 pl-2 text-left text-xs">{i + 1}</td>
                                <td className="py-2.5 text-left whitespace-normal">
                                    <div className="flex items-baseline gap-1.5">
                                        <span className="text-foreground">{x.name}</span>
                                        {x.sub && <span className="text-xs">{x.sub}</span>}
                                    </div>
                                    <div aria-hidden className="mt-1.5 h-0.5 max-w-48">
                                        <div
                                            className="h-full rounded-full bg-primary/60"
                                            style={{ width: `${(v / top) * 100}%` }}
                                        />
                                    </div>
                                </td>
                                <td className="py-2.5 pl-6 text-foreground">{fmtTokens(x.input + x.output)}</td>
                                <td className="hidden py-2.5 pl-6 sm:table-cell">{x.chats}</td>
                                <td className="py-2.5 pr-2 pl-6 text-foreground">
                                    {x.apiEquivalent > 0 ? (
                                        <span title="Includes an API-equivalent estimate of subscription turns">
                                            ~{fmtUsd(money(x))}
                                        </span>
                                    ) : x.cost > 0 ? (
                                        fmtUsd(x.cost)
                                    ) : x.unpricedTokens ? (
                                        <span className="text-muted-foreground">no price</span>
                                    ) : (
                                        fmtUsd(0)
                                    )}
                                </td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </section>
    );
}

/** The Usage route modal (`?settings=usage`, also from the sidebar's chart button). */
/**
 * The range's dates for the chart's footer ("Nov 6 to Dec 5").
 * @param days the day series (YYYY-MM-DD, oldest first)
 */
function rangeDatesText(days: { key: string }[]): string {
    if (!days.length) return '';
    const f = (k: string) =>
        new Date(k + 'T00:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
    return days.length === 1 ? f(days[0]!.key) : `${f(days[0]!.key)} to ${f(days[days.length - 1]!.key)}`;
}

/**
 * Usage as its own view over the app.
 * @param props.onClose closes it
 * @param props.parent where it was opened from (Settings), for the breadcrumb's way back; none when top level
 */
export function UsageModal({ onClose, parent }: { onClose: () => void; parent?: UsageParent }) {
    return (
        <AppModal label="Usage" onClose={onClose}>
            <UsagePage parent={parent} />
        </AppModal>
    );
}
