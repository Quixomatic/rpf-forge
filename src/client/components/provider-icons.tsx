import * as React from 'react';
import { PlugIcon, PlayIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * Provider marks for the model picker, the provider list and the Add provider dialog, drawn for Forge (geometry
 * written here, not copied from any icon set), each in its brand's color as the reference app shows them: Claude's
 * sunburst in its orange, Gemini's sparkle in its blue-violet, and the OpenAI, Anthropic and z.ai marks in the text
 * color (black in light mode, white in dark).
 */

type IconProps = { className?: string };

/** Claude: a twelve-ray sunburst with tapered rays (Claude orange). */
function ClaudeMark({ className }: IconProps) {
    const rays = Array.from({ length: 12 }, (_, i) => {
        const a = (i * 30 * Math.PI) / 180;
        const long = i % 2 === 0 ? 11 : 9;
        const w = 1.55;
        const x = Math.cos(a);
        const y = Math.sin(a);
        const px = -y * w;
        const py = x * w;
        const r0 = 2.2;
        return `M${(12 + x * r0 + px).toFixed(2)} ${(12 + y * r0 + py).toFixed(2)}L${(12 + x * long).toFixed(2)} ${(12 + y * long).toFixed(2)}L${(12 + x * r0 - px).toFixed(2)} ${(12 + y * r0 - py).toFixed(2)}Z`;
    }).join('');
    return (
        <svg viewBox="0 0 24 24" aria-hidden className={cn('text-[#d97757]', className)}>
            <path d={rays} fill="currentColor" strokeLinejoin="round" stroke="currentColor" strokeWidth="0.6" />
            <circle cx="12" cy="12" r="2.6" fill="currentColor" />
        </svg>
    );
}

/** Anthropic: an "A" with the slash beside it (text color). */
function AnthropicMark({ className }: IconProps) {
    return (
        <svg viewBox="0 0 24 24" aria-hidden className={cn('text-foreground', className)}>
            <path d="M3 20 8.6 4h2.8L17 20h-3l-1.25-3.7H7.25L6 20Zm5.1-6.3h3.8L10 8.1Z" fill="currentColor" />
            <path d="M14.6 4h2.8L23 20h-3Z" fill="currentColor" />
        </svg>
    );
}

/** OpenAI: six interlocking rounded links around a hexagon (text color). */
function OpenAIMark({ className }: IconProps) {
    const links = Array.from({ length: 6 }, (_, i) => (
        <rect
            key={i}
            x="9.6"
            y="2.6"
            width="4.8"
            height="10.4"
            rx="2.4"
            transform={`rotate(${i * 60} 12 12)`}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
        />
    ));
    return (
        <svg viewBox="0 0 24 24" aria-hidden className={cn('text-foreground', className)}>
            {links}
        </svg>
    );
}

/** Gemini: a four-point sparkle with curved sides (blue to violet). */
function GeminiMark({ className }: IconProps) {
    const id = React.useId();
    return (
        <svg viewBox="0 0 24 24" aria-hidden className={className}>
            <defs>
                <linearGradient id={id} x1="4" y1="20" x2="20" y2="4" gradientUnits="userSpaceOnUse">
                    <stop offset="0" stopColor="#4285f4" />
                    <stop offset="1" stopColor="#9b72cb" />
                </linearGradient>
            </defs>
            <path
                d="M12 1.5C12.9 7 17 11.1 22.5 12 17 12.9 12.9 17 12 22.5 11.1 17 7 12.9 1.5 12 7 11.1 11.1 7 12 1.5Z"
                fill={`url(#${id})`}
            />
        </svg>
    );
}

/** z.ai: a bold "Z" in a rounded square (text color). */
function ZaiMark({ className }: IconProps) {
    return (
        <svg viewBox="0 0 24 24" aria-hidden className={cn('text-foreground', className)}>
            <rect x="2" y="2" width="20" height="20" rx="5" fill="currentColor" />
            <path d="M7.5 7.5h9v2.1l-6 5.1h6v1.8h-9v-2.1l6-5.1h-6Z" className="fill-background" />
        </svg>
    );
}

const MARKS: Record<string, (p: IconProps) => React.ReactElement> = {
    'claude-subscription': ClaudeMark,
    anthropic: AnthropicMark,
    openai: OpenAIMark,
    google: GeminiMark,
    zai: ZaiMark,
};

/**
 * A connection kind's mark.
 * @param kind the connection kind
 * @param className size classes (default size-4)
 */
export function ProviderIcon({ kind, className }: { kind?: string; className?: string }) {
    const Mark = MARKS[kind || ''];
    if (Mark) return <Mark className={cn('size-4 shrink-0', className)} />;
    if (kind === 'mock') return <PlayIcon className={cn('size-4 shrink-0 text-muted-foreground', className)} />;
    return <PlugIcon className={cn('size-4 shrink-0 text-muted-foreground', className)} />;
}
