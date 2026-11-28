/**
 * Stale chunks after an update (`rpf update`, or a rebuild) while a Forge tab is open: the tab's code asks for lazy
 * chunks (the diff view, CodeMirror, xterm) by their old hashed names, which are gone, and the server answers 404.
 * Browsers cache a failed dynamic import for the page, so only a reload retries it. As the reference app does, one
 * reload per build fetches the fresh index; a second failure in the same build is left to surface as an error, so a
 * genuinely broken chunk can't loop.
 */

const KEY = 'forge.chunk-reloaded';

/** The running build: the entry script's hashed file name (it changes with every build). */
function buildId(): string {
    const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src]');
    return entry?.src || 'dev';
}

/**
 * Reloads the page once for this build.
 * @returns true when a reload was started
 */
export function reloadOnceForChunkError(): boolean {
    try {
        const build = buildId();
        if (sessionStorage.getItem(KEY) === build) return false;
        sessionStorage.setItem(KEY, build);
    } catch {
        // Without storage there is no loop guard: don't reload.
        return false;
    }
    window.location.reload();
    return true;
}

/** Messages browsers give a failed dynamic import (Chromium, Firefox, Safari). */
const CHUNK_ERRORS = [
    'Failed to fetch dynamically imported module',
    'error loading dynamically imported module',
    'Importing a module script failed',
];

/** Whether an error is a failed chunk load. */
export function isChunkLoadError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : '';
    return CHUNK_ERRORS.some((m) => message.startsWith(m));
}

/**
 * Registers the handlers, before the app renders: Vite's `vite:preloadError` (a lazy import or its preloads failed)
 * and unhandled rejections from a dynamic import outside Vite's helper.
 */
export function handleChunkLoadErrors(): void {
    window.addEventListener('vite:preloadError', (event) => {
        if (reloadOnceForChunkError()) event.preventDefault();
    });
    window.addEventListener('unhandledrejection', (event) => {
        if (isChunkLoadError(event.reason) && reloadOnceForChunkError()) event.preventDefault();
    });
}
