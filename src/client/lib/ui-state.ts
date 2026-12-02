import { useSyncExternalStore } from 'react';
import { isTabPinned } from './panel-tabs';
import { syncDesktopTheme } from './desktop';

/**
 * Layout state that survives reloads: sidebar open and width, the right panel, its active tab, the terminal drawer,
 * the theme. A tiny external store instead of a state library: a handful of keys, read everywhere.
 *
 * Each browser tab keeps its own copy (sessionStorage, which survives that tab's reloads); localStorage holds the
 * last layout any tab used and only seeds a new tab. With one shared copy, a reload of one Forge tab took the layout
 * another Forge tab wrote last, so its right panel jumped to that tab's Preview (B9 hr2, during a build).
 */

export type PanelTab =
    | 'build'
    | 'preview'
    | 'agent'
    | 'diff'
    | 'files'
    | 'file'
    | 'refs'
    | 'compare'
    | 'terminal'
    | 'problems'
    | 'plan';
/**
 * A right panel tab: one of the fixed tabs, an open file's own tab (`file:<root-relative path>`), or a sub-agent's
 * chat (`sub:<child chat id>`, the reference app's side thread surface).
 */
export type PanelTabId = PanelTab | `file:${string}` | `sub:${string}`;
export type Theme = 'system' | 'light' | 'dark';

export interface UiState {
    sidebarOpen: boolean;
    sidebarWidth: number;
    panelOpen: boolean;
    panelWidth: number;
    panelTab: PanelTabId;
    /** Right panel tabs the user closed (the + menu opens them again; opening one from elsewhere does too). */
    closedTabs: PanelTab[];
    /** Pin overrides on the default pinned tabs (panel-tabs.ts DEFAULT_PINNED): tab → pinned. */
    tabPins: Partial<Record<PanelTab, boolean>>;
    /** The strip order the user dragged the tabs into ([] until the first drag; see arrangeTabs). */
    tabOrder: PanelTabId[];
    drawerOpen: boolean;
    /** The terminal drawer's height (px). */
    drawerHeight: number;
    /** The terminal session shown in the drawer and the Terminal tab. */
    activeTerminal: string;
    /** The Diff tab's scope, layout and selected file. */
    diffScope: 'turn' | 'session' | 'head' | 'instance';
    diffSplit: boolean;
    diffPath: string;
    /** The last file opened (kept for older saved layouts; the tabs are `openFiles`). */
    openFile: string;
    /** Files open in their own right panel tabs, in tab order (root-relative paths). */
    openFiles: string[];
    /** Sub-agent chats open in their own right panel tabs, in tab order (child chat ids). */
    openSubagents: string[];
    /** The line to reveal in a file tab, set by whoever opened it (not saved). */
    fileReveal: { path: string; line: number | null; id: number } | null;
    /** The push dialog is open (it re-plans every time it opens). */
    pushOpen: boolean;
    /** The pull dialog is open (it runs the pull's dry run every time it opens). */
    pullOpen: boolean;
    /** The new-project wizard: closed (''), or open at its start step with a start preselected. */
    newProject: '' | 'choose' | 'new' | 'pull' | 'copy';
    theme: Theme;
    /** The sidebar's view: chats by recency (cards) or grouped under their projects. */
    sidebarView: 'recent' | 'projects';
    /** What the Compare tab shows: a reference, our route, width and mode, a saved result, the parity item in view. */
    compareTarget: CompareTarget | null;
    /** What Enter does while a turn runs (Settings › General › Follow-up behavior; lib/follow-ups.ts). */
    followUpBehavior: 'steer' | 'queue';
    /** Show the agent's browser in a floating player when it opens a page and the Agent tab isn't in view. */
    agentMiniPlayer: boolean;
}

/** The Compare tab's subject (.plans/forge-portal-builder.md §9.2), set by "Open in Compare" and the parity checklist. */
export interface CompareTarget {
    ref: string;
    route?: string;
    width?: number;
    mode?: 'light' | 'dark';
    /** A saved result to show (else the newest of this reference). */
    resultId?: string;
    /** The parity item in view (Mark passed / failed): its plan file and id. */
    plan?: string;
    item?: string;
}

const DEFAULTS: UiState = {
    sidebarOpen: true,
    sidebarWidth: 256,
    panelOpen: true,
    panelWidth: 540,
    panelTab: 'preview',
    closedTabs: [],
    tabPins: {},
    tabOrder: [],
    drawerOpen: false,
    drawerHeight: 280,
    activeTerminal: '',
    diffScope: 'session',
    diffSplit: false,
    diffPath: '',
    openFile: '',
    openFiles: [],
    openSubagents: [],
    fileReveal: null,
    pushOpen: false,
    pullOpen: false,
    newProject: '',
    theme: 'system',
    sidebarView: 'projects',
    compareTarget: null,
    followUpBehavior: 'steer',
    agentMiniPlayer: true,
};

