import * as React from 'react';
import { Menu as M } from '@base-ui/react/menu';
import { Bone, boneWidth, Loading } from '#src/client/components/ui/loading';
import { Tip } from '#src/client/components/ui/primitives';
import { cn } from '@/lib/utils';

/**
 * Shared chrome of the file surfaces (the File tab, the Files tab and its explorer column): the 40px subheader, its
 * icon actions (plain or pressed toggles), the loading and failure states, and a menu that opens at a point (the
 * right-click menus of tabs and tree rows).
 */

/** The subheader row above a file or the tree: 40px, a hairline under it. */
export const SUBHEADER_CLASS =
    'flex h-10 min-h-10 shrink-0 items-center gap-2 border-b border-border/60 bg-background px-3';

/**
 * One icon action in a subheader: a ghost icon button, or a toggle when `pressed` is given (pressed shows the accent
 * fill). The label is its tooltip and accessible name.
 * @param label tooltip and aria-label
 * @param pressed toggle state; omit for a plain button
 * @param disabled whether it's disabled
 * @param onPress the action
 */
export function SurfaceAction({
    label,
    pressed,
    disabled,
    onPress,
    children,
}: {
    label: string;
    pressed?: boolean;
    disabled?: boolean;
    onPress: () => void;
    children: React.ReactNode;
}) {
    return (
        <Tip label={label}>
            <button
                type="button"
                aria-label={label}
                aria-pressed={pressed}
                data-pressed={pressed ? '' : undefined}
                disabled={disabled}
                onClick={onPress}
                className={cn(
                    'relative inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:text-muted-foreground [&_svg]:size-3.5 [&_svg]:opacity-80',
                    pressed && 'bg-accent text-accent-foreground [&_svg]:opacity-100'
                )}
            >
                {children}
            </button>
        </Tip>
    );
}

/** The file view while a file loads: a line-number gutter and code lines of varied length (shown after 150 ms). */
export function SurfaceLoading({ className }: { className?: string }) {
    return (
        <Loading label="Loading the file…" className={cn('flex min-h-0 flex-1 gap-4 overflow-hidden py-3', className)}>
            <div className="flex w-8 shrink-0 flex-col items-end gap-2.5">
                {Array.from({ length: 14 }, (_, i) => (
                    <Bone key={i} className="h-2 w-3" />
                ))}
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-2.5">
                {Array.from({ length: 14 }, (_, i) => (
                    <Bone
                        key={i}
                        className="h-2"
                        style={{ width: boneWidth(i * 7, 0.85), marginLeft: `${[0, 16, 16, 32, 16, 0][i % 6]}px` }}
                    />
                ))}
            </div>
        </Loading>
    );
}

/**
 * A centered error with an optional Try again.
 * @param message what went wrong
 * @param onRetry shows Try again when given
 */
export function SurfaceFailure({ message, onRetry }: { message: React.ReactNode; onRetry?: () => void }) {
    return (
        <div
            role="alert"
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-xs leading-relaxed"
        >
            <p className="text-destructive-foreground">{message}</p>
            {onRetry && (
                <button
                    type="button"
                    onClick={onRetry}
                    className="cursor-pointer rounded-md border border-input px-2.5 py-1 text-xs text-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                    Try again
                </button>
            )}
        </div>
    );
}

/** A thin notice band under the subheader (a save problem, a size limit). */
export function SurfaceNotice({
    tone = 'warning',
    children,
}: {
    tone?: 'warning' | 'muted' | 'error';
    children: React.ReactNode;
}) {
    return (
        <div
            role="status"
            className={cn(
                'flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-[11px]',
                tone === 'warning' && 'border-warning/20 bg-warning/8 text-warning-foreground',
                tone === 'error' && 'border-destructive/20 bg-destructive/8 text-destructive-foreground',
                tone === 'muted' && 'text-muted-foreground'
            )}
        >
            {children}
        </div>
    );
}

export interface PointMenuItem {
    id: string;
    label: string;
    disabled?: boolean;
    /** A separator goes above this item. */
    separated?: boolean;
}

/**
 * A menu opened at a screen point (a right-click), the reference app's context menus in Base UI: same glass popup and
 * 28px rows as the other menus.
 * @param at the point, or null when closed
 * @param items the rows
 * @param onPick called with the chosen row's id
 * @param onClose called when the menu closes
 */
export function PointMenu({
    at,
    items,
    onPick,
    onClose,
}: {
    at: { x: number; y: number } | null;
    items: PointMenuItem[];
    onPick: (id: string) => void;
    onClose: () => void;
}) {
    // A virtual anchor: a zero-size rect at the pointer.
    const anchor = React.useMemo(
        () =>
            at ? { getBoundingClientRect: () => DOMRect.fromRect({ x: at.x, y: at.y, width: 0, height: 0 }) } : null,
        [at]
    );
    return (
        <M.Root open={!!at} onOpenChange={(open) => !open && onClose()}>
            <M.Portal>
                <M.Positioner anchor={anchor} side="bottom" align="start" sideOffset={2} className="z-50 outline-none">
                    <M.Popup className="glass min-w-44 origin-[var(--transform-origin)] rounded-lg p-1 text-sm outline-none transition-[opacity,scale] duration-150 data-[ending-style]:scale-98 data-[ending-style]:opacity-0 data-[starting-style]:scale-98 data-[starting-style]:opacity-0">
                        {items.map((item) => (
                            <React.Fragment key={item.id}>
                                {item.separated && <M.Separator className="mx-2 my-1 h-px bg-border" />}
                                <M.Item
                                    disabled={item.disabled}
                                    onClick={() => onPick(item.id)}
                                    className="flex min-h-7 cursor-default items-center gap-2 rounded-sm px-2 py-1 outline-none select-none data-[disabled]:opacity-50 data-[highlighted]:bg-accent"
                                >
                                    {item.label}
                                </M.Item>
                            </React.Fragment>
                        ))}
                    </M.Popup>
                </M.Positioner>
            </M.Portal>
        </M.Root>
    );
}
