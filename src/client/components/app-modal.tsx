import * as React from 'react';
import { Dialog as D } from '@base-ui/react/dialog';
import { XIcon } from 'lucide-react';
import { Button } from './ui/button';
import { Tip } from './ui/primitives';

/**
 * The route-backed modal Settings opens in (the reference app's settings dialog): a blurred, tinted backdrop
 * (background at 60%, 64% in dark, blur 4px, 200ms fade), and a surface that fills the window inside a 1.5rem / 2.5rem
 * margin up to 80rem × 60rem, rounded-2xl with a border and a large shadow, scaling in from 0.985 over 150ms. Esc
 * closes it; a click on the backdrop closes it only when the press also started there (a drag out of a text field
 * doesn't). The surface itself takes focus on open (no stray focus ring), and focus is trapped inside.
 */
export function AppModal({
    label,
    onClose,
    children,
}: {
    label: string;
    onClose: () => void;
    children: React.ReactNode;
}) {
    const [open, setOpen] = React.useState(true);
    const pressOnBackdrop = React.useRef(false);
    const popup = React.useRef<HTMLDivElement>(null);
    return (
        <D.Root
            open={open}
            disablePointerDismissal
            onOpenChange={(next, details) => {
                if (next) return;
                // A held Esc repeats; only the first press closes.
                if (details.reason === 'escape-key' && (details.event as KeyboardEvent).repeat) return details.cancel();
                setOpen(false);
            }}
            onOpenChangeComplete={(next) => {
                if (!next) onClose();
            }}
        >
            <D.Portal>
                <D.Backdrop className="dialog-backdrop fixed inset-0 z-50 transition-all duration-200 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
                <D.Viewport
                    className="fixed inset-0 z-50 flex items-center justify-center sm:p-6 lg:p-10"
                    onPointerDown={(e) => {
                        pressOnBackdrop.current = e.target === e.currentTarget;
                    }}
                    onClick={(e) => {
                        if (pressOnBackdrop.current && e.target === e.currentTarget) setOpen(false);
                        pressOnBackdrop.current = false;
                    }}
                >
                    <D.Popup
                        ref={popup}
                        initialFocus={popup}
                        aria-label={label}
                        className="relative flex size-full min-h-0 min-w-0 flex-col overflow-hidden bg-background text-foreground outline-none transition-[opacity,scale] duration-150 ease-out data-[ending-style]:scale-[0.985] data-[ending-style]:opacity-0 data-[starting-style]:scale-[0.985] data-[starting-style]:opacity-0 sm:max-h-[60rem] sm:max-w-[80rem] sm:rounded-2xl sm:border sm:shadow-2xl/40"
                    >
                        {children}
                    </D.Popup>
                </D.Viewport>
            </D.Portal>
        </D.Root>
    );
}

/** The modal's close button (ghost, icon-sm, "Close (Esc)"). */
export function AppModalClose() {
    return (
        <Tip label="Close (Esc)">
            <D.Close aria-label="Close" render={<Button size="icon-sm" variant="ghost" />}>
                <XIcon />
            </D.Close>
        </Tip>
    );
}
