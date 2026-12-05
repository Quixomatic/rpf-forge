// Copied from react-portal packages/portal-host/src/components/ui/chart.jsx (the host kit's components:chart, used by
// the chart gallery's scripts/seed/components/@charts/* blocks): only the pieces the Usage chart uses, unchanged:
// ChartStyle and chartKey (the --color-<key> variables), chartColor, normalizeSeries, ChartDataTable, ChartViewToggle,
// ChartFigure and prefersReducedMotion. Changes for Forge only: imports (`cn` from Forge's utils); the Recharts
// engine loader and the Recharts wrappers are left out (Forge's chart is plain SVG).
// Component props are typed `any` (the kit's JSX is untyped); the files are not type-checked inside.
// @ts-nocheck
import * as React from 'react';
import { cn } from '@/lib/utils';
import { ChartColumn, Table2 } from 'lucide-react';

const THEMES = { light: [''], dark: [':host(.dark) ', '.dark '] };

/** A config key as a CSS custom-property-safe name (keys come from data: "1 - Critical"). */
function chartKey(key) {
    return String(key == null ? '' : key).replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** Theme palette colour n (1-based, cycles through --chart-1…5). */
function chartColor(n) {
    const i = ((Math.max(1, Math.floor(n || 1)) - 1) % 5) + 1;
    return `var(--chart-${i})`;
}

function ChartStyle({ id, config }: any) {
    const colorConfig = Object.entries(config || {}).filter(([, c]) => c && (c.theme || c.color));
    if (!colorConfig.length) return null;
    const css = Object.entries(THEMES)
        .map(([theme, prefixes]) => {
            const lines = colorConfig
                .map(([key, c]) => {
                    const color = (c.theme && c.theme[theme]) || c.color;
                    return color ? `  --color-${chartKey(key)}: ${String(color).replace(/[;{}<>]/g, '')};` : null;
                })
                .filter(Boolean)
                .join('\n');
            const selector = prefixes.map((p) => `${p}[data-chart=${id}]`).join(', ');
            return `${selector} {\n${lines}\n}`;
        })
        .join('\n');
    return <style dangerouslySetInnerHTML={{ __html: css }} />;
}

function normalizeSeries(series, config) {
    const list = Array.isArray(series) && series.length ? series : Object.keys(config || {});
    return list.map((s, i) => {
        const o = typeof s === 'string' ? { key: s } : s || {};
        const c = (config && config[o.key]) || {};
        return {
            key: String(o.key),
            label: o.label != null ? o.label : c.label != null ? c.label : String(o.key),
            color: o.color || c.color || chartColor(i + 1),
        };
    });
}

/** Chart config ({ key: { label, color } }) from normalized series. */
function configFromSeries(series) {
    const out = {};
    series.forEach((s) => {
        out[s.key] = { label: s.label, color: s.color };
    });
    return out;
}

function toNumber(v) {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) ? n : null;
}

function labelText(label) {
    return typeof label === 'string' || typeof label === 'number' ? String(label) : '';
}

/**
 * The chart's data as a table (the "View as table" fallback). Rows can be buttons when
 * onRowClick is given, so keyboard and screen reader users get the click-through too.
 */
function ChartDataTable({
    data,
    index,
    indexLabel,
    series,
    config,
    valueFormatter,
    caption,
    onRowClick,
    className,
    maxHeight = 320,
}: any) {
    const rows = Array.isArray(data) ? data : [];
    const list = normalizeSeries(series, config);
    const fmt = valueFormatter || ((v) => (typeof v === 'number' ? v.toLocaleString() : v == null ? '' : String(v)));
    return (
        <div
            data-slot="chart-table"
            className={cn('w-full overflow-auto rounded-lg border', className)}
            style={maxHeight ? { maxHeight } : undefined}
        >
            <table className="w-full border-collapse text-left text-sm">
                {caption ? <caption className="sr-only">{caption}</caption> : null}
                <thead className="sticky top-0 bg-muted/80 text-xs text-muted-foreground backdrop-blur">
                    <tr>
                        <th scope="col" className="px-3 py-2 font-medium">
                            {indexLabel || index}
                        </th>
                        {list.map((s) => (
                            <th key={s.key} scope="col" className="px-3 py-2 text-right font-medium">
                                {s.label}
                            </th>
                        ))}
                    </tr>
                </thead>
                <tbody>
                    {rows.map((r, i) => (
                        <tr key={i} className="border-t">
                            <th scope="row" className="px-3 py-1.5 font-normal">
                                {onRowClick ? (
                                    <button
                                        type="button"
                                        onClick={() => onRowClick(r, i)}
                                        className="text-left underline-offset-4 hover:underline focus-visible:underline"
                                    >
                                        {labelText(r[index]) || '(empty)'}
                                    </button>
                                ) : (
                                    labelText(r[index]) || '(empty)'
                                )}
                            </th>
                            {list.map((s) => (
                                <td key={s.key} className="px-3 py-1.5 text-right font-mono tabular-nums">
                                    {r[s.key] == null ? '' : fmt(r[s.key], { dataKey: s.key, payload: r })}
                                </td>
                            ))}
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

/** "View as table" / "View as chart" button (aria-pressed), for a card header or toolbar. */
function ChartViewToggle({ view = 'chart', onViewChange, className }: any) {
    const table = view === 'table';
    return (
        <button
            type="button"
            aria-pressed={table}
            onClick={() => onViewChange && onViewChange(table ? 'chart' : 'table')}
            title={table ? 'View as chart' : 'View as table'}
            className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50',
                className
            )}
        >
            {table ? (
                <ChartColumn className="size-3.5" aria-hidden="true" />
            ) : (
                <Table2 className="size-3.5" aria-hidden="true" />
            )}
            <span>{table ? 'View as chart' : 'View as table'}</span>
        </button>
    );
}

/**
 * A chart's accessible frame: <figure> labelled by the title, described by the text summary (a
 * visually hidden caption unless showSummary), with the chart or its data table. Controlled
 * `view` ('chart' | 'table'), or uncontrolled with defaultView + the built-in toggle (toggle).
 */
function ChartFigure({
    title,
    summary,
    showSummary = false,
    view: viewProp,
    defaultView = 'chart',
    onViewChange,
    toggle = false,
    table,
    className,
    children,
}: any) {
    const [inner, setInner] = React.useState(defaultView);
    const view = viewProp || inner;
    const setView = (v) => {
        if (!viewProp) setInner(v);
        if (onViewChange) onViewChange(v);
    };
    const summaryId = React.useId();
    return (
        <figure
            data-slot="chart-figure"
            role="group"
            aria-label={labelText(title) || undefined}
            aria-describedby={summary ? summaryId : undefined}
            className={cn('m-0 flex min-w-0 flex-col gap-2', className)}
        >
            {toggle ? (
                <div className="flex justify-end">
                    <ChartViewToggle view={view} onViewChange={setView} />
                </div>
            ) : null}
            {view === 'table' && table ? table : children}
            {summary ? (
                <figcaption id={summaryId} className={showSummary ? 'text-xs text-muted-foreground' : 'sr-only'}>
                    {summary}
                </figcaption>
            ) : null}
        </figure>
    );
}

/** True when the user asked for reduced motion (charts skip their animations). */
function prefersReducedMotion() {
    try {
        return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) {
        return false;
    }
}

export {
    ChartStyle,
    ChartFigure,
    ChartDataTable,
    ChartViewToggle,
    normalizeSeries,
    configFromSeries,
    chartColor,
    chartKey,
    prefersReducedMotion,
};
