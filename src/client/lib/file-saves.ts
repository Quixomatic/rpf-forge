import { useSyncExternalStore } from 'react';
import { trpcClient } from './trpc';
import { merge3 } from './merge3';

/**
 * File-tab saves, the reference app's model: there is no Save button. Every edit schedules a write half a second
 * after the last keystroke, one ordered write queue per file, and the file's tab shows a dot while a write is pending.
 * Leaving the file (closing its tab, switching files) flushes at once. As in the reference app, an open file with no
 * unsaved edits follows the disk live (lib/live.ts refetches it on every file event); confirmed writes update the
 * cached read, so the editor never falls back to an older copy.
 *
 * Forge's own guarantees stay on top: each write carries the hash of the version it edits, so a file the agent (or
 * anything else) changed meanwhile is refused instead of overwritten, and the server records the write in the edit
 * ledger as a human edit (bursts fold into one record), so undo and the Diff tab keep working. A refused write is
 * merged with the file on disk (lib/merge3.ts): changes on different lines combine and the merge is saved; lines both
 * sides changed are a conflict the user settles while seeing both versions, so neither side is lost silently.
 */

const DEBOUNCE_MS = 500;

/** The markers merge3 writes, used to hold saves while the user resolves them. */
const MARKERS = { mine: 'yours', theirs: 'on disk' };
const MARKER_RE = /^<<<<<<< yours$[\s\S]*^>>>>>>> on disk$/m;

/** A refused or failed write the file's surface shows. */
export type SaveProblem =
    | {
          /** The file changed on disk and both sides changed the same lines. */
          kind: 'conflict';
          message: string;
          /** The file on disk now, and its hash. */
          disk: string;
          diskHash: string;
          /** The user's unsaved text. */
          mine: string;
          /** Both merged, the conflicting hunks between `<<<<<<< yours` / `>>>>>>> on disk` markers. */
          merged: string;
      }
    | {
          /** Any other error (the write can be retried as is). */
          kind: 'failed';
          message: string;
      };

/** A note for the user that doesn't stop saving: a merge happened, or conflict markers hold the save. */
export type SaveNotice = 'merged' | 'markers' | null;

interface Session {
    projectId: string;
    path: string;
    /** Hash of the version on disk that the next write replaces. */
    baseHash: string;
    /** That version's text: the base of a three-way merge when a write is refused. */
    baseText: string;
    /** Newest text not yet confirmed written, or null when everything is saved. */
    latest: string | null;
    timer: ReturnType<typeof setTimeout> | null;
    saving: boolean;
    problem: SaveProblem | null;
    notice: SaveNotice;
}

const sessions = new Map<string, Session>();
const listeners = new Set<() => void>();
/** Told the file's version on disk after a confirmed write or a merge (lib/live.ts updates the cached read). */
const versionListeners = new Set<(projectId: string, path: string, content: string, hash: string) => void>();
// A snapshot object per change, so useSyncExternalStore sees a new value only when something changed.
let version = 0;

const keyOf = (projectId: string, path: string) => `${projectId}\u0000${path}`;

/** Notifies subscribers (tab dots, problem notices). */
function emit(): void {
    version += 1;
    for (const l of listeners) l();
}

/**
 * Tells the version listeners what the file on disk is now.
 * @param s the file's session
 * @param content the text on disk
 * @param hash its hash
 */
function announce(s: Session, content: string, hash: string): void {
    for (const l of versionListeners) l(s.projectId, s.path, content, hash);
}

/**
 * Subscribes to the file versions the saves learn (a write confirmed, a merge read the disk).
 * @param fn called with the project, the path, the text on disk and its hash
 * @returns the unsubscribe function
 */
export function onFileVersion(
    fn: (projectId: string, path: string, content: string, hash: string) => void
): () => void {
    versionListeners.add(fn);
    return () => versionListeners.delete(fn);
}

/**
 * After a refused write: reads the file now and merges the user's text into it. A clean merge becomes the text to
 * write (the editor shows it, since the surface renders the pending text); a conflict becomes the problem the surface
 * shows with both versions.
 * @param s the file's session
 */
async function reconcile(s: Session): Promise<void> {
    let disk: { content: string; hash: string; binary: boolean; tooLarge: boolean };
    try {
        disk = await trpcClient.files.read.query({ projectId: s.projectId, path: s.path });
    } catch (e) {
        s.problem = { kind: 'failed', message: (e as Error).message || 'The file could not be read' };
        return;
    }
    if (disk.binary || disk.tooLarge) {
        s.problem = { kind: 'failed', message: 'The file on disk is no longer text the editor can open' };
        return;
    }
    // The newest text: typing during the read counts.
    const mine = s.latest ?? '';
    const m = merge3(s.baseText, mine, disk.content, MARKERS);
    if (m.conflicts) {
        s.problem = {
            kind: 'conflict',
            message: 'The file changed on disk and both versions changed the same lines',
            disk: disk.content,
            diskHash: disk.hash,
            mine,
            merged: m.text,
        };
        return;
    }
    s.baseHash = disk.hash;
    s.baseText = disk.content;
    s.latest = m.text === disk.content ? null : m.text;
    s.notice = 'merged';
    announce(s, disk.content, disk.hash);
}

