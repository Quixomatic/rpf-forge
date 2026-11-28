import type * as React from 'react';
// The React Portal brand mark from the host kit (our own art; it ships for display only, see the README's
// trademark note). Imported through the `@brand` alias (vite.config.ts).
import { Logomark, Lockup, Wordmark } from '@brand/logo.jsx';
import { useIsDark } from '@/lib/ui-state';

type LogoProps = { className?: string; decorative?: boolean; title?: string; height?: number };

/** The brand mark, in the on-dark variant when the theme is dark. */
export function ForgeMark(props: LogoProps) {
    const dark = useIsDark();
    return <Logomark variant={dark ? 'on-dark' : 'color'} decorative {...props} />;
}

/** The full lockup (mark + "React Portal"), theme-aware. */
export function BrandLockup(props: LogoProps) {
    const dark = useIsDark();
    return <Lockup variant={dark ? 'on-dark' : 'color'} {...props} />;
}

/** The wordmark alone, theme-aware. */
export function BrandWordmark(props: LogoProps) {
    const dark = useIsDark();
    return <Wordmark variant={dark ? 'on-dark' : 'color'} {...props} />;
}

export type { React };
