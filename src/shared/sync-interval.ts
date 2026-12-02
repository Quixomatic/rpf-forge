/**
 * Settings › General › "Check for upstream changes" (.plans/forge-repull.md): how often Forge checks an open project
 * against its instance and git upstream. The checks on opening a project and when the window comes back stay on
 * whatever is chosen; 0 turns only the periodic one off.
 */

/** The choices, in minutes (0 = Off). */
export const SYNC_INTERVALS = [0, 1, 5, 15, 30] as const;

export type SyncIntervalMinutes = (typeof SYNC_INTERVALS)[number];

/** The default: every 5 minutes. */
export const DEFAULT_SYNC_INTERVAL: SyncIntervalMinutes = 5;

/**
 * The periodic check's interval in milliseconds, or null when it is off. An unknown value (an older or hand-edited
 * forge.json) falls back to the default.
 * @param minutes the setting
 */
export function syncIntervalMs(minutes: number | undefined | null): number | null {
    const m = SYNC_INTERVALS.includes(minutes as SyncIntervalMinutes) ? (minutes as number) : DEFAULT_SYNC_INTERVAL;
    return m === 0 ? null : m * 60_000;
}
