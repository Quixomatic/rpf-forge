// Copied from react-portal scripts/seed/components/@charts/chart-kit/main.tsx (components:charts/chart-kit, the chart
// gallery's shared pieces): the parts the Usage chart uses, unchanged: PALETTE and tw(), series(), SeriesScope,
// EASE_OUT and useMotion(). Changes for Forge only: imports (Forge's copied chart pieces), and useMotion() returns
// the `motion` package Forge already bundles instead of the host's lazily loaded chart chunk.
import { useId } from 'react';
import { animate } from 'motion';
import { ChartStyle, chartKey } from './chart';
import { PALETTE } from './palette';

/** Motion's animate(), as the host's chart chunk exposes it (`Motion.animate`). */
const MOTION = { animate };

export { PALETTE };

/** A Tailwind palette colour by name ('indigo-500'); unknown names pass through as CSS. */
export function tw(name: string): string {
    return PALETTE[name] || name;
}

export type SeriesColor = { label?: string; theme: { light: string; dark: string } };

/** A ChartConfig entry with light / dark colours: series('indigo-500', 'indigo-400', 'This period'). */
export function series(light: string, dark?: string, label?: string): SeriesColor {
    return { label, theme: { light: tw(light), dark: tw(dark || light) } };
}

/**
 * Wraps children in an element carrying the config's --color-<key> variables (light and dark), so
 * everything inside (plot, legend, tooltip, KPI dots) can use var(--color-<key>).
 */
export function SeriesScope({
    config,
    className,
    children,
    as = 'div',
    ...props
}: {
    config: Record<string, any>;
    className?: string;
    children?: any;
    as?: any;
    [k: string]: any;
}) {
    const uid = useId();
    const id = `rp-series-${chartKey(uid)}`;
    const Tag = as;
    return (
        <Tag data-chart={id} className={className} {...props}>
            <ChartStyle id={id} config={config} />
            {children}
        </Tag>
    );
}

/* ---------------- Motion ---------------- */

/** cubic-bezier(0.22, 1, 0.36, 1): the gallery's enter easing. */
export const EASE_OUT: [number, number, number, number] = [0.22, 1, 0.36, 1];

/** Motion v12. In React Portal it comes from the lazily loaded chart chunk; Forge bundles `motion` directly. */
export function useMotion(): any {
    return MOTION;
}
