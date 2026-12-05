/**
 * Resize drags (client/lib/drag.ts): the handle captures the pointer, only that pointer moves the drag, and the drag
 * ends once on pointerup, pointercancel, a lost capture, a lost window or Escape, with the iframe guard on <html>
 * set for its whole length and removed after. A fake window and handle stand in for the DOM.
 *
 *   bun run test/drag.ts
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DRAG_ATTR, startDrag, type DragEnv } from '#src/client/lib/drag.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra)})` : ''}`);
};

/** A target that keeps its listeners and can fire them. */
function target() {
    const ls = new Map<string, Set<(e: any) => void>>();
    return {
        ls,
        addEventListener: (t: string, f: any) => (ls.get(t) || ls.set(t, new Set()).get(t)!).add(f),
        removeEventListener: (t: string, f: any) => ls.get(t)?.delete(f),
        fire: (t: string, e: any = {}) => [...(ls.get(t) || [])].forEach((f) => f(e)),
        count: () => [...ls.values()].reduce((n, s) => n + s.size, 0),
    };
}
/** A fresh drag with a fake window, <html> and handle. */
function setup() {
    const win = target();
    const attrs = new Map<string, string>();
    const root = {
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        removeAttribute: (k: string) => attrs.delete(k),
    };
    const handle = Object.assign(target(), {
        captured: [] as number[],
        released: [] as number[],
        setPointerCapture: (id: number) => handle.captured.push(id),
        releasePointerCapture: (id: number) => handle.released.push(id),
    });
    const moves: number[] = [];
    const ends: boolean[] = [];
    const stop = startDrag(
        { pointerId: 7, currentTarget: handle as any, preventDefault: () => {} },
        'col-resize',
        { onMove: (e) => moves.push(e.clientX), onEnd: (c) => ends.push(c) },
        { window: win as any, root: root as any } as DragEnv
    );
    return { win, attrs, handle, moves, ends, stop };
}

{
    const d = setup();
    ok('the handle captures the pointer', d.handle.captured[0] === 7);
    ok(
        'iframes are guarded while dragging (the attribute carries the cursor)',
        d.attrs.get(DRAG_ATTR) === 'col-resize'
    );
    d.win.fire('pointermove', { pointerId: 7, clientX: 100 });
    d.win.fire('pointermove', { pointerId: 9, clientX: 999 });
    ok('only the dragging pointer moves it', d.moves.join() === '100');
    d.win.fire('pointerup', { pointerId: 9 });
    ok('another pointer going up does not end it', d.ends.length === 0);
    d.win.fire('pointerup', { pointerId: 7 });
    ok('pointerup ends it, not cancelled', d.ends.join() === 'false');
    ok(
        'everything is cleaned up',
        d.win.count() === 0 && d.handle.count() === 0 && !d.attrs.has(DRAG_ATTR) && d.handle.released[0] === 7
    );
    d.handle.fire('lostpointercapture');
    d.win.fire('pointermove', { pointerId: 7, clientX: 5 });
    ok('it ends once and moves stop after', d.ends.length === 1 && d.moves.length === 1);
}
for (const [name, fire] of [
    ['pointercancel', (d: ReturnType<typeof setup>) => d.win.fire('pointercancel', { pointerId: 7 })],
    ['a lost window (blur)', (d: ReturnType<typeof setup>) => d.win.fire('blur')],
    ['Escape', (d: ReturnType<typeof setup>) => d.win.fire('keydown', { key: 'Escape' })],
    ['the early stop (unmount)', (d: ReturnType<typeof setup>) => d.stop()],
] as const) {
    const d = setup();
    fire(d);
    ok(
        `${name} ends it as cancelled and cleans up`,
        d.ends.join() === 'true' && d.win.count() === 0 && !d.attrs.has(DRAG_ATTR)
    );
}
{
    const d = setup();
    d.win.fire('keydown', { key: 'a' });
    ok('other keys leave it running', d.ends.length === 0);
    d.handle.fire('lostpointercapture');
    ok(
        'a lost capture (released over an iframe or elsewhere) ends it',
        d.ends.join() === 'false' && !d.attrs.has(DRAG_ATTR)
    );
}
const css = readFileSync(join(import.meta.dir, '..', 'src', 'client', 'styles.css'), 'utf8');
ok(
    'styles.css turns iframes off while dragging',
    /html\[data-forge-dragging\] iframe \{\s*pointer-events: none !important;/.test(css)
);
const files = ['right-panel.tsx', 'sidebar.tsx', 'terminal-panel.tsx', 'files/explorer-pane.tsx'];
ok(
    'every resizer uses startDrag (no bare window pointerup left)',
    files.every((f) => {
        const s = readFileSync(join(import.meta.dir, '..', 'src', 'client', 'components', f), 'utf8');
        return s.includes('startDrag(') && !s.includes("addEventListener('pointerup'");
    })
);

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
