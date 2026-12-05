import { CircleCheckIcon, CircleDashedIcon, CircleXIcon, ListChecksIcon, RecycleIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { PHASE_STATE_LABEL, type PhaseSegment, type PhaseState, type PlanSummary } from '@/lib/plan-progress';
import { Tip } from './ui/primitives';

/**
 * The Build plan tab's progress at a glance: a stepped bar with one segment per phase, and the summary chips under
 * it. The bar follows T3 Code's share bar (`apps/web/src/components/usage/UsageShareBar.tsx`): a thin row of
 * rounded segments with a small gap, a hover tooltip per segment and a legend that carries the words, so the bar
 * itself stays quiet. Ours sizes segments by item count, fills each by its ticked items, and a click scrolls to the
 * phase.
 */

/** The fill of each state (the track behind is the muted bone). */
const FILL: Record<PhaseState, string> = {
    done: 'bg-success',
    progress: 'bg-primary',
    failing: 'bg-destructive',
    blocked: 'bg-warning',
    todo: 'bg-transparent',
};

/** The legend's swatch per state. */
const SWATCH: Record<PhaseState, string> = {
    done: 'bg-success',
    progress: 'bg-primary',
    failing: 'bg-destructive',
    blocked: 'bg-warning',
    todo: 'bg-foreground/12',
};

/**
 * How much of a segment is filled: done and failing segments are full (their color is the news), the others by
 * their ticked items (a blocked phase is ticked but waits on its checks).
 * @param s the segment
 */
function fillFraction(s: PhaseSegment): number {
    if (s.state === 'done' || s.state === 'failing' || s.state === 'blocked') return 1;
    if (!s.total) return 0;
    return s.done / s.total;
}

/**
 * The hover card of a segment: the phase, its state, its items and its parity results.
 * @param props.s the segment
 */
function SegmentCard({ s }: { s: PhaseSegment }) {
    const parityTotal = s.parity.pass + s.parity.fail + s.parity.open;
    return (
        <span className="block min-w-48 py-0.5">
            <span className="block font-medium text-foreground">
                Phase {s.id}
                {s.title ? `: ${s.title}` : ''}
            </span>
            <span className="mt-0.5 flex items-center gap-1.5 text-muted-foreground">
                <span aria-hidden className={cn('size-2 rounded-xs', SWATCH[s.state])} />
                {PHASE_STATE_LABEL[s.state]}
                {s.current ? ' · building now' : ''}
            </span>
            <span className="mt-1 block text-muted-foreground tabular-nums">
                {s.done}/{s.total} items
            </span>
            {parityTotal > 0 && (
                <span className="block text-muted-foreground tabular-nums">
                    Parity: {s.parity.pass} passed
                    {s.parity.fail ? `, ${s.parity.fail} failing` : ''}
                    {s.parity.open ? `, ${s.parity.open} to check` : ''}
                </span>
            )}
        </span>
    );
}

/**
 * The stepped progress bar: one segment per phase, wide by its item count, colored by its state; hover shows the
 * phase card, a click (or Enter) scrolls to the phase.
 * @param props.segments the plan's segments (planSegments)
 * @param props.onSelect scrolls to a phase
 */
export function PlanProgressBar({
    segments,
    onSelect,
}: {
    segments: PhaseSegment[];
    onSelect: (phaseId: string) => void;
}) {
    if (!segments.length) return null;
    const states = (Object.keys(PHASE_STATE_LABEL) as PhaseState[]).filter((st) =>
        segments.some((s) => s.state === st)
    );
    return (
        <div className="flex min-w-0 flex-col gap-1.5" data-forge-plan-progress="">
            <div role="list" aria-label="Phases" className="flex h-2.5 gap-0.5">
                {segments.map((s) => (
                    <div
                        key={s.id}
                        role="listitem"
                        className="flex min-w-3"
                        style={{ flex: `${Math.max(1, s.total)} 1 0` }}
                    >
                        <Tip side="bottom" label={<SegmentCard s={s} />}>
                            <button
                                type="button"
                                onClick={() => onSelect(s.id)}
                                aria-label={`Phase ${s.id}${s.title ? `: ${s.title}` : ''}, ${PHASE_STATE_LABEL[s.state]}, ${s.done} of ${s.total} items`}
                                data-state={s.state}
                                className={cn(
                                    'relative h-full w-full cursor-pointer overflow-hidden rounded-xs bg-foreground/10 outline-none transition-[filter] hover:brightness-110 focus-visible:ring-2 focus-visible:ring-ring',
                                    s.current && 'ring-1 ring-primary/60 ring-offset-1 ring-offset-background'
                                )}
                            >
                                <span
                                    aria-hidden
                                    className={cn('absolute inset-y-0 left-0', FILL[s.state])}
                                    style={{ width: `${Math.round(fillFraction(s) * 100)}%` }}
                                />
                            </button>
                        </Tip>
                    </div>
                ))}
            </div>
            <ul aria-label="Phase states" className="flex flex-wrap gap-x-3 gap-y-0.5 text-2xs">
                {states.map((st) => (
                    <li key={st} className="flex items-center gap-1 text-muted-foreground">
                        <span aria-hidden className={cn('size-2 rounded-xs', SWATCH[st])} />
                        {PHASE_STATE_LABEL[st]}
                        <span className="text-foreground tabular-nums">
                            {segments.filter((s) => s.state === st).length}
                        </span>
                    </li>
                ))}
            </ul>
        </div>
    );
}

/**
 * The summary chips under the bar: items, parity and reuse, each a button to its section (the numbers that used to
 * sit at the bottom of a long plan stay on screen).
 * @param props.summary the plan's totals
 * @param props.reusePercent placements reusing existing components (null: no reuse report yet)
 * @param props.onParity scrolls to the parity checklist
 * @param props.onReuse scrolls to the reuse report
 */
export function PlanSummaryChips({
    summary,
    reusePercent,
    onParity,
    onReuse,
}: {
    summary: PlanSummary;
    reusePercent: number | null;
    onParity?: () => void;
    onReuse?: () => void;
}) {
    const chip =
        'inline-flex h-6 items-center gap-1 rounded-md border border-border/70 bg-card px-1.5 text-xs tabular-nums shadow-xs/5';
    const p = summary.parity;
    return (
        <div className="flex flex-wrap items-center gap-1.5" data-forge-plan-summary="">
            <span className={chip} title="Phase items ticked in the plan file">
                <ListChecksIcon className="size-3.5 text-icon-muted" />
                <span className="text-foreground">
                    {summary.items.done}/{summary.items.total}
                </span>
                <span className="text-muted-foreground">items</span>
            </span>
            {p.total > 0 && (
                <button
                    type="button"
                    onClick={onParity}
                    className={cn(chip, 'cursor-pointer hover:bg-accent')}
                    aria-label={`Parity checklist: ${p.pass} passed, ${p.fail} failing, ${p.open} to check`}
                >
                    <span className="text-muted-foreground">Parity</span>
                    <span className="inline-flex items-center gap-0.5 text-success-foreground">
                        <CircleCheckIcon className="size-3" />
                        {p.pass}
                    </span>
                    {p.fail > 0 && (
                        <span className="inline-flex items-center gap-0.5 text-destructive-foreground">
                            <CircleXIcon className="size-3" />
                            {p.fail}
                        </span>
                    )}
                    {p.open > 0 && (
                        <span className="inline-flex items-center gap-0.5 text-muted-foreground">
                            <CircleDashedIcon className="size-3" />
                            {p.open}
                        </span>
                    )}
                </button>
            )}
            {reusePercent !== null && (
                <button
                    type="button"
                    onClick={onReuse}
                    className={cn(chip, 'cursor-pointer hover:bg-accent')}
                    aria-label={`Reuse: ${reusePercent}% of placements reuse existing components`}
                >
                    <RecycleIcon className="size-3.5 text-icon-muted" />
                    <span className="text-foreground">{reusePercent}%</span>
                    <span className="text-muted-foreground">reuse</span>
                </button>
            )}
        </div>
    );
}
