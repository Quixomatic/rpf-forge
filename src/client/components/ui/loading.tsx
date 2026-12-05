import * as React from 'react';
import { CircleAlertIcon, RotateCwIcon, type LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from './button';

/**
 * Forge's loading states (the pattern React Portal's Studio got in 1.79.2, rebuilt in Forge's own stack): skeleton
 * pieces shaped like the content they stand in for (rows, two-line items, card grids, tables, lines, forms), a
 * centered loader with the real phase for big areas (the Preview, a canvas), and an error state with Retry so a
 * failed request never leaves an endless "Loading…".
 *
 * Fast loads don't flash: every loading state starts invisible and fades in after LOADING_DELAY_MS (the
 * `.loading-wait` CSS animation delay in styles.css, so no timers). It still takes its space from the first frame,
 * so the content that replaces it lands where the skeleton was. Reduced motion turns the pulse and the fade off.
 */

/** How long a loading state stays invisible: loads quicker than this never show one (matches styles.css). */
export const LOADING_DELAY_MS = 150;

/** Label widths (%) the list skeletons cycle through, so rows read as varied names rather than a block. */
const WIDTHS = [72, 54, 86, 46, 64, 80, 40, 60, 76, 50];

/**
 * A width from the shared cycle.
 * @param i the row index
 * @param scale multiplier (1 = the base widths)
 * @returns a CSS percentage
 */
export function boneWidth(i: number, scale = 1): string {
    return `${Math.round(WIDTHS[((i % WIDTHS.length) + WIDTHS.length) % WIDTHS.length]! * scale)}%`;
}

/**
 * One skeleton bone: a pulsing rounded bar, decorative (the wrapping Loading carries the accessible label).
 * @param props.className size and shape (Tailwind), e.g. `h-3 w-24`
 * @param props.style inline size (a width from boneWidth)
 * @param props.strong the stronger tone (headings, avatars)
 */
export function Bone({
    className,
    style,
    strong,
}: {
    className?: string;
    style?: React.CSSProperties;
    strong?: boolean;
}) {
    return (
        <span
            aria-hidden="true"
            className={cn(
                'skeleton block h-2.5 max-w-full shrink-0 rounded-sm',
                strong ? 'bg-foreground/12' : 'bg-foreground/7',
                className
            )}
            style={style}
        />
    );
}

/**
 * The loading-state wrapper every skeleton uses: a polite status region with a screen-reader label, invisible for
 * the first LOADING_DELAY_MS and then faded in.
 * @param props.label what is loading, for assistive tech (default "Loading…")
 * @param props.immediate skip the delay (a state that is already known to take a while)
 * @param props.className layout of the region
 * @param props.children the skeleton
 */
export function Loading({
    label,
    immediate,
    className,
    style,
    children,
}: {
    label?: string;
    immediate?: boolean;
    className?: string;
    style?: React.CSSProperties;
    children?: React.ReactNode;
}) {
    return (
        <div
            role="status"
            aria-busy="true"
            aria-live="polite"
            data-forge-loading=""
            className={cn(!immediate && 'loading-wait', className)}
            style={style}
        >
            <span className="sr-only">{label || 'Loading…'}</span>
            {children}
        </div>
    );
}

/**
 * List or tree rows: an optional icon, a label and an optional right-hand detail.
 * @param props.count rows
 * @param props.icon a square lead bone per row
 * @param props.detail a short bone at the right
 * @param props.rowClassName each row's height and padding (default h-7 px-2)
 * @param props.indent left padding per row (px), cycled (a tree)
 */
export function SkeletonRows({
    count = 6,
    icon = true,
    detail = false,
    label,
    className,
    rowClassName,
    indent,
}: {
    count?: number;
    icon?: boolean;
    detail?: boolean;
    label?: string;
    className?: string;
    rowClassName?: string;
    indent?: number[];
}) {
    return (
        <Loading label={label} className={cn('flex flex-col', className)}>
            {Array.from({ length: count }, (_, i) => (
                <div
                    key={i}
                    className={cn('flex h-7 items-center gap-2 px-2', rowClassName)}
                    style={indent ? { paddingLeft: indent[i % indent.length] } : undefined}
                >
                    {icon && <Bone className="size-3.5 rounded-[3px]" />}
                    <Bone style={{ width: boneWidth(i, 0.7) }} />
                    {detail && <Bone className="ml-auto w-8" />}
                </div>
            ))}
        </Loading>
    );
}

/**
 * Two-line items (a lead block, a name line and a meta line): chats, projects, references.
 * @param props.count items
 * @param props.lead the lead block's classes (null: none)
 * @param props.itemClassName each item's padding and border
 */
export function SkeletonItems({
    count = 4,
    lead = 'size-8 rounded-md',
    label,
    className,
    itemClassName,
}: {
    count?: number;
    lead?: string | null;
    label?: string;
    className?: string;
    itemClassName?: string;
}) {
    return (
        <Loading label={label} className={cn('flex flex-col gap-1', className)}>
            {Array.from({ length: count }, (_, i) => (
                <div key={i} className={cn('flex items-center gap-3 px-3 py-2.5', itemClassName)}>
                    {lead && <Bone className={lead} strong />}
                    <div className="flex min-w-0 flex-1 flex-col gap-2">
                        <Bone style={{ width: boneWidth(i, 0.8) }} strong />
                        <Bone className="h-2" style={{ width: boneWidth(i + 4, 0.5) }} />
                    </div>
                </div>
            ))}
        </Loading>
    );
}

/**
 * A card grid: the caller's grid classes keep the real columns; each card is an image block and two lines.
 * @param props.count cards
 * @param props.className the grid (e.g. `grid grid-cols-2 gap-3`)
 * @param props.media the image block's classes (null: text cards)
 */
export function SkeletonGrid({
    count = 6,
    label,
    className,
    media = 'aspect-video w-full rounded-md',
}: {
    count?: number;
    label?: string;
    className?: string;
    media?: string | null;
}) {
    return (
        <Loading label={label} className={cn('grid grid-cols-2 gap-3', className)}>
            {Array.from({ length: count }, (_, i) => (
                <div key={i} className="flex flex-col gap-2 rounded-lg border p-2">
                    {media && <Bone className={media} />}
                    <Bone style={{ width: boneWidth(i, 0.8) }} strong />
                    <Bone className="h-2" style={{ width: boneWidth(i + 3, 0.5) }} />
                </div>
            ))}
        </Loading>
    );
}

/**
 * A table: a header row and body rows, one bone per cell.
 * @param props.columns cell widths (CSS), one per column
 * @param props.rows body rows
 */
export function SkeletonTable({
    columns,
    rows = 6,
    label,
    className,
}: {
    columns: string[];
    rows?: number;
    label?: string;
    className?: string;
}) {
    return (
        <Loading label={label} className={cn('w-full', className)}>
            <div className="flex h-8 items-center gap-4 border-b px-2">
                {columns.map((w, c) => (
                    <Bone key={c} className="h-2" style={{ width: w }} strong />
                ))}
            </div>
            {Array.from({ length: rows }, (_, r) => (
                <div key={r} className="flex h-9 items-center gap-4 border-b border-border/60 px-2">
                    {columns.map((w, c) => (
                        <Bone key={c} style={{ width: `calc(${w} * ${0.6 + ((r + c) % 4) / 10})` }} />
                    ))}
                </div>
            ))}
        </Loading>
    );
}

/**
 * Paragraph lines (a file view, a plan, a description).
 * @param props.count lines
 * @param props.gap the gap class between lines
 */
export function SkeletonLines({
    count = 8,
    label,
    className,
    gap = 'gap-2.5',
}: {
    count?: number;
    label?: string;
    className?: string;
    gap?: string;
}) {
    return (
        <Loading label={label} className={cn('flex flex-col', gap, className)}>
            {Array.from({ length: count }, (_, i) => (
                <Bone key={i} style={{ width: boneWidth(i * 3 + 1, 1.1) }} />
            ))}
        </Loading>
    );
}

/**
 * A form: label and control pairs (settings sections, wizard steps).
 * @param props.fields how many fields
 */
export function SkeletonForm({
    fields = 4,
    label,
    className,
}: {
    fields?: number;
    label?: string;
    className?: string;
}) {
    return (
        <Loading label={label} className={cn('flex flex-col gap-4', className)}>
            {Array.from({ length: fields }, (_, i) => (
                <div key={i} className="flex flex-col gap-2">
                    <Bone className="h-2" style={{ width: boneWidth(i + 2, 0.35) }} strong />
                    <Bone className="h-7.5 w-full rounded-lg" />
                </div>
            ))}
        </Loading>
    );
}

/**
 * The centered loader for big areas (the Preview while its dev server starts, a canvas, a diff): a ring, what is
 * happening now, and an optional detail line (the last log line).
 * @param props.title the phase, e.g. "Compiling components (3/12)…"
 * @param props.detail a quieter line under it
 * @param props.icon an icon in the ring's place
 * @param props.immediate skip the delay (a boot that is known to take seconds)
 * @param props.progress 0..1 for a determinate bar under the title
 */
export function CenteredLoader({
    title,
    detail,
    icon: Icon,
    immediate,
    progress,
    className,
}: {
    title: string;
    detail?: React.ReactNode;
    icon?: LucideIcon;
    immediate?: boolean;
    progress?: number | null;
    className?: string;
}) {
    return (
        <Loading
            label={title}
            immediate={immediate}
            className={cn(
                'flex h-full min-h-32 flex-col items-center justify-center gap-3 px-8 text-center',
                className
            )}
        >
            <div className="flex size-10 items-center justify-center rounded-xl border bg-card shadow-xs/5">
                {Icon ? <Icon className="size-5 text-icon-muted" /> : <span className="loading-ring" aria-hidden />}
            </div>
            <div className="text-sm font-medium" data-forge-loading-title="">
                {title}
            </div>
            {typeof progress === 'number' && (
                <div className="h-1 w-40 overflow-hidden rounded-full bg-foreground/8" aria-hidden>
                    <div
                        className="h-full rounded-full bg-primary transition-[width] duration-300"
                        style={{ width: `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%` }}
                    />
                </div>
            )}
            {detail && (
                <div className="max-w-96 truncate font-mono text-2xs text-muted-foreground" title={String(detail)}>
                    {detail}
                </div>
            )}
        </Loading>
    );
}

/**
 * A failed load: what failed, the error, and Retry (never an endless "Loading…").
 * @param props.title what could not load, e.g. "Couldn't load the references"
 * @param props.error the error (its message is shown)
 * @param props.onRetry runs the request again
 * @param props.compact one line, for a sidebar or a small panel
 * @param props.actions extra buttons next to Retry
 */
export function LoadError({
    title,
    error,
    onRetry,
    compact,
    actions,
    className,
}: {
    title: string;
    error?: unknown;
    onRetry?: () => void;
    compact?: boolean;
    actions?: React.ReactNode;
    className?: string;
}) {
    const message = errorText(error);
    if (compact)
        return (
            <div role="alert" className={cn('flex items-center gap-2 px-2.5 py-1.5 text-xs', className)}>
                <CircleAlertIcon className="size-3.5 shrink-0 text-destructive-foreground" />
                <span className="min-w-0 flex-1 truncate text-muted-foreground" title={message || title}>
                    {title}
                </span>
                {onRetry && (
                    <button
                        type="button"
                        onClick={onRetry}
                        className="shrink-0 rounded-sm px-1 font-medium text-foreground hover:bg-accent"
                    >
                        Retry
                    </button>
                )}
            </div>
        );
    return (
        <div
            role="alert"
            className={cn('flex h-full flex-col items-center justify-center gap-2 px-8 py-6 text-center', className)}
        >
            <div className="mb-1 flex size-10 items-center justify-center rounded-xl border bg-card shadow-xs/5">
                <CircleAlertIcon className="size-5 text-destructive-foreground" />
            </div>
            <div className="text-sm font-medium">{title}</div>
            {message && (
                <div className="max-w-96 text-xs leading-normal break-words text-muted-foreground">{message}</div>
            )}
            {(onRetry || actions) && (
                <div className="mt-2 flex gap-2">
                    {onRetry && (
                        <Button size="sm" variant="outline" onClick={onRetry}>
                            <RotateCwIcon /> Retry
                        </Button>
                    )}
                    {actions}
                </div>
            )}
        </div>
    );
}

/**
 * The message of an error (tRPC, fetch, a string), or ''.
 * @param error anything thrown
 */
export function errorText(error: unknown): string {
    if (!error) return '';
    if (typeof error === 'string') return error;
    const m = (error as { message?: unknown }).message;
    return typeof m === 'string' ? m : String(error);
}

/**
 * What a query's area shows: its skeleton while the first load runs, the error with Retry when it failed, else the
 * content. A refetch keeps the content on screen.
 * @param props.query the query's state (TanStack Query's isLoading / error / refetch)
 * @param props.skeleton the loading state
 * @param props.errorTitle the failed state's title
 * @param props.compactError a one-line error (sidebars, small panels)
 * @param props.children the content
 */
export function QueryState({
    query,
    skeleton,
    errorTitle,
    compactError,
    children,
}: {
    query: { isLoading: boolean; error: unknown; refetch: () => unknown; data?: unknown };
    skeleton: React.ReactNode;
    errorTitle: string;
    compactError?: boolean;
    children: React.ReactNode;
}) {
    if (query.isLoading) return <>{skeleton}</>;
    if (query.error && query.data === undefined)
        return (
            <LoadError
                title={errorTitle}
                error={query.error}
                compact={compactError}
                onRetry={() => void query.refetch()}
            />
        );
    return <>{children}</>;
}

/**
 * A settings section while its data loads: the section title, then rows of a title, a description line and a
 * control at the right (the Settings pages' row shape).
 * @param props.rows how many rows
 */
export function SkeletonSettings({
    rows = 4,
    label,
    className,
}: {
    rows?: number;
    label?: string;
    className?: string;
}) {
    return (
        <Loading label={label || 'Loading settings…'} className={cn('flex flex-col gap-3', className)}>
            <Bone className="h-3 w-28" strong />
            <div className="flex flex-col rounded-xl border bg-card">
                {Array.from({ length: rows }, (_, i) => (
                    <div key={i} className="flex items-center gap-4 border-b px-4 py-3.5 last:border-b-0">
                        <div className="flex min-w-0 flex-1 flex-col gap-2">
                            <Bone style={{ width: boneWidth(i + 1, 0.45) }} strong />
                            <Bone className="h-2" style={{ width: boneWidth(i + 5, 0.75) }} />
                        </div>
                        <Bone className="h-6 w-24 rounded-md" />
                    </div>
                ))}
            </div>
        </Loading>
    );
}
