import * as React from 'react';
import { Menu as M } from '@base-ui/react/menu';
import { Tooltip as T } from '@base-ui/react/tooltip';
import { Dialog as D } from '@base-ui/react/dialog';
import { Popover as P } from '@base-ui/react/popover';
import { ScrollArea as S } from '@base-ui/react/scroll-area';
import { XIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * Forge's small primitives on Base UI: menu, tooltip, dialog, scroll area, badge, kbd. Written for Forge; the sizes and surfaces
 * follow the reference UI (glass popups, 28px menu rows, rounded-2xl dialogs).
 */

/* ---------------- Menu ---------------- */

export const MenuRoot = M.Root;
export const MenuTrigger = M.Trigger;

/** The popup with its portal and positioner. */
export function MenuContent({
    className,
    align = 'start',
    side = 'bottom',
    sideOffset = 6,
    children,
}: {
    className?: string;
    align?: 'start' | 'center' | 'end';
    side?: 'top' | 'bottom' | 'left' | 'right';
    sideOffset?: number;
    children: React.ReactNode;
}) {
    return (
        <M.Portal>
            <M.Positioner align={align} side={side} sideOffset={sideOffset} className="z-50 outline-none">
                <M.Popup
                    className={cn(
                        'glass min-w-40 origin-[var(--transform-origin)] rounded-lg p-1 text-sm outline-none transition-[opacity,scale] duration-150 data-[ending-style]:scale-98 data-[ending-style]:opacity-0 data-[starting-style]:scale-98 data-[starting-style]:opacity-0',
                        className
                    )}
                >
                    {children}
                </M.Popup>
            </M.Positioner>
        </M.Portal>
    );
}

/** One menu row: 28px, icon + label + optional shortcut. */
export function MenuItem({ className, ...props }: React.ComponentProps<typeof M.Item>) {
    return (
        <M.Item
            className={cn(
                'flex min-h-7 cursor-default items-center gap-2 rounded-sm px-2 py-1 outline-none select-none data-[disabled]:opacity-50 data-[highlighted]:bg-accent [&_svg]:size-4 [&_svg]:text-icon-muted',
                className
            )}
            {...props}
        />
    );
}

export function MenuLabel({ className, ...props }: React.ComponentProps<'div'>) {
    return <div className={cn('px-2 py-1.5 text-xs font-medium text-muted-foreground', className)} {...props} />;
}

export function MenuSeparator() {
    return <M.Separator className="my-1 h-px bg-border" />;
}

export const MenuGroup = M.Group;

/* ---------------- Popover ---------------- */

export const PopoverRoot = P.Root;
export const PopoverTrigger = P.Trigger;
export const PopoverClose = P.Close;

/** A popover surface with its portal and positioner (glass, rounded-lg; `padding` off for edge-to-edge content). */
export function PopoverContent({
    className,
    align = 'start',
    side = 'bottom',
    sideOffset = 6,
    initialFocus,
    children,
}: {
    className?: string;
    align?: 'start' | 'center' | 'end';
    side?: 'top' | 'bottom' | 'left' | 'right';
    sideOffset?: number;
    /** What gets focus when it opens (default: its first control); false leaves focus where it is. */
    initialFocus?: React.ComponentProps<typeof P.Popup>['initialFocus'];
    children: React.ReactNode;
}) {
    return (
        <P.Portal>
            <P.Positioner align={align} side={side} sideOffset={sideOffset} className="z-50 outline-none">
                <P.Popup
                    initialFocus={initialFocus}
                    className={cn(
                        'glass origin-[var(--transform-origin)] overflow-hidden rounded-lg text-sm outline-none transition-[opacity,scale] duration-150 data-[ending-style]:scale-98 data-[ending-style]:opacity-0 data-[starting-style]:scale-98 data-[starting-style]:opacity-0',
                        className
                    )}
                >
                    {children}
                </P.Popup>
            </P.Positioner>
        </P.Portal>
    );
}

/* ---------------- Tooltip ---------------- */

export const TooltipProvider = T.Provider;

/** A tooltip around any trigger element. */
export function Tip({
    label,
    side = 'bottom',
    disabled,
    children,
}: {
    label: React.ReactNode;
    side?: 'top' | 'bottom' | 'left' | 'right';
    /** Never shows (the element has another popup). */
    disabled?: boolean;
    children: React.ReactElement<Record<string, unknown>>;
}) {
    return (
        <T.Root disabled={disabled}>
            <T.Trigger render={children} />
            <T.Portal>
                <T.Positioner side={side} sideOffset={6} className="z-50">
                    <T.Popup className="max-w-80 rounded-md border bg-popover px-2 py-1 text-xs leading-snug shadow-md/5 transition-opacity data-[ending-style]:opacity-0 data-[starting-style]:opacity-0">
                        {label}
                    </T.Popup>
                </T.Positioner>
            </T.Portal>
        </T.Root>
    );
}

/* ---------------- Scroll area ---------------- */

/**
 * A scroll area (the reference UI's ScrollArea): the viewport is `[data-slot="scroll-area-viewport"]`, for callers that
 * read its scroll position. Scrollbars are the native ones unless hidden; `scrollFade` masks each edge that has more
 * content past it (up to 1.5rem, from Base UI's overflow variables) and pads scrollIntoView so a revealed item clears
 * the fade.
 * @param props.scrollFade fade the edges that overflow
 * @param props.hideScrollbars hide the scrollbars (the area still scrolls)
 */
export function ScrollArea({
    className,
    children,
    scrollFade = false,
    hideScrollbars = false,
    ...props
}: React.ComponentProps<typeof S.Root> & { scrollFade?: boolean; hideScrollbars?: boolean }) {
    return (
        <S.Root className={cn('relative size-full min-h-0 overflow-hidden', className)} {...props}>
            <S.Viewport
                className={cn(
                    'h-full max-h-[inherit] overflow-auto overscroll-contain rounded-[inherit] outline-none transition-shadow focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background focus-visible:ring-inset data-has-overflow-x:overscroll-x-contain',
                    scrollFade &&
                        'scroll-p-[var(--fade-size)] [--fade-size:1.5rem] mask-t-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-start)))] mask-r-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-end)))] mask-b-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-end)))] mask-l-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-start)))] focus-visible:mask-none',
                    hideScrollbars && '[-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
                )}
                data-slot="scroll-area-viewport"
            >
                {children}
            </S.Viewport>
        </S.Root>
    );
}

/* ---------------- Dialog ---------------- */

export const DialogRoot = D.Root;
export const DialogClose = D.Close;

/** A centered dialog: glass surface, rounded-2xl, header / body / footer slots. */
export function DialogContent({
    className,
    title,
    description,
    footer,
    children,
}: {
    className?: string;
    title: React.ReactNode;
    description?: React.ReactNode;
    footer?: React.ReactNode;
    children?: React.ReactNode;
}) {
    return (
        <D.Portal>
            <D.Backdrop className="fixed inset-0 z-50 bg-background/60 backdrop-blur-[4px] transition-opacity duration-200 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
            <D.Popup
                className={cn(
                    'glass fixed top-1/2 left-1/2 z-50 flex max-h-[85vh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl shadow-[0_24px_64px_-24px_rgb(0_0_0/65%)] transition-[opacity,scale] duration-200 data-[ending-style]:scale-98 data-[ending-style]:opacity-0 data-[starting-style]:scale-98 data-[starting-style]:opacity-0',
                    className
                )}
            >
                <div className="p-6 pb-4">
                    <D.Title className="text-xl leading-snug font-semibold">{title}</D.Title>
                    {description && (
                        <D.Description className="mt-1 text-sm text-muted-foreground">{description}</D.Description>
                    )}
                </div>
                <div className="min-h-0 flex-1 overflow-auto px-6 pb-6">{children}</div>
                {footer && <div className="flex justify-end gap-2 border-t bg-muted/72 px-6 py-4">{footer}</div>}
                <D.Close className="absolute end-2 top-2 inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground">
                    <XIcon className="size-4" />
                </D.Close>
            </D.Popup>
        </D.Portal>
    );
}

/* ---------------- Badge / Kbd ---------------- */

const BADGE: Record<string, string> = {
    default: 'bg-foreground/8 text-foreground',
    info: 'bg-info/8 text-info-foreground dark:bg-info/16',
    success: 'bg-success/8 text-success-foreground dark:bg-success/16',
    warning: 'bg-warning/8 text-warning-foreground dark:bg-warning/16',
    error: 'bg-destructive/8 text-destructive-foreground dark:bg-destructive/16',
    outline: 'border border-input bg-background text-muted-foreground',
};

/** A small tinted label. */
export function Badge({
    variant = 'default',
    className,
    ...props
}: React.ComponentProps<'span'> & { variant?: keyof typeof BADGE }) {
    return (
        <span
            className={cn(
                'inline-flex h-[18px] items-center gap-1 rounded-sm px-1.5 text-xs font-medium whitespace-nowrap',
                BADGE[variant],
                className
            )}
            {...props}
        />
    );
}

/** A keyboard key. */
export function Kbd({ className, ...props }: React.ComponentProps<'kbd'>) {
    return (
        <kbd
            className={cn(
                'inline-flex h-5 min-w-5 items-center justify-center rounded bg-foreground/[0.07] px-1 font-sans text-xs font-medium text-muted-foreground',
                className
            )}
            {...props}
        />
    );
}
