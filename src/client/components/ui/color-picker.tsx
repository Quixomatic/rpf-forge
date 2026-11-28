import * as React from 'react';
import { PlusIcon, XIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from './button';
import { Input } from './form';
import { PopoverClose, PopoverContent, PopoverRoot, PopoverTrigger } from './primitives';

/**
 * The accent color picker of the provider editor (the reference app's provider accent control): a swatch button that
 * opens a saturation / value plane, a hue slider and a hex field, with "Add color" for a first color and "Clear
 * color" once one is set. Pointer drags preview and commit once on release, so a drag saves once; keyboard steps
 * commit at once.
 */

/** A color in hue (0–360), saturation and value (0–1). */
export interface Hsv {
    h: number;
    s: number;
    v: number;
}

const FALLBACK = '#2563eb';

/**
 * `#rrggbb` → HSV.
 * @param hex a six-digit hex color
 */
export function hexToHsv(hex: string): Hsv {
    const r = parseInt(hex.slice(1, 3), 16) / 255;
    const g = parseInt(hex.slice(3, 5), 16) / 255;
    const b = parseInt(hex.slice(5, 7), 16) / 255;
    const max = Math.max(r, g, b);
    const d = max - Math.min(r, g, b);
    let h = 0;
    if (d) {
        if (max === r) h = ((g - b) / d) % 6;
        else if (max === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        h = (h * 60 + 360) % 360;
    }
    return { h, s: max ? d / max : 0, v: max };
}

/**
 * HSV → `#rrggbb` (lowercase).
 * @param c the color
 */
export function hsvToHex({ h, s, v }: Hsv): string {
    const f = (n: number) => {
        const k = (n + h / 60) % 6;
        return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
    };
    return (
        '#' +
        [f(5), f(3), f(1)]
            .map((x) =>
                Math.round(x * 255)
                    .toString(16)
                    .padStart(2, '0')
            )
            .join('')
    );
}

const clamp = (x: number) => Math.min(1, Math.max(0, x));

/**
 * Tracks a pointer drag over an element and reports positions as 0–1 fractions.
 * @param onMove called with the pointer's x and y fractions while pressed
 * @param onEnd called once when the pointer is released
 */
function useDrag(onMove: (x: number, y: number) => void, onEnd: () => void) {
    return (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        const el = e.currentTarget;
        el.setPointerCapture(e.pointerId);
        const at = (ev: { clientX: number; clientY: number }) => {
            const r = el.getBoundingClientRect();
            onMove(clamp((ev.clientX - r.left) / r.width), clamp((ev.clientY - r.top) / r.height));
        };
        at(e);
        const move = (ev: PointerEvent) => at(ev);
        const up = () => {
            el.removeEventListener('pointermove', move);
            el.removeEventListener('pointerup', up);
            el.removeEventListener('pointercancel', up);
            onEnd();
        };
        el.addEventListener('pointermove', move);
        el.addEventListener('pointerup', up);
        el.addEventListener('pointercancel', up);
    };
}

/** The picker's panel: plane, hue slider, hex field. */
function ColorPanel({
    value,
    onPreview,
    onCommit,
    showAdd,
}: {
    value: string;
    onPreview: (hex: string) => void;
    onCommit: (hex: string) => void;
    showAdd: boolean;
}) {
    const [hsv, setHsv] = React.useState(() => hexToHsv(value));
    const [hexDraft, setHexDraft] = React.useState<string | null>(null);
    const current = hsvToHex(hsv);
    // The newest dragged color; null when no drag is in progress (keyboard steps commit immediately).
    const drag = React.useRef<string | null>(null);
    const change = (next: Hsv, dragging: boolean) => {
        setHsv(next);
        const hex = hsvToHex(next);
        if (!dragging) return onCommit(hex);
        drag.current = hex;
        onPreview(hex);
    };
    const end = () => {
        const hex = drag.current;
        drag.current = null;
        if (hex) onCommit(hex);
    };
    const plane = useDrag((x, y) => change({ ...hsv, s: x, v: 1 - y }, true), end);
    const hue = useDrag((x) => change({ ...hsv, h: x * 360 }, true), end);
    const step = (e: React.KeyboardEvent, axis: 'plane' | 'hue') => {
        const d = e.shiftKey ? 0.1 : 0.01;
        const k = e.key;
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(k)) return;
        e.preventDefault();
        if (axis === 'hue') {
            const dh = (k === 'ArrowLeft' || k === 'ArrowDown' ? -1 : 1) * d * 360;
            change({ ...hsv, h: (hsv.h + dh + 360) % 360 }, false);
        } else if (k === 'ArrowLeft' || k === 'ArrowRight') {
            change({ ...hsv, s: clamp(hsv.s + (k === 'ArrowLeft' ? -d : d)) }, false);
        } else change({ ...hsv, v: clamp(hsv.v + (k === 'ArrowDown' ? -d : d)) }, false);
    };
    return (
        <div className="w-56">
            <div
                role="slider"
                tabIndex={0}
                aria-label="Accent color"
                aria-valuetext={current}
                onPointerDown={plane}
                onKeyDown={(e) => step(e, 'plane')}
                className="relative h-36 cursor-crosshair outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                style={{
                    backgroundColor: `hsl(${hsv.h} 100% 50%)`,
                    backgroundImage:
                        'linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, transparent)',
                }}
            >
                <span
                    aria-hidden
                    className="pointer-events-none absolute size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgb(0_0_0/30%)]"
                    style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, backgroundColor: current }}
                />
            </div>
            <div className="grid gap-3 p-3">
                <div
                    role="slider"
                    tabIndex={0}
                    aria-label="Accent color hue"
                    aria-valuemin={0}
                    aria-valuemax={360}
                    aria-valuenow={Math.round(hsv.h)}
                    onPointerDown={hue}
                    onKeyDown={(e) => step(e, 'hue')}
                    className="relative h-3 cursor-pointer rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    style={{
                        background:
                            'linear-gradient(to right, #f00 0%, #ff0 17%, #0f0 33%, #0ff 50%, #00f 67%, #f0f 83%, #f00 100%)',
                    }}
                >
                    <span
                        aria-hidden
                        className="pointer-events-none absolute top-1/2 size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgb(0_0_0/30%)]"
                        style={{ left: `${(hsv.h / 360) * 100}%`, backgroundColor: `hsl(${hsv.h} 100% 50%)` }}
                    />
                </div>
                <Input
                    size="compact"
                    mono
                    spellCheck={false}
                    aria-label="Custom hex accent color"
                    value={hexDraft ?? current}
                    onChange={(e) => {
                        const next = e.target.value;
                        setHexDraft(next);
                        if (!/^#[\da-f]{6}$/i.test(next)) return;
                        setHsv(hexToHsv(next));
                        onCommit(next.toLowerCase());
                    }}
                    onBlur={() => setHexDraft(null)}
                />
                {showAdd && (
                    <PopoverClose
                        render={
                            <Button size="sm" onClick={() => onCommit(current)}>
                                Add color
                            </Button>
                        }
                    />
                )}
            </div>
        </div>
    );
}

