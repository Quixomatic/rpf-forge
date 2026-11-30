import * as React from 'react';

/**
 * Forge in the desktop app (packages/forge-desktop): the preload's bridge, and the window chrome the page draws there.
 * A browser tab has no bridge and none of this applies.
 *
 * The app's window has no system title bar (forge-desktop window-chrome.ts, after the reference app): on Windows and
 * Linux the window controls are drawn over the page's top-right corner (the Window Controls Overlay), on macOS the
 * traffic lights sit inset at the top left. So, as the reference app's client does (lib/windowControlsOverlay.ts,
 * index.css `.wco` / `.drag-region`, AppSidebarLayout's traffic-light inset, useTheme's setTheme):
 * - `<html>` gets `electron` (+ `electron-windows`), and `wco` while the overlay is visible (styles.css adjusts the top
 *   bar height and the controls inset from the overlay's geometry);
 * - the top bars are `drag-region`s (buttons and inputs inside stay clickable);
 * - the rightmost top bar keeps clear of the window controls (`wco:pr-[var(--workspace-native-controls-inset)]`);
 * - on macOS the leftmost top bar keeps clear of the traffic lights unless the window is full screen;
 * - the page's theme is sent to the app, so the window controls' symbols and background match it.
 */
export interface ForgeDesktopBridge {
    host: 'desktop';
    platform: string;
    /** Subscribes to the app menu's actions (Settings..., About); returns the unsubscribe. */
    onMenuAction?(listener: (action: string) => void): () => void;
    /** Tells the app the theme the page shows. */
    setTheme?(theme: 'light' | 'dark' | 'system'): Promise<void>;
    /** Whether the window is full screen (macOS). */
    getWindowFullscreenState?(): boolean;
    /** Subscribes to full-screen changes (macOS); returns the unsubscribe. */
    onWindowFullscreenStateChange?(listener: (fullscreen: boolean) => void): () => void;
    /** The app's own updater (getUpdateState, checkForUpdate, downloadUpdate, installUpdate, onUpdateState): see
     * lib/desktop-update.ts, which reads them through desktopUpdateBridge(). */
    getUpdateState?(): Promise<unknown>;
}

/**
 * The bridge, when Forge runs in the desktop app.
 * @returns the bridge, or undefined in a browser tab
 */
export function desktopBridge(): ForgeDesktopBridge | undefined {
    const b = (globalThis as { forgeDesktop?: ForgeDesktopBridge }).forgeDesktop;
    return b?.host === 'desktop' ? b : undefined;
}

/** True when this page runs in the desktop app's window. */
export const isDesktop = !!desktopBridge();
/** True in the desktop app on macOS (traffic lights at the top left). */
export const isMacDesktop = isDesktop && desktopBridge()!.platform === 'darwin';

/** The macOS traffic lights' width plus margin (the reference app's MACOS_TRAFFIC_LIGHTS_LEFT_INSET). */
export const MACOS_TRAFFIC_LIGHTS_LEFT_INSET = 'var(--desktop-window-controls-inset, 90px)';

/** The Window Controls Overlay API (Chromium), when the window has one. */
interface WindowControlsOverlayLike {
    readonly visible: boolean;
    getTitlebarAreaRect(): DOMRect;
    addEventListener(type: 'geometrychange', listener: EventListener): void;
    removeEventListener(type: 'geometrychange', listener: EventListener): void;
}

/** The overlay, or null. */
function windowControlsOverlay(): WindowControlsOverlayLike | null {
    if (typeof navigator === 'undefined') return null;
    return (
        (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlayLike }).windowControlsOverlay ?? null
    );
}

/**
 * Sets up the desktop window chrome on `<html>` once at start: the platform classes, and `wco` while the window
 * controls overlay shows (it follows the overlay's geometry changes). No-op in a browser tab.
 */
export function startDesktopChrome(): void {
    const bridge = desktopBridge();
    if (!bridge || typeof document === 'undefined') return;
    const root = document.documentElement;
    root.classList.add('electron');
    if (bridge.platform === 'win32') root.classList.add('electron-windows');
    const overlay = windowControlsOverlay();
    const update = () => root.classList.toggle('wco', overlay !== null && overlay.visible);
    update();
    overlay?.addEventListener('geometrychange', update);
}

/** The theme last sent to the app (sent again only when it changes). */
let lastDesktopTheme: string | null = null;

/**
 * Sends the page's theme choice to the app (the window controls and background follow it). No-op in a browser tab.
 * @param theme the saved choice
 */
export function syncDesktopTheme(theme: 'light' | 'dark' | 'system'): void {
    const bridge = desktopBridge();
    if (!bridge?.setTheme || lastDesktopTheme === theme) return;
    lastDesktopTheme = theme;
    void bridge.setTheme(theme).catch(() => {
        if (lastDesktopTheme === theme) lastDesktopTheme = null;
    });
}

/** The cached full-screen state (macOS), read synchronously from the app until subscribed. */
let fullscreenSnapshot: boolean | null = null;

/**
 * Subscribes to the window's full-screen state (macOS desktop only).
 * @param onChange called on a change
 */
function subscribeFullscreen(onChange: () => void): () => void {
    const bridge = isMacDesktop ? desktopBridge() : undefined;
    if (!bridge?.getWindowFullscreenState || !bridge.onWindowFullscreenStateChange) return () => {};
    const off = bridge.onWindowFullscreenStateChange((fullscreen) => {
        fullscreenSnapshot = fullscreen;
        onChange();
    });
    // The window may have changed between the first render and this subscription.
    fullscreenSnapshot = bridge.getWindowFullscreenState();
    return () => {
        off();
        fullscreenSnapshot = null;
    };
}

/** The full-screen state now. */
function readFullscreen(): boolean {
    if (fullscreenSnapshot === null) {
        const read = isMacDesktop ? desktopBridge()?.getWindowFullscreenState : undefined;
        fullscreenSnapshot = typeof read === 'function' ? read() : false;
    }
    return fullscreenSnapshot;
}

/**
 * The style for the app shell that reserves the macOS traffic lights' space at the top left (gone in full screen,
 * where macOS hides them). Empty everywhere else.
 */
export function useDesktopShellStyle(): React.CSSProperties {
    const fullscreen = React.useSyncExternalStore(subscribeFullscreen, readFullscreen, () => false);
    return (
        isMacDesktop && !fullscreen ? { '--desktop-leading-inset': MACOS_TRAFFIC_LIGHTS_LEFT_INSET } : {}
    ) as React.CSSProperties;
}

/** The menu actions the app sends, and the Settings section each one opens. */
export const MENU_ACTION_SECTIONS: Record<string, string> = {
    'open-settings': 'general',
    'open-about': 'about',
};

/**
 * Runs the desktop menu's actions in this page: the app's menu owns the accelerators (Ctrl/Cmd+,), and the page
 * decides what they open, as the reference app's menu dispatches to its renderer.
 * @param openSettings opens Settings at a section (lib/settings-nav.tsx)
 */
export function useDesktopMenuActions(openSettings: (section: string | null) => void): void {
    React.useEffect(() => {
        const bridge = desktopBridge();
        if (!bridge?.onMenuAction) return;
        return bridge.onMenuAction((action) => {
            const section = MENU_ACTION_SECTIONS[action];
            if (section) openSettings(section);
        });
    }, [openSettings]);
}
