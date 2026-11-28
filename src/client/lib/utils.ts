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

/** Whole days since the epoch in local time, so day differences stay whole across DST shifts. */
function dayIndex(d: Date): number {
    return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000);
}

/**
 * The reference app's day-aware message time: "14:05" today, "yesterday at 14:05", else the numeric date and the
 * time ("3/14 14:05", with the year when it isn't this year's).
 * @param iso the timestamp
 * @param now the current time (tests)
 */
export function dayTime(iso: string | undefined, now = Date.now()): string {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const time = clock(iso);
    const today = new Date(now);
    const diff = dayIndex(today) - dayIndex(d);
    if (diff <= 0) return time;
    if (diff === 1) return `yesterday at ${time}`;
    const date = d.toLocaleDateString(undefined, {
        month: 'numeric',
        day: 'numeric',
        ...(d.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
    });
    return `${date} ${time}`;
}

/** English ordinal suffix for a day of the month (1st, 2nd, 3rd, 11th, 22nd). */
function ordinal(n: number): string {
    if (n % 100 >= 11 && n % 100 <= 13) return 'th';
    return ['th', 'st', 'nd', 'rd'][n % 10] || 'th';
}

/**
 * The tooltip under a message time, as the reference app writes it: "14:05, 28th November 2026".
 * @param iso the timestamp
 */
export function longTime(iso: string | undefined): string {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const month = d.toLocaleDateString('en-US', { month: 'long' });
    return `${clock(iso)}, ${d.getDate()}${ordinal(d.getDate())} ${month} ${d.getFullYear()}`;
}

/** m:ss for the working timer. */
export function duration(ms: number): string {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Whether the platform's primary modifier is ⌘ (macOS) rather than Ctrl. */
export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
