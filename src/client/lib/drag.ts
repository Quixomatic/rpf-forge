/**
 * One pointer drag (every resize handle in Forge: the sidebar, the right panel, the terminal drawer, the file
 * explorer). An iframe under the pointer (the Preview, Compare, the component stage) takes the pointer events into
 * its own document, so a plain window listener never sees the pointerup and the drag sticks until the next click.
 *
 * The drag therefore, after T3 Code's viewport resize (`apps/web/src/browser/useBrowserViewportResize.ts`):
 * captures the pointer on the handle (`setPointerCapture`), follows only that pointer id on the window, and ends on
 * pointerup, pointercancel or lostpointercapture. On top of T3's: every iframe stops taking pointer events while the
 * drag runs (an attribute on <html> that styles.css turns into `pointer-events: none` on iframes, the drag's cursor
 * everywhere and no text selection), and the drag also ends when the window loses focus or on Escape.
 */

/** The attribute on <html> while a drag runs (its value is the cursor). styles.css keys off it. */
export const DRAG_ATTR = 'data-forge-dragging';

/** What a drag reports. */
export interface DragHandlers {
    /** Each move of the dragging pointer. */
    onMove: (e: PointerEvent) => void;
    /** Once, when the drag ends: `cancelled` for Escape, a lost window or a cancelled pointer. */
    onEnd?: (cancelled: boolean) => void;
}

/** The globals a drag touches (tests pass their own). */
export interface DragEnv {
    window: Pick<Window, 'addEventListener' | 'removeEventListener'>;
    root: Pick<HTMLElement, 'setAttribute' | 'removeAttribute'>;
}

/** The pointerdown fields a drag needs. */
export interface DragStart {
    pointerId: number;
    button?: number;
    currentTarget: EventTarget | null;
    preventDefault?: () => void;
}

/**
 * Starts a drag from a handle's pointerdown.
 * @param e the pointerdown (React's or the DOM's)
 * @param cursor the cursor during the drag ('col-resize', 'row-resize')
 * @param h the move and end handlers
 * @param env the globals (default: this page's)
 * @returns ends the drag early (as cancelled), e.g. on unmount
 */
export function startDrag(
    e: DragStart,
    cursor: string,
    h: DragHandlers,
    env: DragEnv = { window, root: document.documentElement }
): () => void {
    e.preventDefault?.();
    const id = e.pointerId;
    const handle = e.currentTarget as (Element & Partial<Pick<Element, 'setPointerCapture'>>) | null;
    try {
        handle?.setPointerCapture?.(id);
    } catch {
        // A pointer that is already up (or a synthetic event) can't be captured: the window listeners still end it.
    }
    env.root.setAttribute(DRAG_ATTR, cursor);
    let over = false;
    const move = (ev: PointerEvent) => {
        if (ev.pointerId === id) h.onMove(ev);
    };
    const up = (ev: PointerEvent) => {
        if (ev.pointerId === id) end(false);
    };
    const cancel = (ev: PointerEvent) => {
        if (ev.pointerId === id) end(true);
    };
    const lost = () => end(false);
    const blur = () => end(true);
    const key = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') end(true);
    };
    /** Ends the drag once: listeners off, capture released, iframes back. */
    function end(cancelled: boolean) {
        if (over) return;
        over = true;
        env.window.removeEventListener('pointermove', move as EventListener);
        env.window.removeEventListener('pointerup', up as EventListener);
        env.window.removeEventListener('pointercancel', cancel as EventListener);
        env.window.removeEventListener('blur', blur);
        env.window.removeEventListener('keydown', key as EventListener, true);
        handle?.removeEventListener?.('lostpointercapture', lost);
        try {
            handle?.releasePointerCapture?.(id);
        } catch {
            // Already released by the pointerup.
        }
        env.root.removeAttribute(DRAG_ATTR);
        h.onEnd?.(cancelled);
    }
    env.window.addEventListener('pointermove', move as EventListener);
    env.window.addEventListener('pointerup', up as EventListener);
    env.window.addEventListener('pointercancel', cancel as EventListener);
    env.window.addEventListener('blur', blur);
    env.window.addEventListener('keydown', key as EventListener, true);
    handle?.addEventListener?.('lostpointercapture', lost);
    return () => end(true);
}
