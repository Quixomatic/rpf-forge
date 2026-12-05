import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Menu as M } from '@base-ui/react/menu';
import {
    ChartPieIcon,
    HistoryIcon,
    ChevronLeftIcon,
    ChevronRightIcon,
    CoinsIcon,
    RotateCcwIcon,
    Settings2Icon,
    TableIcon,
    TextIcon,
    TrendingDownIcon,
    TrendingUpIcon,
} from 'lucide-react';
import { ChartFigure, ChartDataTable, prefersReducedMotion } from './chart';
import {
    Frame,
    FrameHeader,
    FrameTitle,
    FrameDescription,
    FramePanel,
    FrameFooter,
    ToolbarGroup,
    ToolbarSelect,
    ChartMoreMenu,
} from './chart-frame';
import { Button } from '../ui/button';
import { MenuContent, MenuGroup, MenuLabel, MenuRoot, MenuTrigger } from '../ui/primitives';
import { series, SeriesScope, useMotion, EASE_OUT } from './chart-kit';
import {
    changeText,
    faceRotation,
    formatSpend,
    shareOf,
    sliceTrend,
    spendSlices,
    spendValue,
    type SpendGrouping,
    type SpendMetric,
    type SpendSliceInput,
} from '@/lib/usage-spend';

/**
 * Forge's Usage chart: React Portal's chart-gallery "Cloud spend" block, copied from react-portal
 * scripts/seed/components/@charts/cloud-spend/main.tsx and kept as it is: the SVG rose, the wedge that turns to face
 * the side panel, the panel's slide, the frame, toolbar, footer and the data-table view. What changed for Forge:
 * - the data: Forge's usage (cost or tokens by provider, model, project or chat, from usage.slices) instead of the
 *   sample categories, and the period select became the grouping select (the Usage view picks the range);
 * - no budgets (Forge's design, decision 10): the dashed ring is the previous period of equal length instead. A
 *   wedge's width is its share of this period; its length is this period ÷ the same slice's previous period, so inside
 *   the ring means less than last time and past it more, with the gallery's overspend band past the ring. A slice new
 *   this period runs full length with a "New" label. The at-risk arc is gone (a rolling range has no time left to
 *   warn about). For all time there is no previous period: wedges run full length and show their shares;
 * - the side panel shows the slice's tokens in and out, its cost or API-equivalent estimate, its trend over the range
 *   and what it splits into (the chats of a project, the projects of a model or provider, the models of a chat);
 * - imports: Forge's copies of the kit pieces (./chart, ./chart-frame, ./chart-kit), lucide icons for the kit's
 *   Icon, Forge's Base UI menu for the kit's dropdown menu. The math and the slices are in lib/usage-spend.ts.
 */

export type UsageSpendProps = {
    title?: string;
    /** The slices of the current grouping (usage.slices). */
    slices: SpendSliceInput[];
    metric: SpendMetric;
    grouping: SpendGrouping;
    onGrouping: (g: SpendGrouping) => void;
    /** The previous period exists (a range of n days; not for all time). */
    hasPrevious: boolean;
    /** The range in words ("Last 30 days") and its dates (the footer). */
    rangeLabel: string;
    rangeDates: string;
    className?: string;
};

type Sort = 'value' | 'previous' | 'tokens' | 'name';

/** The grouping select's options. */
const GROUPINGS: { value: SpendGrouping; label: string }[] = [
    { value: 'connection', label: 'By provider' },
    { value: 'model', label: 'By model' },
    { value: 'project', label: 'By project' },
    { value: 'chat', label: 'By chat' },
];

const C = 200;
const R_IN = 80;
const R_BUDGET = 150;
const BAND_IN = 153;
const BAND_MAX = 164;
const CORNER = 5;
const TEXT_TRIM = '[text-box:trim-both_cap_alphabetic]';
const TINY_BADGE =
    'relative inline-flex h-4.5 min-w-4.5 w-fit shrink-0 items-center justify-center gap-1 rounded-sm border px-1 py-0.25 text-[0.625rem] leading-none font-medium whitespace-nowrap';
const NEW_BADGE =
    'border-primary/15 bg-primary/10 text-primary dark:border-primary/25 dark:bg-primary/15 dark:text-primary';
const SERVICE_SHADES = [86, 70, 56, 44, 34, 26];

const r2 = (v: number) => Math.round(v * 100) / 100;
function pt(r: number, a: number): [number, number] {
    const t = (a * Math.PI) / 180;
    return [r2(C + r * Math.sin(t)), r2(C - r * Math.cos(t))];
}

