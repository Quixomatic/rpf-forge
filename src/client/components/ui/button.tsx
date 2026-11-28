import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

/**
 * Forge's button: control radius, 1px border slot, a slight press scale, an inset focus ring. Sizes are the desktop
 * heights of the reference UI (xs 24, sm 28, default 32, lg 36) plus square icon sizes.
 */
export const buttonVariants = cva(
    'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--control-radius)] border border-transparent text-sm font-medium outline-none transition-[background-color,color,box-shadow,transform] select-none active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*=size-])]:size-4',
    {
        variants: {
            variant: {
                default:
                    'bg-primary text-primary-foreground shadow-[0_1px_2px_color-mix(in_oklab,var(--primary)_24%,transparent),inset_0_1px_rgb(255_255_255/16%)] hover:bg-primary/90',
                outline:
                    'border-input bg-popover shadow-xs/5 hover:bg-accent/50 dark:bg-input/32 dark:hover:bg-input/48',
                ghost: 'hover:bg-accent [&_svg]:text-icon-muted hover:[&_svg]:text-foreground',
                'ghost-muted': 'text-muted-foreground hover:bg-accent hover:text-foreground',
                secondary: 'bg-secondary text-foreground hover:bg-accent',
                destructive: 'bg-destructive text-white hover:bg-destructive/90',
                'destructive-outline':
                    'border-input bg-popover text-destructive-foreground hover:border-destructive/40 hover:bg-destructive/8',
                link: 'h-auto border-0 px-0 text-foreground underline-offset-4 hover:underline active:scale-100',
            },
            size: {
                xs: 'h-6 px-[7px] text-xs [&_svg:not([class*=size-])]:size-3.5',
                sm: 'h-7 px-[9px]',
                default: 'h-8 px-[11px]',
                lg: 'h-9 px-3',
                icon: 'size-8',
                'icon-sm': 'size-7',
                'icon-xs': 'size-6 [&_svg:not([class*=size-])]:size-3.5',
            },
        },
        defaultVariants: { variant: 'default', size: 'default' },
    }
);

export interface ButtonProps extends React.ComponentProps<'button'>, VariantProps<typeof buttonVariants> {}

/** A button with Forge's variants and sizes. */
export function Button({ className, variant, size, type = 'button', ...props }: ButtonProps) {
    return <button type={type} className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}
