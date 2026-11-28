import * as React from 'react';
import { Checkbox as CheckboxPrimitive } from '@base-ui/react/checkbox';
import { Switch as SwitchPrimitive } from '@base-ui/react/switch';
import { cn } from '@/lib/utils';

/**
 * Form controls (inputs, checkbox, switch, textarea) on Base UI, sized and toned like the reference UI's controls:
 * rounded-lg bordered fields with a 1px inner highlight, a 3px inset focus ring, 64% opacity when disabled, and the
 * compact sizes used in settings rows and dialogs.
 */

/** The bordered shell shared by text inputs and textareas (the focus ring sits on the shell). */
const fieldShell =
    'relative inline-flex w-full rounded-lg border border-input bg-background bg-clip-padding text-sm text-foreground shadow-xs/5 ring-ring/24 transition-shadow before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] before:shadow-[0_1px_rgb(0_0_0/4%)] has-focus-visible:border-ring has-focus-visible:ring-[3px] has-focus-visible:ring-inset has-focus-visible:before:shadow-none has-disabled:opacity-64 has-aria-invalid:border-destructive/36 dark:bg-input/32 dark:before:shadow-[0_-1px_rgb(255_255_255/6%)]';

/**
 * A text input.
 * @param size `compact` (h-7, text-xs, rounded-md) for dense rows, `sm` (h-6.5), default h-7.5
 * @param mono monospace digits and text (hashes, slugs, keys)
 */
export function Input({
    className,
    size = 'default',
    mono,
    ...props
}: Omit<React.ComponentProps<'input'>, 'size'> & { size?: 'compact' | 'sm' | 'default'; mono?: boolean }) {
    return (
        <span
            data-slot="input-control"
            className={cn(
                fieldShell,
                size === 'compact' && 'rounded-md before:rounded-[calc(var(--radius-md)-1px)]',
                mono && 'font-mono tabular-nums',
                className
            )}
        >
            <input
                className={cn(
                    'h-7.5 w-full min-w-0 rounded-[inherit] bg-transparent px-[calc(--spacing(3)-1px)] leading-7.5 outline-none placeholder:text-muted-foreground/72',
                    size === 'compact' && 'h-7 px-[calc(--spacing(2.5)-1px)] text-xs leading-7',
                    size === 'sm' && 'h-6.5 px-[calc(--spacing(2.5)-1px)] leading-6.5'
                )}
                {...props}
            />
        </span>
    );
}

/** A multi-line input that grows with its content (up to 16rem). */
export function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
    return (
        <span data-slot="textarea-control" className={cn(fieldShell, className)}>
            <textarea
                className="field-sizing-content max-h-64 min-h-16 w-full resize-none rounded-[inherit] bg-transparent px-[calc(--spacing(3)-1px)] py-[calc(--spacing(1.5)-1px)] outline-none wrap-anywhere placeholder:text-muted-foreground/72"
                {...props}
            />
        </span>
    );
}

/** A checkbox (size 4, rounded .25rem, primary fill with a stroke-3 check when checked). */
export function Checkbox({ className, ...props }: React.ComponentProps<typeof CheckboxPrimitive.Root>) {
    return (
        <CheckboxPrimitive.Root
            data-slot="checkbox"
            className={cn(
                'relative inline-flex size-4 shrink-0 items-center justify-center rounded-[.25rem] border border-input bg-background bg-clip-padding shadow-xs/5 outline-none transition-shadow focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring data-checked:border-primary data-disabled:opacity-64 dark:not-data-checked:bg-input/32',
                className
            )}
            {...props}
        >
            <CheckboxPrimitive.Indicator className="absolute -inset-px flex items-center justify-center rounded-[.25rem] bg-primary text-primary-foreground data-unchecked:hidden">
                <svg
                    viewBox="0 0 24 24"
                    className="size-3"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="3"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                >
                    <path d="M5.25 12.7 10.2 18.6 18.75 5.4" />
                </svg>
            </CheckboxPrimitive.Indicator>
        </CheckboxPrimitive.Root>
    );
}

/** A switch: a pill track (primary when on) with a thumb that slides and stretches slightly while pressed. */
export function Switch({ className, ...props }: React.ComponentProps<typeof SwitchPrimitive.Root>) {
    return (
        <SwitchPrimitive.Root
            data-slot="switch"
            className={cn(
                'inline-flex h-[calc(var(--thumb-size)+2px)] w-[calc(var(--thumb-size)*2-2px)] shrink-0 cursor-pointer items-center rounded-full p-[2px] outline-none transition-[background-color,box-shadow] duration-200 [--thumb-size:--spacing(3.5)] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background data-checked:bg-primary data-unchecked:bg-input data-disabled:cursor-not-allowed data-disabled:opacity-64',
                className
            )}
            {...props}
        >
            <SwitchPrimitive.Thumb className="pointer-events-none block size-[calc(var(--thumb-size)-2px)] origin-left rounded-full bg-background shadow-sm/5 [transition:translate_.15s,scale_.1s_.1s] in-[[role=switch]:active]:scale-x-110 data-checked:origin-right data-checked:translate-x-[calc(var(--thumb-size)-4px)] dark:data-unchecked:bg-muted-foreground" />
        </SwitchPrimitive.Root>
    );
}

/** A label for a field: text-xs medium, with an optional description under the control. */
export function Field({
    label,
    description,
    children,
    className,
}: {
    label: React.ReactNode;
    description?: React.ReactNode;
    children: React.ReactNode;
    className?: string;
}) {
    return (
        <label className={cn('grid content-start gap-1.5', className)}>
            <span className="text-xs font-medium text-foreground">{label}</span>
            {children}
            {description && <span className="text-xs text-muted-foreground">{description}</span>}
        </label>
    );
}
