import * as React from 'react';
import { ChevronDownIcon, ChevronUpIcon } from 'lucide-react';
import { Button } from '../ui/button';
import { Tip } from '../ui/primitives';
import { cn } from '@/lib/utils';
import {
    MINIMAP_MIN_ITEMS,
    minimapHeightStyle,
    minimapIndexFromPointer,
    minimapMarkCount,
    minimapMarkIndex,
    minimapNavigationInteractive,
    minimapPreview,
    minimapTopPercent,
    type MinimapItem,
} from './minimap-items';

/**
 * The timeline minimap (the reference app's turn navigator): a column of 2px strips in the gutter left of the chat,
 * one per user message. Strips of turns in view are lit; hovering the rail magnifies the strips around the pointer
 * (a fisheye: full width at the pointer, then 2/3, 5/12 and 1/3) and shows a glass card with the message and the
 * start of its reply; a click scrolls there. Arrow keys, Home / End and Enter work once the rail has focus; the
 * previous / next turn buttons sit above and below it. Wheel turns over the rail scroll the timeline.
 */

/** How long a mouse-wheel glide takes (trackpads scroll natively). */
const WHEEL_GLIDE_MS = 150;
/** Pixel-mode wheel deltas whose legacy wheelDelta is 1× or 3× the delta come from precise devices. */
const PRECISE_RATIOS = [1, 3];

interface Glide {
    from: number;
    to: number;
    start: number;
    written: number;
    frame: number;
    stop: AbortController;
}
const glides = new WeakMap<HTMLElement, Glide>();

/** Stops a running glide on the element, returning it. */
function stopGlide(el: HTMLElement): Glide | undefined {
    const g = glides.get(el);
    if (!g) return undefined;
    cancelAnimationFrame(g.frame);
    g.stop.abort();
    glides.delete(el);
    return g;
}

/**
 * Eases the timeline by `distance` (ease-out cubic over 150ms); a new wheel turn mid-glide extends it, and a press
 * or key stops it. Scrolling the timeline elsewhere during a glide shifts it rather than fighting it.
 */
function glideBy(el: HTMLElement, distance: number) {
    const current = stopGlide(el);
    const top = el.scrollTop;
    const base = current ? current.to + top - current.written : top;
    const g: Glide = {
        from: top,
        to: Math.max(0, Math.min(el.scrollHeight - el.clientHeight, base + distance)),
        start: performance.now(),
        written: top,
        frame: 0,
        stop: new AbortController(),
    };
    for (const type of ['pointerdown', 'keydown'])
        window.addEventListener(type, () => stopGlide(el), { capture: true, signal: g.stop.signal });
    const step = (now: number) => {
        if (!el.isConnected) return void stopGlide(el);
        const drift = el.scrollTop - g.written;
        g.from += drift;
        g.to += drift;
        const t = Math.min(1, Math.max(0, (now - g.start) / WHEEL_GLIDE_MS));
        el.scrollTop = g.from + (g.to - g.from) * (1 - (1 - t) ** 3);
        g.written = el.scrollTop;
        if (t < 1) g.frame = requestAnimationFrame(step);
        else stopGlide(el);
    };
    g.frame = requestAnimationFrame(step);
    glides.set(el, g);
}

/**
 * Sends a wheel turn over the rail to the timeline: precise devices (and reduced motion) scroll by the delta at once,
 * mouse wheels glide. Ctrl+wheel (zoom) is left to the browser.
 * @param e the wheel event on the rail
 * @param timeline the timeline's scroll container
 */
