import * as React from 'react';

/**
 * The file tree column to the right of an open file (the reference app's explorer pane): 256px by default, resizable
 * from its left edge between 160px and 560px (and never so wide the file gets under 256px), the width remembered.
 * Without `resizable` it fills the row (the Files tab on its own).
 */

const MIN = 160;
const MAX = 560;
const CONTENT_MIN = 256;
const KEY = 'forge.fileExplorerWidth';

/** The remembered width, or the default. */
function savedWidth(): number {
    const n = Number(localStorage.getItem(KEY));
    return Number.isFinite(n) && n >= MIN ? n : 256;
}

/**
 * The pane.
 * @param resizable a column with a drag handle (beside a file); otherwise it fills the row
 */
export function ExplorerPane({ resizable, children }: { resizable: boolean; children: React.ReactNode }) {
    const [width, setWidth] = React.useState(savedWidth);
    const [max, setMax] = React.useState(MAX);
    const ref = React.useRef<HTMLElement>(null);

    // The row's width caps the pane, so the file keeps its minimum.
    React.useEffect(() => {
        const row = ref.current?.parentElement;
        if (!row || !resizable) return;
        const measure = () => setMax(Math.max(MIN, Math.min(MAX, row.clientWidth - CONTENT_MIN)));
        measure();
        const ro = new ResizeObserver(measure);
        ro.observe(row);
        return () => ro.disconnect();
    }, [resizable]);

    const set = (w: number) => {
        const next = Math.round(Math.min(max, Math.max(MIN, w)));
        setWidth(next);
        localStorage.setItem(KEY, String(next));
    };
    const onDown = (e: React.PointerEvent) => {
        e.preventDefault();
        const startX = e.clientX;
        const start = Math.min(width, max);
        // Dragging left widens the pane (it hangs off the right edge).
        const move = (ev: PointerEvent) => set(start + (startX - ev.clientX));
        const up = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
            document.body.style.cursor = '';
        };
        document.body.style.cursor = 'col-resize';
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
    };
    const shown = Math.min(width, max);
    return (
        <aside
            ref={ref}
            aria-label="File explorer"
            className={
                resizable
                    ? 'relative flex min-h-0 min-w-0 shrink-0 border-l border-border/60 bg-background'
                    : 'relative flex min-h-0 min-w-0 flex-1 bg-background'
            }
            style={resizable ? { width: shown } : undefined}
        >
            {resizable && (
                <div
                    role="separator"
                    aria-label="Resize file explorer"
                    aria-orientation="vertical"
                    aria-valuenow={shown}
                    aria-valuemin={MIN}
                    aria-valuemax={max}
                    tabIndex={0}
                    onPointerDown={onDown}
                    onKeyDown={(e) => {
                        if (e.altKey || e.ctrlKey || e.metaKey) return;
                        const next =
                            e.key === 'ArrowLeft'
                                ? shown + 16
                                : e.key === 'ArrowRight'
                                  ? shown - 16
                                  : e.key === 'Home'
                                    ? MIN
                                    : e.key === 'End'
                                      ? max
                                      : null;
                        if (next === null) return;
                        e.preventDefault();
                        e.stopPropagation();
                        set(next);
                    }}
                    className="group absolute top-0 -left-1.5 z-10 flex h-full w-3 cursor-col-resize justify-center outline-none"
                >
                    <div className="h-full w-0.5 transition-colors group-hover:bg-border group-focus-visible:bg-ring" />
                </div>
            )}
            {children}
        </aside>
    );
}
