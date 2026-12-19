/**
 * The chat row for a Claude session Forge restarted because the agent's tools changed since the session started
 * (claude/tool-fingerprint.ts). The part sits at the start of that turn's assistant message, so it stays in the chat.
 */

/** The data part's type. */
export const TOOLS_CHANGED_PART = 'data-tools-changed';

/** What changed, by tool name; `from` / `to` name the rpf versions when they differ. */
export interface ToolsChangedData {
    added: string[];
    changed: string[];
    removed: string[];
    from?: string;
    to?: string;
}

/**
 * The row's one line: "Tools changed since this chat started: session restarted (2 added, 1 changed)".
 * @param d what changed
 * @returns the line
 */
export function toolsChangedLabel(d: ToolsChangedData): string {
    const counts = [
        d.added.length ? `${d.added.length} added` : '',
        d.changed.length ? `${d.changed.length} changed` : '',
        d.removed.length ? `${d.removed.length} removed` : '',
    ].filter(Boolean);
    const versions = d.from && d.to && d.from !== d.to ? `rpf ${d.from} → ${d.to}` : '';
    const detail = counts.length ? counts.join(', ') : versions;
    return `Tools changed since this chat started: session restarted${detail ? ` (${detail})` : ''}`;
}