/** Annular sector from angle a0 to a1 (degrees clockwise from 12 o'clock) with rounded corners. */
function sector(rIn: number, rOut: number, a0: number, a1: number, corner = CORNER): string {
    if (a1 <= a0 || rOut <= rIn) return '';
    const c = Math.max(0, Math.min(corner, (rOut - rIn) / 2));
    const deg = (x: number) => (x * 180) / Math.PI;
    const tO = deg(Math.asin(c / (rOut - c)));
    const tI = deg(Math.asin(c / (rIn + c)));
    const dO = Math.sqrt((rOut - c) * (rOut - c) - c * c);
    const dI = Math.sqrt((rIn + c) * (rIn + c) - c * c);
    const p = (x: [number, number]) => `${x[0]} ${x[1]}`;
    const largeO = a1 - a0 - 2 * tO > 180 ? 1 : 0;
    const largeI = a1 - a0 - 2 * tI > 180 ? 1 : 0;
    return [
        `M ${p(pt(dI, a0))}`,
        `L ${p(pt(dO, a0))}`,
        `A ${c} ${c} 0 0 1 ${p(pt(rOut, a0 + tO))}`,
        `A ${rOut} ${rOut} 0 ${largeO} 1 ${p(pt(rOut, a1 - tO))}`,
        `A ${c} ${c} 0 0 1 ${p(pt(dO, a1))}`,
        `L ${p(pt(dI, a1))}`,
        `A ${c} ${c} 0 0 1 ${p(pt(rIn, a1 - tI))}`,
        `A ${rIn} ${rIn} 0 ${largeI} 0 ${p(pt(rIn, a0 + tI))}`,
        `A ${c} ${c} 0 0 1 ${p(pt(dI, a0))}`,
        'Z',
    ].join(' ');
}

/** A path of the day series (the side panel's trend line): the values scaled into a w x h box. */
function sparkPath(values: number[], w: number, h: number): string {
    if (values.length < 2) return '';
    const max = Math.max(...values) || 1;
    return values
        .map((v, i) => `${i ? 'L' : 'M'} ${r2((i / (values.length - 1)) * w)} ${r2(h - (v / max) * (h - 2) - 1)}`)
        .join(' ');
}

