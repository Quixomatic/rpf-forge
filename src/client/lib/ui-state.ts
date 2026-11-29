import { useSyncExternalStore } from 'react';

/**
 * Layout state that survives reloads (localStorage): sidebar open and width, the right panel, its active tab, the
 * terminal drawer, the theme. A tiny external store instead of a state library: a handful of keys, read everywhere.
 */

export type PanelTab =
    | 'build'
    | 'preview'
    | 'agent'
    | 'diff'
    | 'files'
    | 'file'
    | 'refs'
    | 'terminal'
    | 'problems'
    | 'plan';
/** A right panel tab: one of the fixed tabs, or an open file's own tab (`file:<root-relative path>`). */
export type PanelTabId = PanelTab | `file:${string}`;
export type Theme = 'system' | 'light' | 'dark';

export interface UiState {
    sidebarOpen: boolean;
    sidebarWidth: number;
    panelOpen: boolean;
    panelWidth: number;
    panelTab: PanelTabId;
    /** Right panel tabs the user closed (the + menu opens them again; opening one from elsewhere does too). */
    closedTabs: PanelTab[];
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
    /** The line to reveal in a file tab, set by whoever opened it (not saved). */
    fileReveal: { path: string; line: number | null; id: number } | null;
    /** The push dialog is open (it re-plans every time it opens). */
    pushOpen: boolean;
    /** The new-project wizard: closed (''), or open at its start step with a start preselected. */
    newProject: '' | 'choose' | 'new' | 'pull' | 'copy';
    theme: Theme;
    /** The sidebar's view: chats by recency (cards) or grouped under their projects. */
    sidebarView: 'recent' | 'projects';
}

const DEFAULTS: UiState = {
    sidebarOpen: true,
    sidebarWidth: 256,
    panelOpen: true,
    panelWidth: 540,
    panelTab: 'preview',
    closedTabs: [],
    drawerOpen: false,
    drawerHeight: 280,
    activeTerminal: '',
    diffScope: 'session',
    diffSplit: false,
    diffPath: '',
    openFile: '',
    openFiles: [],
    fileReveal: null,
    pushOpen: false,
    newProject: '',
    theme: 'system',
    sidebarView: 'projects',
};

const KEY = 'forge.ui';

function load(): UiState {
    try {
        const v = JSON.parse(localStorage.getItem(KEY) || '{}');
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
    localStorage.setItem(KEY, JSON.stringify(rest));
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
 * opening a file that already has a tab focuses that tab (and reveals the line). The standalone Files tab gives way to
 * the file tab, whose explorer column shows the same tree beside the file.
 * @param path the root-relative path (forward slashes)
 * @param line a line to scroll to and mark, or null
 */
export function openFileTab(path: string, line: number | null = null): void {
    const clean = path.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!clean) return;
    const open = state.openFiles.includes(clean) ? state.openFiles : [...state.openFiles, clean];
    const closed = state.closedTabs.includes('files') ? state.closedTabs : [...state.closedTabs, 'files' as PanelTab];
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
