import { useSyncExternalStore } from 'react';
import { trpcClient } from './trpc';

/**
 * File-tab saves, the reference app's model: there is no Save button. Every edit schedules a write half a second
 * after the last keystroke, one ordered write queue per file, and the file's tab shows a dot while a write is pending.
 * Leaving the file (closing its tab, switching files) flushes at once.
 *
 * Forge's own guarantees stay on top: each write carries the hash of the version it edits, so a file the agent (or
 * anything else) changed meanwhile is refused instead of overwritten, and the server records the write in the edit
 * ledger as a human edit (bursts fold into one record), so undo and the Diff tab keep working.
 */

const DEBOUNCE_MS = 500;

/** A refused or failed write the file's surface shows, with Reload / Overwrite. */
export interface SaveProblem {
    /** `conflict`: the file changed on disk since the version being edited; `failed`: any other error. */
    kind: 'conflict' | 'failed';
    message: string;
}

interface Session {
    projectId: string;
    path: string;
    /** Hash of the version on disk that the next write replaces. */
    baseHash: string;
    /** Newest text not yet confirmed written, or null when everything is saved. */
    latest: string | null;
    timer: ReturnType<typeof setTimeout> | null;
    saving: boolean;
    problem: SaveProblem | null;
}

const sessions = new Map<string, Session>();
const listeners = new Set<() => void>();
// A snapshot object per change, so useSyncExternalStore sees a new value only when something changed.
let version = 0;

const keyOf = (projectId: string, path: string) => `${projectId}\u0000${path}`;

/** Notifies subscribers (tab dots, problem notices). */
function emit(): void {
    version += 1;
    for (const l of listeners) l();
}

/**
 * Writes the newest pending text of a session, then any text queued behind it.
 * @param s the file's session
 */
async function persist(s: Session): Promise<void> {
    if (s.saving || s.latest === null || s.problem) return;
    s.saving = true;
    const text = s.latest;
    try {
        const r = await trpcClient.files.write.mutate({
            projectId: s.projectId,
            path: s.path,
            content: text,
            baseHash: s.baseHash,
        });
        s.baseHash = r.hash;
        // Typing during the write leaves newer text queued; it goes next, from the hash just written.
        if (s.latest === text) s.latest = null;
    } catch (e) {
        const err = e as { message?: string; data?: { code?: string } };
        s.problem = {
            kind: err.data?.code === 'CONFLICT' ? 'conflict' : 'failed',
            message: err.message || 'The file could not be saved',
        };
    } finally {
        s.saving = false;
        emit();
    }
    if (s.latest !== null && !s.problem && !s.timer) void persist(s);
}

/**
 * Opens (or joins) the save session of a file the surface shows. The hash is the version the surface loaded; a
 * session that already exists keeps its own newer hash.
 * @param projectId the project
 * @param path the root-relative path
 * @param baseHash the loaded version's hash
 */
export function openFileSave(projectId: string, path: string, baseHash: string): void {
    const key = keyOf(projectId, path);
    const s = sessions.get(key);
    if (!s) {
        sessions.set(key, { projectId, path, baseHash, latest: null, timer: null, saving: false, problem: null });
        return;
    }
    // A fresh read with nothing pending (an outside change was reloaded) moves the base forward.
    if (s.latest === null && !s.saving) s.baseHash = baseHash;
}

/**
 * Records an edit; the write follows after the debounce.
 * @param projectId the project
 * @param path the root-relative path
 * @param text the file's whole new text
 */
export function changeFileSave(projectId: string, path: string, text: string): void {
    const s = sessions.get(keyOf(projectId, path));
    if (!s) return;
    s.latest = text;
    if (s.timer) clearTimeout(s.timer);
    s.timer = setTimeout(() => {
        s.timer = null;
        void persist(s);
    }, DEBOUNCE_MS);
    emit();
}

/**
 * Writes a file's pending text now (the surface is going away, or the tab is closing).
 * @param projectId the project
 * @param path the root-relative path
 */
export function flushFileSave(projectId: string, path: string): void {
    const s = sessions.get(keyOf(projectId, path));
    if (!s) return;
    if (s.timer) {
        clearTimeout(s.timer);
        s.timer = null;
    }
    void persist(s);
}

/**
 * Resolves a save problem.
 * @param projectId the project
 * @param path the root-relative path
 * @param how `reload` drops the unsaved text (the caller refetches the file); `overwrite` writes it over the version
 *   now on disk, whose hash the caller passes
 * @param diskHash for `overwrite`: the current file's hash
 */
export function resolveFileSave(projectId: string, path: string, how: 'reload' | 'overwrite', diskHash?: string): void {
    const s = sessions.get(keyOf(projectId, path));
    if (!s) return;
    s.problem = null;
    if (how === 'reload') {
        s.latest = null;
        if (s.timer) clearTimeout(s.timer);
        s.timer = null;
        // The next openFileSave (from the reloaded read) sets the new base.
        sessions.delete(keyOf(projectId, path));
        emit();
        return;
    }
    if (diskHash !== undefined) s.baseHash = diskHash;
    emit();
    void persist(s);
}

/** Whether a file has text not yet written. */
export function isFileSavePending(projectId: string, path: string): boolean {
    const s = sessions.get(keyOf(projectId, path));
    return !!s && (s.latest !== null || s.saving);
}

/** The newest unsaved text of a file, or null. */
export function pendingFileText(projectId: string, path: string): string | null {
    return sessions.get(keyOf(projectId, path))?.latest ?? null;
}

function subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
}

/**
 * Re-renders on every save state change and returns the change counter (read the helpers above during render).
 */
export function useFileSaves(): number {
    return useSyncExternalStore(subscribe, () => version);
}

/** A file's save problem, or null (re-renders when it changes). */
export function useFileSaveProblem(projectId: string, path: string): SaveProblem | null {
    useFileSaves();
    return sessions.get(keyOf(projectId, path))?.problem ?? null;
}

// Closing the window flushes pending writes (best effort: the request may not finish before unload).
if (typeof window !== 'undefined')
    window.addEventListener('pagehide', () => {
        for (const s of sessions.values()) if (s.latest !== null) flushFileSave(s.projectId, s.path);
    });