const KEY = 'forge.ui';

/** This tab's saved layout, else the last one any tab saved (a new tab), as JSON. */
function saved(): string {
    try {
        const own = sessionStorage.getItem(KEY);
        if (own) return own;
    } catch {
        // storage blocked: fall back to the shared copy
    }
    return localStorage.getItem(KEY) || '{}';
}

function load(): UiState {
    try {
        const v = JSON.parse(saved());
        // Layouts saved before file tabs had one generic File tab: it becomes that file's own tab.
        if (v.panelTab === 'file') {
            v.openFiles = v.openFile ? [v.openFile] : [];
            v.panelTab = v.openFile ? `file:${v.openFile}` : 'files';
        }
        return {
            ...DEFAULTS,
            ...v,
            fileReveal: null,
            pushOpen: false,
            pullOpen: false,
            newProject: '',
            theme: (localStorage.getItem('forge.theme') as Theme) || DEFAULTS.theme,
        };
    } catch {
        return DEFAULTS;
    }
}

let state = load();
const listeners = new Set<() => void>();

/** Merges a patch into the layout state and persists it. */
export function setUi(patch: Partial<UiState>): void {
    state = { ...state, ...patch };
    const { theme, ...rest } = state;
    const json = JSON.stringify(rest);
    try {
        sessionStorage.setItem(KEY, json);
    } catch {
        // storage blocked: the shared copy still works
    }
    localStorage.setItem(KEY, json);
    localStorage.setItem('forge.theme', theme);
    if ('theme' in patch) applyTheme(theme);
    for (const l of listeners) l();
}

/** The layout state (re-renders on change). */
export function useUi(): UiState {
    return useSyncExternalStore(
        (l) => {
            listeners.add(l);
            return () => listeners.delete(l);
        },
        () => state
    );
}

/** Applies a theme to <html> (the `dark` class), following the system when set to 'system'. */
export function applyTheme(t: Theme): void {
    const dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.classList.toggle('dark', dark);
    // The desktop app's window controls and background follow the page's theme choice (lib/desktop.ts).
    syncDesktopTheme(t);
    if (dark !== isDark) {
        isDark = dark;
        for (const l of listeners) l();
    }
}

let isDark = document.documentElement.classList.contains('dark');

/** Whether the dark theme is showing (re-renders when it flips, including system changes). */
export function useIsDark(): boolean {
    return useSyncExternalStore(
        (l) => {
            listeners.add(l);
            return () => listeners.delete(l);
        },
        () => isDark
    );
}

matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (state.theme === 'system') applyTheme('system');
});

let revealSequence = 0;

/**
 * Opens a file in its own right panel tab, the reference app's model: one tab per file, appended after the open tabs;
 * opening a file that already has a tab focuses that tab (and reveals the line). An unpinned Files tab gives way to
 * the file tab, whose explorer column shows the same tree beside the file; a pinned one stays.
 * @param path the root-relative path (forward slashes)
 * @param line a line to scroll to and mark, or null
 */
export function openFileTab(path: string, line: number | null = null): void {
    const clean = path.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!clean) return;
    const open = state.openFiles.includes(clean) ? state.openFiles : [...state.openFiles, clean];
    const closed =
        state.closedTabs.includes('files') || isTabPinned('files', state.tabPins)
            ? state.closedTabs
            : [...state.closedTabs, 'files' as PanelTab];
    revealSequence += 1;
    setUi({
        openFiles: open,
        openFile: clean,
        panelTab: `file:${clean}`,
        panelOpen: true,
        closedTabs: closed,
        fileReveal: { path: clean, line, id: revealSequence },
    });
}

/** The path of a file tab id, or null for a fixed tab. */
export function fileOfTab(tab: PanelTabId): string | null {
    return tab.startsWith('file:') ? tab.slice(5) : null;
}

/**
 * Opens a sub-agent's chat in its own right panel tab ("Agent: <title>", the reference app's SideThreadPane), or
 * focuses it when it's open already.
 * @param childChatId the child chat (`<parentChatId>:<id>`)
 */
export function openSubagentTab(childChatId: string): void {
    const open = state.openSubagents.includes(childChatId)
        ? state.openSubagents
        : [...state.openSubagents, childChatId];
    setUi({ openSubagents: open, panelTab: `sub:${childChatId}`, panelOpen: true });
}

/** The child chat id of a sub-agent tab id, or null. */
export function subOfTab(tab: PanelTabId): string | null {
    return tab.startsWith('sub:') ? tab.slice(4) : null;
}

/**
 * Opens the Compare tab on a reference (and the parity item in view), reopening the tab if it was closed.
 * @param target the reference, route, width, mode, saved result and parity item
 */
export function openCompare(target: CompareTarget): void {
    setUi({
        compareTarget: target,
        panelTab: 'compare',
        panelOpen: true,
        closedTabs: state.closedTabs.filter((t) => t !== 'compare'),
    });
}
