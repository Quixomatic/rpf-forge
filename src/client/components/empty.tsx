import type * as React from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

/** A centered empty state: icon, title, a line of explanation, optional actions. */
export function Empty({
    icon: Icon,
    title,
    children,
    actions,
    className,
}: {
    icon: LucideIcon;
    title: string;
    children?: React.ReactNode;
    actions?: React.ReactNode;
    className?: string;
}) {
    return (
        <div className={cn('flex h-full flex-col items-center justify-center gap-2 px-8 text-center', className)}>
            <div className="mb-1 flex size-10 items-center justify-center rounded-xl border bg-card shadow-xs/5">
                <Icon className="size-5 text-icon-muted" />
            </div>
            <div className="text-sm font-medium">{title}</div>
            {children && <div className="max-w-80 text-xs leading-normal text-muted-foreground">{children}</div>}
            {actions && <div className="mt-2 flex gap-2">{actions}</div>}
        </div>
    );
}