export function UsageSpend({
    title = 'Spend',
    slices: input,
    metric,
    grouping,
    onGrouping,
    hasPrevious,
    rangeLabel,
    rangeDates,
    className,
}: UsageSpendProps) {
    const [sort, setSort] = useState<Sort>('value');
    const [hover, setHover] = useState<string | null>(null);
    const [hoverService, setHoverService] = useState<number | null>(null);
    const [drill, setDrill] = useState<string | null>(null);
    const [view, setView] = useState<'chart' | 'table'>('chart');
    const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
    const panelRef = useRef<HTMLDivElement>(null);
    const lastDrill = useRef<string | null>(null);
    const Motion = useMotion();

    const { wedges, total } = useMemo(() => spendSlices(input, metric), [input, metric]);
    // The gallery's radial math, unchanged: the fill out to rUse (the ring at R_BUDGET is 100%, here the previous
    // period), the band past the ring out to bandOut, and the label just outside. A new slice (or all time) runs full.
    const cats = useMemo(
        () =>
            wedges.map((c) => {
                const use = hasPrevious && c.use !== null ? c.use : 1;
                const rUse = R_IN + (R_BUDGET - R_IN) * Math.min(use, 1);
                const bandOut = Math.min(BAND_MAX, R_BUDGET + (use - 1) * (R_BUDGET - R_IN));
                const labelR = 176 + Math.max(0, bandOut - BAND_IN);
                return { ...c, rUse, bandOut, labelR };
            }),
        [wedges, hasPrevious]
    );
    const prevTotal = cats.reduce((a, c) => a + c.prevValue, 0);
    const totalUse = hasPrevious && prevTotal > 0 ? total / prevTotal : null;
    // A drilled slice that left the data (another grouping, another range) is no longer open.
    const drillKey = drill && cats.some((c) => c.id === drill) ? drill : null;

    const config = useMemo(() => {
        const cfg: Record<string, any> = {};
        cats.forEach((c) => {
            cfg[c.id] = series(c.color, c.color, c.label);
        });
        return cfg;
    }, [cats]);

    const estimated = metric === 'cost' && cats.some((c) => c.apiEquivalent > 0);
    const fmt = (v: number) => formatSpend(v, metric, estimated);
    const tokensIn = cats.reduce((a, c) => a + c.input, 0);
    const tokensOut = cats.reduce((a, c) => a + c.output, 0);
    const sorted = cats
        .slice()
        .sort((a, b) =>
            sort === 'value'
                ? b.value - a.value
                : sort === 'previous'
                  ? (b.use ?? Infinity) - (a.use ?? Infinity)
                  : sort === 'tokens'
                    ? b.input + b.output - (a.input + a.output)
                    : a.label.localeCompare(b.label)
        );
    const drilled = drillKey ? cats.find((c) => c.id === drillKey) || null : null;
    const services = drilled
        ? drilled.parts.map((s, i) => {
              const v = spendValue(s, metric);
              return {
                  key: `${drilled.id}-${i}`,
                  label: s.label,
                  share: shareOf(v, drilled.value) * 100,
                  spent: v,
                  color: `color-mix(in oklab, var(--color-${drilled.id}) ${SERVICE_SHADES[Math.min(i, SERVICE_SHADES.length - 1)]}%, var(--card))`,
              };
          })
        : [];
    const hovered = hover ? cats.find((c) => c.id === hover) || null : null;
    const focusKey = drilled ? drilled.id : hovered ? hovered.id : null;

    // Turn the drilled wedge to face the detail panel (3 o'clock), by the shortest way round.
    const rotation = drilled ? faceRotation(drilled.mid) : 0;

    useLayoutEffect(() => {
        const prev = lastDrill.current;
        lastDrill.current = drillKey;
        if (prev === drillKey || !panelRef.current || !Motion || prefersReducedMotion()) return undefined;
        const dir = drillKey ? 1 : -1;
        const a = Motion.animate(
            panelRef.current,
            { transform: [`translateX(${dir * 100}%)`, 'translateX(0%)'] },
            { duration: 0.24, ease: EASE_OUT }
        );
        return () => a && a.stop && a.stop();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [drillKey, Motion]);

    const open = (key: string) => {
        setHover(null);
        setHoverService(null);
        setDrill(drillKey === key ? null : key);
    };
    const back = () => {
        setHoverService(null);
        setDrill(null);
    };

    const what = metric === 'cost' ? 'Cost' : 'Tokens';
    const groupWord = (GROUPINGS.find((g) => g.value === grouping)?.label || '').replace(/^By /, '');
    const GroupWord = groupWord.replace(/^./, (x) => x.toUpperCase());
    const aria = `${what} by ${groupWord}, ${rangeLabel.toLowerCase()}: ${cats
        .map(
            (c) =>
                `${c.label} ${Math.round(c.share * 100)}% (${fmt(c.value)}${hasPrevious ? `, ${changeText(c.use)} vs the previous period` : ''})`
        )
        .join('; ')}`;
    const summary = `${title}, ${rangeLabel.toLowerCase()}: ${fmt(total)} in total, ${formatSpend(tokensIn, 'tokens')} tokens in and ${formatSpend(tokensOut, 'tokens')} out. ${aria}.`;
    const tableRows = cats.map((c) => ({
        label: c.label,
        value: metric === 'cost' ? Math.round(c.value * 100) / 100 : c.value,
        input: c.input,
        output: c.output,
        share: Math.round(c.share * 1000) / 10,
        previous: metric === 'cost' ? Math.round(c.prevValue * 100) / 100 : c.prevValue,
        change: c.use === null ? ('new' as unknown as number) : Math.round((c.use - 1) * 1000) / 10,
    }));
    const csv = {
        filename: `usage-${grouping}-${metric}.csv`,
        rows: tableRows,
        columns: [
            { key: 'label', label: GroupWord },
            { key: 'value', label: metric === 'cost' ? 'Cost (USD)' : 'Tokens' },
            { key: 'input', label: 'Tokens in' },
            { key: 'output', label: 'Tokens out' },
            { key: 'share', label: 'Share (%)' },
            ...(hasPrevious
                ? [
                      { key: 'previous', label: metric === 'cost' ? 'Previous period (USD)' : 'Previous period' },
                      { key: 'change', label: 'Vs previous (%)' },
                  ]
                : []),
        ],
    };

    // Centre readout.
    const service = drilled && hoverService != null ? services[hoverService] : null;
    let centre: { label: string; big: string; unit: string; note: string };
    if (service) {
        centre = {
            label: service.label,
            big: String(Math.round(service.share)),
            unit: '%',
            note: fmt(service.spent),
        };
    } else {
        const c = hovered || drilled;
        if (c && hasPrevious)
            centre =
                c.use === null
                    ? { label: c.label, big: 'New', unit: '', note: `${fmt(c.value)} this period` }
                    : {
                          label: c.label,
                          big: String(Math.round(c.use * 100)),
                          unit: '%',
                          note: `of ${fmt(c.prevValue)} before`,
                      };
        else if (c)
            centre = {
                label: c.label,
                big: String(Math.round(c.share * 100)),
                unit: '%',
                note: fmt(c.value),
            };
        else if (totalUse !== null)
            centre = {
                label: 'Vs Previous',
                big: String(Math.round(totalUse * 100)),
                unit: '%',
                note: `of ${fmt(prevTotal)} before`,
            };
        else
            centre = {
                label: metric === 'cost' ? 'Total Cost' : 'Total Tokens',
                big: fmt(total).replace(/[KMB]$/, ''),
                unit: metric === 'tokens' ? (fmt(total).match(/[KMB]$/) || [''])[0] : '',
                note: `${cats.length} ${cats.length === 1 ? 'slice' : 'slices'}`,
            };
    }

    const head = drilled || null;
    const headValue = head ? head.value : total;
    const headIn = head ? head.input : tokensIn;
    const headOut = head ? head.output : tokensOut;
    const headTrend = sliceTrend(head ? head.days : sumDays(cats), metric);
    const headPrev = head ? head.prevValue : prevTotal;
    // This period against the previous one (the dashed ring); null when there is none to compare with.
    const headUse = hasPrevious ? (head ? head.use : totalUse) : null;
    const headChange = headUse !== null ? (headUse - 1) * 100 : null;
    const headCost = head ? head.cost : cats.reduce((a, c) => a + c.cost, 0);
    const headEstimate = head ? head.apiEquivalent : cats.reduce((a, c) => a + c.apiEquivalent, 0);

    return (
        <SeriesScope config={config} className={className}>
            <Frame className="@container/c54 w-full min-w-0">
                <FrameHeader className="flex-row flex-wrap items-center justify-between gap-x-3 gap-y-2">
                    <div className="flex min-w-0 flex-1 basis-60 flex-col gap-px">
                        <FrameTitle role="heading" aria-level={3} className="truncate">
                            {title}
                        </FrameTitle>
                        <FrameDescription className="truncate">
                            {drilled
                                ? `${drilled.label}: ${grouping === 'chat' ? 'by model' : grouping === 'project' ? 'by chat' : 'by project'}`
                                : hasPrevious
                                  ? `${what} ${(GROUPINGS.find((g) => g.value === grouping)?.label || '').toLowerCase()}: width is the share, length vs the previous period`
                                  : `${what} share ${(GROUPINGS.find((g) => g.value === grouping)?.label || '').toLowerCase()}`}
                        </FrameDescription>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        <ToolbarSelect
                            label="Group"
                            className="h-8 w-40 min-w-0 text-sm font-normal"
                            value={grouping}
                            onValueChange={(v: string) => {
                                onGrouping(v as SpendGrouping);
                                setHover(null);
                                setHoverService(null);
                                setDrill(null);
                            }}
                            options={GROUPINGS}
                        />
                        <ToolbarGroup aria-label="Chart menus">
                            <MenuRoot>
                                <MenuTrigger
                                    render={
                                        <Button
                                            variant="outline"
                                            size="icon"
                                            className="bg-background"
                                            aria-label="Sort slices"
                                            title="Sort slices"
                                        />
                                    }
                                >
                                    <Settings2Icon />
                                </MenuTrigger>
                                <MenuContent align="end" className="w-auto min-w-48">
                                    <MenuGroup>
                                        <MenuLabel>Sort Slices By</MenuLabel>
                                        <M.RadioGroup value={sort} onValueChange={(v: any) => setSort(v)}>
                                            {(
                                                [
                                                    ['value', <ChartPieIcon key="i" />, 'Share'],
                                                    ['previous', <HistoryIcon key="i" />, 'Vs Previous'],
                                                    ['tokens', <CoinsIcon key="i" />, 'Tokens'],
                                                    ['name', <TextIcon key="i" />, 'Name'],
                                                ] as const
                                            ).map(([v, icon, label]) => (
                                                <M.RadioItem
                                                    key={v}
                                                    value={v}
                                                    className="flex min-h-7 cursor-default items-center gap-2 rounded-sm px-2 py-1 outline-none select-none data-[checked]:font-medium data-[highlighted]:bg-accent [&_svg]:size-4 [&_svg]:text-icon-muted"
                                                >
                                                    {icon}
                                                    {label}
                                                </M.RadioItem>
                                            ))}
                                        </M.RadioGroup>
                                    </MenuGroup>
                                </MenuContent>
                            </MenuRoot>
                            <ChartMoreMenu
                                title={title}
                                className="size-8"
                                csv={csv}
                                summary={summary}
                                items={[
                                    { type: 'separator' },
                                    {
                                        label: view === 'table' ? 'View as chart' : 'View as table',
                                        icon: view === 'table' ? <ChartPieIcon /> : <TableIcon />,
                                        onSelect: () => setView(view === 'table' ? 'chart' : 'table'),
                                    },
                                    {
                                        label: 'Reset View',
                                        icon: <RotateCcwIcon />,
                                        onSelect: () => {
                                            setSort('value');
                                            setDrill(null);
                                            setHover(null);
                                            setHoverService(null);
                                            setView('chart');
                                        },
                                    },
                                ]}
                            />
                        </ToolbarGroup>
                    </div>
                </FrameHeader>
                <ChartFigure
                    title={title}
                    summary={summary}
                    view={view}
                    table={
                        <ChartDataTable
                            data={tableRows}
                            index="label"
                            indexLabel={GroupWord}
                            series={[
                                { key: 'value', label: what },
                                { key: 'input', label: 'Tokens in' },
                                { key: 'output', label: 'Tokens out' },
                                { key: 'share', label: 'Share' },
                                ...(hasPrevious
                                    ? [
                                          { key: 'previous', label: 'Previous period' },
                                          { key: 'change', label: 'Vs previous' },
                                      ]
                                    : []),
                            ]}
                            valueFormatter={(v: number, ctx: any) =>
                                typeof v === 'string'
                                    ? v
                                    : ctx && ctx.dataKey === 'share'
                                      ? `${v}%`
                                      : ctx && ctx.dataKey === 'change'
                                        ? `${v > 0 ? '+' : v < 0 ? '−' : '±'}${Math.abs(v)}%`
                                        : ctx && ctx.dataKey === 'previous'
                                          ? fmt(v)
                                          : ctx && ctx.dataKey === 'value'
                                            ? fmt(v)
                                            : formatSpend(v, 'tokens')
                            }
                            caption={aria}
                        />
                    }
                >
                    <div className="grid gap-0.75 @2xl/c54:grid-cols-[minmax(0,4fr)_minmax(0,3fr)]">
                        <FramePanel className="aspect-square @2xl/c54:aspect-auto">
                            <div className="absolute inset-0 flex items-center justify-center p-(--frame-panel-py)">
                                <div className="relative aspect-square h-full max-w-full">
                                    <div
                                        className="@container absolute inset-0 transition-transform duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
                                        style={{ transform: `rotate(${rotation}deg)` }}
                                        data-forge-spend-rotation={rotation}
                                    >
                                        <svg
                                            viewBox="0 0 400 400"
                                            role="img"
                                            aria-label={aria}
                                            className="size-full overflow-visible"
                                        >
                                            <defs>
                                                {cats.map((c) => (
                                                    <radialGradient
                                                        key={c.id}
                                                        id={`${uid}-tone-${c.id}`}
                                                        gradientUnits="userSpaceOnUse"
                                                        cx={C}
                                                        cy={C}
                                                        r={BAND_MAX}
                                                    >
                                                        <stop
                                                            offset={R_IN / BAND_MAX}
                                                            style={{
                                                                stopColor: `var(--color-${c.id})`,
                                                                stopOpacity: 0.5,
                                                            }}
                                                        />
                                                        <stop
                                                            offset={R_BUDGET / BAND_MAX}
                                                            style={{
                                                                stopColor: `var(--color-${c.id})`,
                                                                stopOpacity: 0.92,
                                                            }}
                                                        />
                                                    </radialGradient>
                                                ))}
                                                <pattern
                                                    id={`${uid}-over`}
                                                    width="6"
                                                    height="6"
                                                    patternUnits="userSpaceOnUse"
                                                    patternTransform="rotate(45)"
                                                >
                                                    <rect width="6" height="6" fill="var(--destructive)" />
                                                    <rect width="2.5" height="6" fill="var(--card)" fillOpacity="0.3" />
                                                </pattern>
                                            </defs>
                                            <circle
                                                cx={C}
                                                cy={C}
                                                r={73}
                                                fill="none"
                                                stroke="var(--border)"
                                                strokeOpacity={0.6}
                                                strokeWidth={1}
                                            />
                                            {cats.map((c) => {
                                                const on = focusKey === c.id;
                                                const dim = !!focusKey && !on;
                                                const out = drilled && on ? pt(7, c.mid) : null;
                                                return (
                                                    <g
                                                        key={c.id}
                                                        role="button"
                                                        tabIndex={-1}
                                                        aria-label={`Open ${c.label}`}
                                                        data-forge-spend-wedge={c.id}
                                                        onMouseEnter={() => !drilled && setHover(c.id)}
                                                        onMouseLeave={() => setHover(null)}
                                                        onClick={() => open(c.id)}
                                                        className={`cursor-pointer outline-none transition-[translate,scale,opacity] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-opacity ${on && !drilled ? 'motion-safe:scale-[1.03]' : ''} ${dim ? 'opacity-35' : ''}`}
                                                        style={{
                                                            transformOrigin: `${C}px ${C}px`,
                                                            translate: out
                                                                ? `${r2(out[0] - C)}px ${r2(out[1] - C)}px`
                                                                : '0px',
                                                        }}
                                                    >
                                                        <path
                                                            d={sector(R_IN, R_BUDGET, c.a0, c.a1)}
                                                            fill="var(--muted)"
                                                            fillOpacity={0.7}
                                                        />
                                                        <path
                                                            fill={`url(#${uid}-tone-${c.id})`}
                                                            d={sector(R_IN, c.rUse, c.a0, c.a1)}
                                                        />
                                                        <path
                                                            fill={`url(#${uid}-over)`}
                                                            d={
                                                                c.bandOut > BAND_IN
                                                                    ? sector(BAND_IN, c.bandOut, c.a0, c.a1)
                                                                    : ''
                                                            }
                                                        />
                                                    </g>
                                                );
                                            })}
                                            {hasPrevious ? (
                                                <circle
                                                    cx={C}
                                                    cy={C}
                                                    r={R_BUDGET}
                                                    fill="none"
                                                    stroke="var(--foreground)"
                                                    strokeOpacity={0.18}
                                                    strokeWidth={1}
                                                    strokeDasharray="2.5 3.5"
                                                    className="pointer-events-none"
                                                    data-forge-spend-ring=""
                                                />
                                            ) : null}
                                        </svg>
                                        {cats.map((c) => {
                                            const [x, y] = pt(c.labelR, c.mid);
                                            const dim = !!focusKey && focusKey !== c.id;
                                            const tone = dim
                                                ? 'text-muted-foreground opacity-35'
                                                : hasPrevious && c.status === 'above'
                                                  ? 'text-destructive'
                                                  : hasPrevious && c.status === 'new'
                                                    ? 'text-primary'
                                                    : 'text-muted-foreground';
                                            // Slivers under 3% keep their wedge but not a label (they would collide).
                                            if (c.share < 0.03) return null;
                                            return (
                                                <span
                                                    key={c.id}
                                                    aria-hidden="true"
                                                    className={`absolute top-1/2 left-1/2 text-xs font-medium tabular-nums transition-[opacity,transform] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${tone}`}
                                                    style={{
                                                        transform: `translate(${r2((x - C) / 4)}cqw, ${r2((y - C) / 4)}cqw) translate(-50%, -50%) rotate(${-rotation}deg)`,
                                                    }}
                                                >
                                                    {!hasPrevious
                                                        ? `${Math.round(c.share * 100)}%`
                                                        : c.use === null
                                                          ? 'New'
                                                          : `${Math.round(c.use * 100)}%`}
                                                </span>
                                            );
                                        })}
                                    </div>
                                    <div
                                        aria-hidden="true"
                                        className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center"
                                    >
                                        <span className="max-w-28 truncate text-xs font-medium text-muted-foreground @max-md/c54:max-w-20">
                                            {centre.label}
                                        </span>
                                        <span className="mt-2 mb-2.5 @max-md/c54:my-1">
                                            <span className="flex items-baseline justify-center leading-none">
                                                <span className="text-4xl font-semibold tracking-tighter tabular-nums @max-md/c54:text-2xl">
                                                    {centre.big}
                                                </span>
                                                <span className="ms-0.5 text-lg font-medium text-muted-foreground @max-md/c54:text-sm">
                                                    {centre.unit}
                                                </span>
                                            </span>
                                        </span>
                                        <span className="mb-2 h-px w-8 bg-border @max-md/c54:hidden" />
                                        <span className="max-w-28 truncate text-xs text-muted-foreground tabular-nums @max-md/c54:max-w-20">
                                            <span className={TEXT_TRIM}>{centre.note}</span>
                                        </span>
                                    </div>
                                </div>
                            </div>
                        </FramePanel>
                        <FramePanel className="grid overflow-hidden p-0!">
                            <div
                                ref={panelRef}
                                className="col-start-1 row-start-1 min-w-0 px-(--frame-panel-px) py-(--frame-panel-py)"
                                data-forge-spend-panel={drilled ? drilled.id : ''}
                            >
                                <div className="flex flex-col gap-4">
                                    <div className="flex flex-col gap-3">
                                        <div className="flex h-8 items-center justify-between gap-3">
                                            {head ? (
                                                <Button
                                                    variant="ghost"
                                                    size="sm"
                                                    className="-ms-2.5 min-w-0"
                                                    aria-label={`${head.label}, back to all`}
                                                    onClick={back}
                                                >
                                                    <ChevronLeftIcon />
                                                    <span
                                                        className={`${TEXT_TRIM} overflow-x-clip text-ellipsis whitespace-nowrap`}
                                                    >
                                                        {head.label}
                                                    </span>
                                                </Button>
                                            ) : (
                                                <span className="text-sm text-muted-foreground">
                                                    <span className={TEXT_TRIM}>
                                                        {metric === 'cost' ? 'Total Cost' : 'Total Tokens'}
                                                    </span>
                                                </span>
                                            )}
                                            {headChange !== null ? (
                                                <span
                                                    className="inline-flex h-5 shrink-0 items-center justify-end gap-1 text-foreground tabular-nums [&_svg]:size-3.5"
                                                    title="Against the previous period of the same length"
                                                    data-forge-spend-vs=""
                                                >
                                                    {headChange < 0 ? <TrendingDownIcon /> : <TrendingUpIcon />}
                                                    <span className="sr-only">{headChange < 0 ? 'Down' : 'Up'}</span>
                                                    <span className={TEXT_TRIM}>
                                                        vs previous period: {headChange >= 0 ? '+' : '−'}
                                                        {Math.abs(headChange).toFixed(1)}%
                                                    </span>
                                                </span>
                                            ) : null}
                                        </div>
                                        <div className="flex items-baseline gap-2">
                                            <span className="text-2xl leading-none font-semibold tracking-tight tabular-nums">
                                                {fmt(headValue)}
                                            </span>
                                            <span className="text-sm text-muted-foreground tabular-nums">
                                                {head
                                                    ? `${Math.round(head.share * 100)}% of ${fmt(total)}`
                                                    : rangeLabel.toLowerCase()}
                                            </span>
                                        </div>
                                        {hasPrevious && headUse !== null ? (
                                            <>
                                                <div
                                                    role="img"
                                                    aria-label={`${fmt(headValue)} against ${fmt(headPrev)} in the previous period`}
                                                    className="relative flex h-4 items-center"
                                                >
                                                    <span
                                                        aria-hidden="true"
                                                        className="absolute inset-x-0 h-1.5 rounded-full bg-border"
                                                    />
                                                    <span
                                                        aria-hidden="true"
                                                        className={`absolute start-0 h-1.5 rounded-s-full ${headUse > 1 ? 'bg-destructive/70' : 'bg-muted-foreground/40'}`}
                                                        style={{ width: `${Math.min(100, headUse * 100)}%` }}
                                                    />
                                                    <span
                                                        aria-hidden="true"
                                                        className="absolute h-3.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground/70"
                                                        style={{ left: '100%' }}
                                                    />
                                                </div>
                                                <div className="flex h-4 items-center justify-between gap-3 text-xs text-muted-foreground">
                                                    <span className={`tabular-nums ${TEXT_TRIM}`}>
                                                        <span className="font-medium text-foreground">
                                                            {Math.round(headUse * 100)}%
                                                        </span>{' '}
                                                        of the previous period
                                                    </span>
                                                    <span className={`text-muted-foreground tabular-nums ${TEXT_TRIM}`}>
                                                        {headValue - headPrev > 0
                                                            ? `${fmt(headValue - headPrev)} more`
                                                            : `${fmt(headPrev - headValue)} less`}
                                                    </span>
                                                </div>
                                            </>
                                        ) : hasPrevious && head ? (
                                            <div className="flex h-4 items-center text-xs text-muted-foreground">
                                                <span className={`${TINY_BADGE} ${NEW_BADGE}`}>
                                                    <span className={TEXT_TRIM}>New</span>
                                                </span>
                                                <span className={`ms-2 ${TEXT_TRIM}`}>
                                                    nothing in the previous period
                                                </span>
                                            </div>
                                        ) : null}
                                        <div
                                            role="img"
                                            aria-label={`${what} per day, ${rangeLabel.toLowerCase()}`}
                                            className="relative h-8"
                                        >
                                            <svg
                                                viewBox="0 0 200 32"
                                                preserveAspectRatio="none"
                                                className="size-full overflow-visible"
                                                aria-hidden="true"
                                            >
                                                <path
                                                    d={sparkPath(headTrend.values, 200, 32)}
                                                    fill="none"
                                                    stroke={
                                                        head ? `var(--color-${head.id})` : 'var(--muted-foreground)'
                                                    }
                                                    strokeOpacity={0.85}
                                                    strokeWidth={1.5}
                                                    vectorEffect="non-scaling-stroke"
                                                    strokeLinejoin="round"
                                                />
                                            </svg>
                                        </div>
                                        <div className="flex h-4 items-center justify-between gap-3 text-xs text-muted-foreground">
                                            <span className={`tabular-nums ${TEXT_TRIM}`}>
                                                <span className="font-medium text-foreground">
                                                    {formatSpend(headIn, 'tokens')}
                                                </span>{' '}
                                                in ·{' '}
                                                <span className="font-medium text-foreground">
                                                    {formatSpend(headOut, 'tokens')}
                                                </span>{' '}
                                                out
                                            </span>
                                            <span className={`text-muted-foreground tabular-nums ${TEXT_TRIM}`}>
                                                {headEstimate > 0
                                                    ? `${formatSpend(headCost, 'cost')} + ~${formatSpend(headEstimate, 'cost')} est.`
                                                    : formatSpend(headCost, 'cost')}
                                            </span>
                                        </div>
                                    </div>
                                    <div className="flex flex-col">
                                        <div className="-mx-2.5 flex h-8 items-center gap-3 px-2.5 text-xs text-muted-foreground">
                                            <span className={`flex-1 ${TEXT_TRIM}`}>
                                                {drilled
                                                    ? grouping === 'chat'
                                                        ? 'Model'
                                                        : grouping === 'project'
                                                          ? 'Chat'
                                                          : 'Project'
                                                    : GroupWord}
                                            </span>
                                            <span className={`w-16 shrink-0 text-end tabular-nums ${TEXT_TRIM}`}>
                                                {what}
                                            </span>
                                            <span
                                                className={`w-16 shrink-0 text-end tabular-nums @max-md/c54:hidden ${TEXT_TRIM}`}
                                            >
                                                {hasPrevious && !drilled ? 'Vs Prev' : 'Share'}
                                            </span>
                                            <span aria-hidden="true" className="w-4 shrink-0" />
                                        </div>
                                        <div className="-mx-2.5 flex min-h-60 flex-col">
                                            {drilled
                                                ? services.map((s, i) => (
                                                      <div
                                                          key={s.key}
                                                          data-focus={hoverService === i ? '' : undefined}
                                                          onMouseEnter={() => setHoverService(i)}
                                                          onMouseLeave={() => setHoverService(null)}
                                                          className="flex h-10 w-full items-center gap-3 rounded-md px-2.5 transition-colors duration-100 data-focus:bg-muted/50"
                                                      >
                                                          <span className="flex min-w-0 flex-1 items-center gap-2 text-sm font-medium">
                                                              <span
                                                                  aria-hidden="true"
                                                                  className="size-2.5 shrink-0 rounded-full"
                                                                  style={{ background: s.color }}
                                                              />
                                                              <span
                                                                  className={`${TEXT_TRIM} overflow-x-clip text-ellipsis whitespace-nowrap`}
                                                              >
                                                                  {s.label}
                                                              </span>
                                                          </span>
                                                          <span
                                                              className={`w-16 shrink-0 text-end text-sm font-medium tabular-nums ${TEXT_TRIM}`}
                                                          >
                                                              {fmt(s.spent)}
                                                          </span>
                                                          <span
                                                              className={`w-16 shrink-0 text-end text-sm text-muted-foreground tabular-nums @max-md/c54:hidden ${TEXT_TRIM}`}
                                                          >
                                                              {s.share.toFixed(1)}%
                                                          </span>
                                                          <span aria-hidden="true" className="w-4 shrink-0" />
                                                      </div>
                                                  ))
                                                : sorted.map((c) => (
                                                      <button
                                                          key={c.id}
                                                          type="button"
                                                          data-focus={hover === c.id ? '' : undefined}
                                                          onMouseEnter={() => setHover(c.id)}
                                                          onMouseLeave={() => setHover(null)}
                                                          onFocus={() => setHover(c.id)}
                                                          onBlur={() => setHover(null)}
                                                          onClick={() => open(c.id)}
                                                          className="flex h-10 w-full cursor-pointer items-center gap-3 rounded-md px-2.5 text-left transition-colors duration-100 outline-none hover:bg-muted/50 focus-visible:ring-[3px] focus-visible:ring-ring/50 data-focus:bg-muted/50"
                                                      >
                                                          <span className="flex min-w-0 flex-1 items-center gap-2 text-sm font-medium">
                                                              <span
                                                                  aria-hidden="true"
                                                                  className="size-2.5 shrink-0 rounded-full"
                                                                  style={{ background: `var(--color-${c.id})` }}
                                                              />
                                                              <span
                                                                  className={`${TEXT_TRIM} overflow-x-clip text-ellipsis whitespace-nowrap`}
                                                              >
                                                                  <span className="sr-only">Open </span>
                                                                  {c.label}
                                                              </span>
                                                              {hasPrevious && c.status === 'new' ? (
                                                                  <span
                                                                      data-slot="badge"
                                                                      className={`${TINY_BADGE} ${NEW_BADGE}`}
                                                                  >
                                                                      <span className={TEXT_TRIM}>New</span>
                                                                  </span>
                                                              ) : null}
                                                          </span>
                                                          <span
                                                              className={`w-16 shrink-0 text-end text-sm font-medium tabular-nums ${TEXT_TRIM}`}
                                                          >
                                                              {fmt(c.value)}
                                                          </span>
                                                          <span
                                                              className={`w-16 shrink-0 text-end text-sm tabular-nums @max-md/c54:hidden ${hasPrevious && c.status === 'above' ? 'text-destructive' : 'text-muted-foreground'} ${TEXT_TRIM}`}
                                                          >
                                                              {hasPrevious
                                                                  ? changeText(c.use)
                                                                  : `${(c.share * 100).toFixed(1)}%`}
                                                          </span>
                                                          <span
                                                              aria-hidden="true"
                                                              className="flex w-4 shrink-0 text-muted-foreground/70 [&_svg]:size-4"
                                                          >
                                                              <ChevronRightIcon />
                                                          </span>
                                                      </button>
                                                  ))}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </FramePanel>
                    </div>
                </ChartFigure>
                <FrameFooter className="flex-row flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    <span className="flex h-4 items-center tabular-nums">
                        <span className={TEXT_TRIM}>{rangeDates}</span>
                    </span>
                    <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
                        {hasPrevious ? (
                            <>
                                <svg aria-hidden="true" viewBox="0 0 12 4" className="h-1 w-3 shrink-0">
                                    <path d="M0 2h12" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.5 2" />
                                </svg>
                                <span className="flex h-4 items-center">
                                    <span className={TEXT_TRIM}>Previous period</span>
                                </span>
                                <span
                                    aria-hidden="true"
                                    className="size-1 shrink-0 rounded-full bg-muted-foreground/40"
                                />
                                <span aria-hidden="true" className="h-1.5 w-3 shrink-0 rounded-full bg-destructive" />
                                <span className="flex h-4 items-center">
                                    <span className={TEXT_TRIM}>Above Previous</span>
                                </span>
                                <span
                                    aria-hidden="true"
                                    className="size-1 shrink-0 rounded-full bg-muted-foreground/40"
                                />
                                <span className="flex h-4 items-center text-primary">
                                    <span className={TEXT_TRIM}>New</span>
                                </span>
                            </>
                        ) : (
                            <span className="flex h-4 items-center">
                                <span className={TEXT_TRIM}>
                                    Wedge width is the share (all time: no previous period)
                                </span>
                            </span>
                        )}
                        {estimated ? (
                            <>
                                <span
                                    aria-hidden="true"
                                    className="size-1 shrink-0 rounded-full bg-muted-foreground/40"
                                />
                                <span className="flex h-4 items-center">
                                    <span className={TEXT_TRIM}>~ includes API-equivalent estimates</span>
                                </span>
                            </>
                        ) : null}
                    </span>
                </FrameFooter>
            </Frame>
        </SeriesScope>
    );
}

/**
 * The day series of all slices summed (the panel's trend before a slice is picked).
 * @param cats the wedges
 */
function sumDays(cats: SpendSliceInput[]) {
    const first = cats[0]?.days || [];
    return first.map((d, i) => {
        const out = { key: d.key, cost: 0, apiEquivalent: 0, input: 0, cachedInput: 0, output: 0, calls: 0 };
        for (const c of cats) {
            const x = c.days[i];
            if (!x) continue;
            out.cost += x.cost;
            out.apiEquivalent += x.apiEquivalent || 0;
            out.input += x.input;
            out.cachedInput += x.cachedInput;
            out.output += x.output;
            out.calls += x.calls;
        }
        return out;
    });
}

export default UsageSpend;