export function forwardWheel(e: WheelEvent, timeline: HTMLElement) {
    if (e.defaultPrevented || e.ctrlKey || e.deltaY === 0) return;
    e.preventDefault();
    const unit =
        e.deltaMode === WheelEvent.DOM_DELTA_LINE
            ? 16
            : e.deltaMode === WheelEvent.DOM_DELTA_PAGE
              ? timeline.clientHeight
              : 1;
    const distance = e.deltaY * unit;
    const legacy = (e as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
    const precise =
        e.deltaMode === WheelEvent.DOM_DELTA_PIXEL &&
        (legacy === undefined || PRECISE_RATIOS.some((r) => Math.abs(legacy + r * e.deltaY) < 1));
    if (precise || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        stopGlide(timeline);
        timeline.scrollBy({ top: distance });
        return;
    }
    glideBy(timeline, distance);
}

/** Runs `onRelease` once the mouse buttons are up (a release outside the window may skip mouseup). */
function onButtonsReleased(onRelease: () => void) {
    const check = (e: MouseEvent) => {
        if (e.buttons !== 0) return;
        window.removeEventListener('mouseup', check);
        window.removeEventListener('mousemove', check);
        onRelease();
    };
    window.addEventListener('mouseup', check);
    window.addEventListener('mousemove', check);
}

export interface MinimapProps {
    items: ReadonlyArray<MinimapItem>;
    /** The gutter is wide enough to show the rail at rest (else it appears on hover, fine pointers only). */
    persistent: boolean;
    hitStrip: { left: number; width: number };
    /** The turn being read (for previous / next). */
    currentIndex: number | null;
    /** The timeline is scrolled to the very bottom (no next turn to go to). */
    atEnd: boolean;
    /** Strip elements by item id, so the timeline can mark the turns in view without re-rendering the rail. */
    stripMap: Map<string, HTMLSpanElement>;
    onWheel: (e: WheelEvent) => void;
    onSelect: (item: MinimapItem) => void;
}

/** The minimap rail; renders nothing for chats with fewer than two turns. */
export function Minimap({
    items,
    persistent,
    hitStrip,
    currentIndex,
    atEnd,
    stripMap,
    onWheel,
    onSelect,
}: MinimapProps) {
    const [active, setActive] = React.useState<number | null>(null);
    const [railHeight, setRailHeight] = React.useState(0);
    // A drag that starts outside the rail (selecting text) passes through it instead of scrubbing.
    const [passThrough, setPassThrough] = React.useState(false);
    const pressedOnRail = React.useRef(false);
    const rootRef = React.useRef<HTMLDivElement>(null);
    const railRef = React.useRef<HTMLDivElement>(null);
    const onWheelRef = React.useRef(onWheel);
    onWheelRef.current = onWheel;

    // Wheel listeners must be non-passive to take the scroll over (React's onWheel is passive).
    React.useEffect(() => {
        const el = rootRef.current;
        if (!el) return;
        const h = (e: WheelEvent) => onWheelRef.current(e);
        el.addEventListener('wheel', h, { passive: false });
        return () => el.removeEventListener('wheel', h);
    }, [items.length >= MINIMAP_MIN_ITEMS]);
    React.useEffect(() => {
        const el = railRef.current;
        if (!el) return;
        setRailHeight(el.getBoundingClientRect().height);
        const ro = new ResizeObserver(([entry]) => entry && setRailHeight(entry.contentRect.height));
        ro.observe(el);
        return () => ro.disconnect();
    }, [items.length >= MINIMAP_MIN_ITEMS]);

    if (items.length < MINIMAP_MIN_ITEMS) return null;

    const activeIndex = active !== null && active < items.length ? active : null;
    const activeItem = minimapPreview(activeIndex === null ? null : items[activeIndex] || null);
    const current = currentIndex !== null && currentIndex >= 0 && currentIndex < items.length ? currentIndex : null;
    const previous = current === null ? null : items[current - 1] || null;
    const next = current === null || atEnd ? null : items[current + 1] || null;
    const navigable = minimapNavigationInteractive(hitStrip.width) && !passThrough;

    // Strips that fit the rail; neighbors share one when it is too short.
    const markCount = minimapMarkCount(items.length, railHeight);
    const marks: MinimapItem[][] = Array.from({ length: markCount }, () => []);
    items.forEach((item, i) => marks[minimapMarkIndex(i, items.length, markCount)]?.push(item));
    const activeMark = activeIndex === null ? null : minimapMarkIndex(activeIndex, items.length, markCount);

    /** The item index under the pointer. */
    const fromPointer = (e: React.MouseEvent<HTMLElement>) => {
        const r = e.currentTarget.getBoundingClientRect();
        return minimapIndexFromPointer({ count: items.length, railTop: r.top, railHeight: r.height, y: e.clientY });
    };
    const move = (delta: number) => setActive((c) => Math.max(0, Math.min(items.length - 1, (c ?? 0) + delta)));

    return (
        <div
            ref={rootRef}
            data-testid="timeline-minimap"
            className={cn(
                'group/minimap pointer-events-none absolute top-0 bottom-0 left-0 z-40 w-18',
                persistent
                    ? 'opacity-100'
                    : 'hidden opacity-0 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100 [@media(pointer:fine)]:block'
            )}
        >
            <div className="relative h-full w-full select-none">
                <div
                    ref={railRef}
                    className={cn(
                        'absolute top-1/2 -translate-y-1/2',
                        hitStrip.width > 0 && !passThrough ? 'pointer-events-auto' : 'pointer-events-none'
                    )}
                    style={{ height: minimapHeightStyle(items.length), left: hitStrip.left, width: hitStrip.width }}
                    onMouseDown={() => {
                        if (pressedOnRail.current) return;
                        pressedOnRail.current = true;
                        onButtonsReleased(() => (pressedOnRail.current = false));
                    }}
                    onMouseMove={(e) => {
                        if (e.buttons === 0 || pressedOnRail.current || passThrough) return;
                        setPassThrough(true);
                        onButtonsReleased(() => setPassThrough(false));
                    }}
                >
                    <TurnButton
                        direction="previous"
                        disabled={!previous}
                        interactive={navigable}
                        onClick={() => previous && onSelect(previous)}
                    />
                    <button
                        type="button"
                        aria-label={`Jump to message: ${activeItem?.userText ?? 'User message'}`}
                        className="absolute inset-y-0 left-0 w-full cursor-pointer bg-transparent before:absolute before:inset-x-0 before:-inset-y-1 before:content-[''] focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset"
                        onBlur={() => setActive(null)}
                        onFocus={() => setActive((c) => c ?? current ?? 0)}
                        onMouseLeave={() => setActive(null)}
                        onMouseMove={(e) => {
                            if (e.buttons !== 0 && !pressedOnRail.current) return;
                            setActive(fromPointer(e));
                        }}
                        // Keeps focus where it was (the composer) on a click.
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => {
                            const i = fromPointer(e);
                            const item = i === null ? null : items[i];
                            if (item) onSelect(item);
                            e.currentTarget.blur();
                        }}
                        onKeyDown={(e) => {
                            const keys: Record<string, () => void> = {
                                ArrowDown: () => move(1),
                                ArrowUp: () => move(-1),
                                Home: () => setActive(0),
                                End: () => setActive(items.length - 1),
                                Enter: () => activeIndex !== null && onSelect(items[activeIndex]!),
                                ' ': () => activeIndex !== null && onSelect(items[activeIndex]!),
                            };
                            const run = keys[e.key];
                            if (!run) return;
                            e.preventDefault();
                            run();
                        }}
                    >
                        {marks.map((group, i) => {
                            const distance = activeMark === null ? null : Math.abs(i - activeMark);
                            return (
                                // Only transform and opacity animate: in-view flags change on every scroll tick.
                                <span
                                    key={group[0]?.id ?? i}
                                    aria-hidden
                                    data-minimap-strip
                                    data-in-view="false"
                                    ref={(node) => {
                                        if (!node) return;
                                        for (const item of group) stripMap.set(item.id, node);
                                        return () => {
                                            for (const item of group)
                                                if (stripMap.get(item.id) === node) stripMap.delete(item.id);
                                        };
                                    }}
                                    style={{ top: `${minimapTopPercent(i, markCount)}%` }}
                                    className={cn(
                                        'pointer-events-none absolute left-0 h-0.5 w-6 origin-left -translate-y-1/2 rounded-full transition-transform duration-150 after:absolute after:inset-0 after:rounded-full after:bg-foreground/55 after:opacity-0 after:transition-opacity after:duration-150 data-[in-view=true]:after:opacity-100',
                                        distance === 0 ? 'bg-muted-foreground/60' : 'bg-muted-foreground/25',
                                        distance === 0
                                            ? 'scale-x-100'
                                            : distance === 1
                                              ? 'scale-x-[0.667]'
                                              : distance === 2
                                                ? 'scale-x-[0.417]'
                                                : 'scale-x-[0.333]'
                                    )}
                                />
                            );
                        })}
                        {activeItem && (
                            // Display only: it overlaps the messages while the strip keeps tracking beneath it.
                            <span
                                className="pointer-events-none absolute left-8 w-80 -translate-y-1/2"
                                style={{ top: `${minimapTopPercent(activeIndex!, items.length)}%` }}
                            >
                                <span className="glass block rounded-xl p-3 text-left text-popover-foreground shadow-xl shadow-black/25">
                                    <span className="block max-w-full truncate text-sm leading-5 font-medium">
                                        {activeItem.userText ?? 'User message'}
                                    </span>
                                    {activeItem.assistantText && (
                                        <span className="mt-1 line-clamp-3 max-h-[3.75rem] overflow-hidden text-sm leading-5 text-muted-foreground">
                                            {activeItem.assistantText}
                                        </span>
                                    )}
                                </span>
                            </span>
                        )}
                    </button>
                    <TurnButton
                        direction="next"
                        disabled={!next}
                        interactive={navigable}
                        onClick={() => next && onSelect(next)}
                    />
                </div>
            </div>
        </div>
    );
}

/** Previous / next turn: a chevron above or below the rail, shown when hovered or focused. */
function TurnButton({
    direction,
    disabled,
    interactive,
    onClick,
}: {
    direction: 'previous' | 'next';
    disabled: boolean;
    interactive: boolean;
    onClick: () => void;
}) {
    const prev = direction === 'previous';
    const label = prev ? 'Previous turn' : 'Next turn';
    const Icon = prev ? ChevronUpIcon : ChevronDownIcon;
    return (
        <span
            className={cn(
                'absolute left-1 z-10 inline-flex -translate-x-1/2 opacity-0 transition-opacity duration-150 focus-within:opacity-100 hover:opacity-100',
                interactive ? 'pointer-events-auto' : 'pointer-events-none',
                prev ? 'bottom-[calc(100%+6px)]' : 'top-[calc(100%+6px)]'
            )}
        >
            <Tip label={label} side={prev ? 'top' : 'bottom'}>
                <Button
                    aria-label={label}
                    disabled={disabled}
                    onClick={onClick}
                    variant="ghost-muted"
                    className="size-5 p-0"
                >
                    <Icon className="size-4 text-foreground/90" />
                </Button>
            </Tip>
        </span>
    );
}
