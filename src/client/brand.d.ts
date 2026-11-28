/** Types for the host kit's logo module (plain JSX, imported through the `@brand` alias). */
declare module '@brand/logo.jsx' {
    import type * as React from 'react';
    type Variant = 'color' | 'on-dark' | 'mono';
    type Props = {
        variant?: Variant;
        className?: string;
        decorative?: boolean;
        title?: string;
        height?: number;
        colors?: { primary?: string; secondary?: string; wordmark?: string };
    };
    export const Logomark: React.FC<Props>;
    export const Wordmark: React.FC<Props>;
    export const Lockup: React.FC<Props>;
    export const LOGO_COLORS: { primary: string; secondary: string; wordmark: string };
    export const LOGO_COLORS_ON_DARK: { primary: string; secondary: string; wordmark: string };
}