/**
 * The accent swatch button and its popover.
 * @param name the provider's display name (labels)
 * @param value the saved accent ('' or undefined: none)
 * @param onCommit saves a color ('' clears it)
 */
export function AccentColorPicker({
    name,
    value,
    onCommit,
}: {
    name: string;
    value: string | undefined;
    onCommit: (hex: string) => void;
}) {
    const saved = value && /^#[0-9a-f]{6}$/i.test(value) ? value : '';
    // A dragged, not yet saved color shows on the swatch; the saved value takes over once it lands.
    const [draft, setDraft] = React.useState<{ color: string; base: string; previewing: boolean } | null>(null);
    if (draft && draft.base !== saved) setDraft(null);
    const shown = draft ? draft.color : saved;
    const commit = (hex: string) => {
        setDraft({ color: hex, base: saved, previewing: false });
        onCommit(hex);
    };
    return (
        <PopoverRoot
            onOpenChange={(open) => {
                // Closing mid-preview saves what the swatch shows.
                if (!open && draft?.previewing) commit(draft.color);
            }}
        >
            <PopoverTrigger
                render={
                    <Button
                        size="icon-sm"
                        variant="ghost-muted"
                        className={cn(shown && 'border border-border/60')}
                        style={shown ? { backgroundColor: shown } : undefined}
                        aria-label={shown ? `Change accent color for ${name}` : `Add accent color for ${name}`}
                        title="Accent color"
                    />
                }
            >
                {shown ? <span className="sr-only">Change accent color</span> : <PlusIcon aria-hidden />}
            </PopoverTrigger>
            <PopoverContent>
                <ColorPanel
                    value={shown || FALLBACK}
                    onPreview={(hex) => setDraft({ color: hex, base: saved, previewing: true })}
                    onCommit={commit}
                    showAdd={!saved}
                />
                {saved && (
                    <div className="border-t border-border/60 p-1">
                        <PopoverClose
                            render={
                                <Button
                                    size="sm"
                                    variant="ghost-muted"
                                    className="w-full justify-start"
                                    onClick={() => commit('')}
                                >
                                    <XIcon aria-hidden /> Clear color
                                </Button>
                            }
                        />
                    </div>
                )}
            </PopoverContent>
        </PopoverRoot>
    );
}
