import type * as React from 'react';
import { LoaderCircleIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * Live-activity visuals shared by the timeline and the sidebar.
 */

/**
 * A focus sweep over live text: renders `children` again in the foreground color under a moving soft mask. The
 * parent must be `relative overflow-hidden` and render the muted original itself.
 */
export function ActivityShimmerOverlay({ children, className }: { children: React.ReactNode; className?: string }) {
    return (
        <span aria-hidden className="live-activity-focus">
            <span className="live-activity-focus-counter">
                <span className={cn('live-activity-focus-aligned text-foreground', className)}>{children}</span>
            </span>
        </span>
    );
}

const SIZES = { xs: 'size-3', sm: 'size-3.5', md: 'size-4', lg: 'size-5' } as const;

/** The loading spinner: a rotating LoaderCircle (motion-safe only). */
export function Spinner({
    size,
    muted,
    className,
}: {
    size?: keyof typeof SIZES;
    muted?: boolean;
    className?: string;
}) {
    return (
        <LoaderCircleIcon
            role="status"
            aria-label="Loading"
            className={cn('motion-safe:animate-spin', size && SIZES[size], muted && 'text-muted-foreground', className)}
        />
    );
}
