import * as React from 'react';
import { Link, useNavigate } from '@tanstack/react-router';

/**
 * Settings open as a modal over whatever page is showing (the reference app's route modal). The open section lives in
 * the URL as `?settings=<section>` on the current route, so a reload or a shared link keeps it, and closing returns to
 * the page behind. `/settings/<section>` still works as a deep link (it redirects to `/?settings=<section>`).
 */

/** Navigates to a settings section (or closes Settings with null), keeping the current route. */
export function useOpenSettings() {
    const nav = useNavigate();
    return React.useCallback(
        (section: string | null) =>
            nav({
                to: '.',
                search: (prev: Record<string, unknown>) => {
                    const next = { ...prev };
                    if (section) next.settings = section;
                    else delete next.settings;
                    return next;
                },
                replace: false,
            } as any),
        [nav]
    );
}

/** A link that opens Settings at a section over the current page. */
export function SettingsLink({
    section,
    className,
    children,
    ...rest
}: { section: string; className?: string; children: React.ReactNode } & Omit<
    React.ComponentProps<'a'>,
    'href' | 'children'
>) {
    return (
        <Link
            to="."
            search={((prev: Record<string, unknown>) => ({ ...prev, settings: section })) as any}
            className={className}
            {...(rest as any)}
        >
            {children}
        </Link>
    );
}
