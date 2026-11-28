import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/** Joins class names and resolves Tailwind conflicts (the later utility wins). */
export function cn(...inputs: ClassValue[]): string {
    return twMerge(clsx(inputs));
}

/** The CSRF token the server set at /__forge/enter (sent back as X-Forge-Token on every API call). */
export function csrfToken(): string {
    const m = /(?:^|;\s*)forge_csrf=([^;]*)/.exec(document.cookie);
    return m ? decodeURIComponent(m[1]!) : '';
}

/**
 * A short relative time ("now", "5m", "3h", "2d", or a date), as the sidebar shows next to a chat.
 * @param iso an ISO timestamp
 */
export function relTime(iso: string | undefined, now = Date.now()): string {
    if (!iso) return '';
    const s = Math.max(0, (now - Date.parse(iso)) / 1000);
    if (s < 45) return 'now';
    if (s < 3600) return `${Math.round(s / 60)}m`;
    if (s < 86400) return `${Math.round(s / 3600)}h`;
    if (s < 7 * 86400) return `${Math.round(s / 86400)}d`;
    return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** "just now", "5m ago", "Nov 21" in a sentence (relTime with its suffix). */
export function ago(iso: string | undefined, now = Date.now()): string {
    const r = relTime(iso, now);
    return r === 'now' ? 'just now' : /\d[mhd]$/.test(r) ? `${r} ago` : r;
}

/** Clock time for a row's trailing timestamp ("14:05"). */
export function clock(iso: string | undefined): string {
    if (!iso) return '';
    return new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
}

/** m:ss for the working timer. */
export function duration(ms: number): string {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Whether the platform's primary modifier is ⌘ (macOS) rather than Ctrl. */
export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