/**
 * Writes the newest pending text of a session, then any text queued behind it. Text with unresolved conflict
 * markers waits (nothing on disk changes until the user resolves them).
 * @param s the file's session
 */
async function persist(s: Session): Promise<void> {
    if (s.saving || s.latest === null || s.problem) return;
    if (MARKER_RE.test(s.latest)) {
        if (s.notice !== 'markers') {
            s.notice = 'markers';
            emit();
        }
        return;
    }
    if (s.notice === 'markers') s.notice = null;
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
        s.baseText = text;
        // The cached read becomes this version before the pending text clears, so the editor keeps showing it.
        announce(s, text, r.hash);
        // Typing during the write leaves newer text queued; it goes next, from the hash just written.
        if (s.latest === text) s.latest = null;
    } catch (e) {
        const err = e as { message?: string; data?: { code?: string } };
        if (err.data?.code === 'CONFLICT') await reconcile(s);
        else s.problem = { kind: 'failed', message: err.message || 'The file could not be saved' };
    } finally {
        s.saving = false;
        emit();
    }
    if (s.latest !== null && !s.problem && !s.timer) void persist(s);
}

/**
 * Opens (or joins) the save session of a file the surface shows. The hash and text are the version the surface
 * loaded; a session that already exists keeps its own base while it has unsaved text.
 * @param projectId the project
 * @param path the root-relative path
 * @param baseHash the loaded version's hash
 * @param baseText the loaded version's text
 */
export function openFileSave(projectId: string, path: string, baseHash: string, baseText: string): void {
    const key = keyOf(projectId, path);
    const s = sessions.get(key);
    if (!s) {
        sessions.set(key, {
            projectId,
            path,
            baseHash,
            baseText,
            latest: null,
            timer: null,
            saving: false,
            problem: null,
            notice: null,
        });
        return;
    }
    // A fresh read with nothing pending (the disk changed and the view followed it) moves the base forward.
    if (s.latest === null && !s.saving && !s.problem) {
        s.baseHash = baseHash;
        s.baseText = baseText;
    }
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
    if (s.notice === 'merged') s.notice = null;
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
 * @param how `disk` drops the unsaved text for the version on disk; `mine` writes the user's text over the version
 *   on disk the conflict showed (a newer change is merged again, never overwritten); `markers` puts both versions
 *   in the editor between conflict markers (saves wait until they are resolved); `retry` repeats a failed write
 */
export async function resolveFileSave(
    projectId: string,
    path: string,
    how: 'disk' | 'mine' | 'markers' | 'retry'
): Promise<void> {
    const s = sessions.get(keyOf(projectId, path));
    if (!s) return;
    const p = s.problem;
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    if (how === 'retry' || !p) {
        s.problem = null;
        emit();
        void persist(s);
        return;
    }
    if (how === 'disk') {
        // A fresh read: the file may have changed again since the conflict was shown.
        let disk: { content: string; hash: string } | null = null;
        try {
            disk = await trpcClient.files.read.query({ projectId, path });
        } catch {
            disk = p.kind === 'conflict' ? { content: p.disk, hash: p.diskHash } : null;
        }
        s.problem = null;
        s.latest = null;
        s.notice = null;
        if (disk) {
            s.baseHash = disk.hash;
            s.baseText = disk.content;
            announce(s, disk.content, disk.hash);
        }
        emit();
        return;
    }
    if (p.kind !== 'conflict') return;
    s.problem = null;
    s.baseHash = p.diskHash;
    s.baseText = p.disk;
    if (how === 'markers') {
        s.latest = p.merged;
        s.notice = 'markers';
        announce(s, p.disk, p.diskHash);
        emit();
        return;
    }
    s.latest = p.mine;
    s.notice = null;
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

/**
 * Subscribes to save state changes.
 * @param l the listener
 */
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

/** A file's save notice, or null (re-renders when it changes). */
export function useFileSaveNotice(projectId: string, path: string): SaveNotice {
    useFileSaves();
    return sessions.get(keyOf(projectId, path))?.notice ?? null;
}

/**
 * Dismisses a file's notice.
 * @param projectId the project
 * @param path the root-relative path
 */
export function dismissFileSaveNotice(projectId: string, path: string): void {
    const s = sessions.get(keyOf(projectId, path));
    if (!s || !s.notice) return;
    s.notice = null;
    emit();
}

// Closing the window flushes pending writes (best effort: the request may not finish before unload).
if (typeof window !== 'undefined')
    window.addEventListener('pagehide', () => {
        for (const s of sessions.values()) if (s.latest !== null) flushFileSave(s.projectId, s.path);
    });
