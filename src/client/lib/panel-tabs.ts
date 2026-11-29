import type { PanelTab, PanelTabId } from './ui-state';

/**
 * The right panel tab strip's pure rules (no DOM, so test/panel-tabs.ts runs them under bun): which tabs are pinned,
 * the strip's order after the user drags tabs around, moving a group of tabs, the Shift+click selection range, and
 * which tabs a close request may take.
 */

/** Tabs pinned until the user unpins them: no close button, and Close others / to the right / all leave them. */
export const DEFAULT_PINNED: readonly PanelTab[] = ['build', 'preview', 'agent', 'diff', 'files', 'plan'];

/**
 * Whether a tab is pinned. Only fixed tabs pin; the saved pins are overrides on DEFAULT_PINNED, so a layout saved
 * before pinning existed (or before a tab joined the defaults) still gets the defaults.
 * @param id the tab
 * @param pins the user's pin overrides (tab → pinned)
 * @returns true when the tab is pinned
 */
export function isTabPinned(id: PanelTabId, pins: Partial<Record<PanelTab, boolean>> | undefined): boolean {
    if (id.startsWith('file:') || id.startsWith('sub:')) return false;
    const own = pins?.[id as PanelTab];
    return own ?? DEFAULT_PINNED.includes(id as PanelTab);
}

/**
 * The strip's order: the saved order (from the user's drags) for the tabs it knows. A file or sub-agent tab it doesn't
 * know is appended, as the reference app appends new surfaces; a fixed tab it doesn't know goes right after its nearest
 * predecessor in the default order (or first when it has none), so a Build plan tab that appears later still leads.
 * @param defaults the open tabs in their default order
 * @param saved the order the user last left the strip in (may name tabs that are no longer open)
 * @returns the open tabs in strip order
 */
export function arrangeTabs(defaults: PanelTabId[], saved: PanelTabId[] | undefined): PanelTabId[] {
    const open = new Set(defaults);
    const known = new Set(saved || []);
    const order = (saved || []).filter((id, i, all) => open.has(id) && all.indexOf(id) === i);
    defaults.forEach((id, i) => {
        if (known.has(id)) return;
        if (id.startsWith('file:') || id.startsWith('sub:')) {
            order.push(id);
            return;
        }
        const before = defaults
            .slice(0, i)
            .reverse()
            .find((d) => order.includes(d));
        order.splice(before === undefined ? 0 : order.indexOf(before) + 1, 0, id);
    });
    return order;
}

/**
 * Moves tabs onto a target's place (the reference app's moveSurfaces): the moving tabs keep their relative order and
 * land after the target when they came from its left, before it when they came from its right.
 * @param order the strip order
 * @param ids the tabs being moved (one, or a Shift+click selection)
 * @param target the tab they were dropped on
 * @returns the new order (the same array when nothing moves)
 */
export function moveTabs(order: PanelTabId[], ids: readonly PanelTabId[], target: PanelTabId): PanelTabId[] {
    const moving = new Set(ids);
    if (moving.has(target)) return order;
    const first = order.findIndex((id) => moving.has(id));
    const targetIndex = order.indexOf(target);
    if (first < 0 || targetIndex < 0) return order;
    const moved = order.filter((id) => moving.has(id));
    const rest = order.filter((id) => !moving.has(id));
    rest.splice(rest.indexOf(target) + Number(first < targetIndex), 0, ...moved);
    return rest;
}

/**
 * The tabs a Shift+click selection covers: everything from the anchor (the active tab) to the clicked tab, inclusive.
 * @param order the strip order
 * @param anchor the active tab the selection started from
 * @param end the tab Shift+clicked last
 * @returns the selected tabs, or [] when either end isn't in the strip
 */
export function selectionRange(order: PanelTabId[], anchor: PanelTabId, end: PanelTabId): PanelTabId[] {
    const a = order.indexOf(anchor);
    const b = order.indexOf(end);
    if (a < 0 || b < 0) return [];
    return order.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/**
 * The tabs a close request may take: pinned tabs stay (unpin one to close it).
 * @param ids the tabs asked to close
 * @param pins the user's pin overrides
 * @returns the unpinned ones
 */
export function closableTabs(ids: PanelTabId[], pins: Partial<Record<PanelTab, boolean>> | undefined): PanelTabId[] {
    return ids.filter((id) => !isTabPinned(id, pins));
}
