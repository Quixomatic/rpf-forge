import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { ForgeContext } from './context.ts';
import { undoEdit } from './ledger.ts';

/**
 * Staying current with the instance (.plans/forge-repull.md): is the project behind the portal on its instance, and the
 * re-pull that catches it up. The behavior follows T3 Code's git status for a branch behind its upstream
 * (GitActionsControl.logic.ts: when behind, the primary action becomes Pull and pushing says "pull first";
 * VcsStatusBroadcaster / VcsAutomaticFetchInterval: a background fetch while the app is open), rebuilt for a
 * workspace whose "upstream" is the instance.
 *
 * - The check is the workspace engine's `behind` (one metadata read, no file content). It runs when a client asks: on
 *   opening the project, when the window comes back into view, every few minutes while a project is on screen, and
 *   on demand. Checks closer together than MIN_GAP_MS reuse the last answer, so several tabs never multiply the reads.
 * - The pull's dry run (`pull { check: true }`) is what the dialog shows; the pull itself is the engine's three-way
 *   re-pull (instance changes taken, local edits kept, collisions left as conflicts).
 * - Every file a pull changes goes into the edit ledger as a `pull` record (its before and after), so the Diff tab
 *   and undo see it. "Undo pull" restores the files the pull changed; the base stays at the instance's latest, so the
 *   old versions then read as local changes (a push would write them back), which is what they are.
 */

/** Checks closer together than this reuse the last answer (unless forced). */
export const MIN_GAP_MS = 60_000;

/** The last behind check of a project. */
export interface SyncCheck {
    at: string;
    result?: Record<string, any>;
    error?: { message: string; code?: string };
    /**
     * The git upstream (behind / ahead commits, incoming files; rpf-core git-sync.ts). From the behind check, or read on
     * its own when the instance couldn't be asked: git doesn't need the instance.
     */
    git?: Record<string, any>;
}

/** One file a pull changed. */
export interface PulledFile {
    path: string;
    status: 'added' | 'modified' | 'deleted';
    editId: string;
}

/** The last pull of a project (for the dialog's result and its undo). */
export interface PullRecord {
    id: string;
    /** 'instance' (the three-way re-pull) or 'git' (a fast-forward from the git upstream; undone with git, not here). */
    source: 'instance' | 'git';
    at: string;
    result: Record<string, any>;
    files: PulledFile[];
    undone?: boolean;
}

/** Folders a pull never writes and the ledger doesn't track (the engine's own state, tooling). */
const SKIP_DIRS = new Set(['.forge', '.git', 'node_modules', '.claude']);
/** Files above this size aren't kept as text in the ledger (images are bytes; the engine re-pulls them). */
const MAX_TEXT = 2 * 1024 * 1024;

/**
 * The project's text files (path → content), as the ledger keeps them: binary and large files are left out.
 * @param root the project folder
 */
export function readTextFiles(root: string): Map<string, string> {
    const out = new Map<string, string>();
    const walk = (d: string) => {
        if (!existsSync(d)) return;
        for (const name of readdirSync(d)) {
            const full = join(d, name);
            const st = statSync(full);
            if (st.isDirectory()) {
                if (!SKIP_DIRS.has(name)) walk(full);
                continue;
            }
            if (st.size > MAX_TEXT) continue;
            const buf = readFileSync(full);
            if (buf.subarray(0, 8192).includes(0)) continue;
            out.set(relative(root, full).split(sep).join('/'), buf.toString('utf8'));
        }
    };
    walk(root);
    return out;
}

/**
 * The record a project file belongs to, as the engine keys records (components/@ns/key/… → component:ns/key).
 * portal.mjs holds every structure record, so it maps to '*' (any structure record).
 * @param rel the root-relative path
 */
export function recordOfFile(rel: string): string {
    if (rel === 'portal.mjs') return '*';
    let m = /^components\/@([a-z0-9_-]+)\/([a-z0-9-]+)\//.exec(rel);
    if (m) return `component:${m[1]}/${m[2]}`;
    m = /^themes\/([^/]+)\//.exec(rel);
    if (m) return `theme:${m[1]}`;
    m = /^assets\/(.+)$/.exec(rel);
    if (m) return `image:${m[1]}`;
    return '';
}

/** Structure records (the ones portal.mjs holds): not a component, theme or image. */
const isStructure = (key: string) => !/^(component|theme|image|file):/.test(key);

/**
 * The warning the agent gets before it edits a file whose record changed on the instance since the last pull ('' when
 * it didn't, or no check has run). Read from the last check only: it never calls the instance.
 * @param check the project's last check
 * @param rel the root-relative path being written
 */
export function behindWarning(check: SyncCheck | undefined, rel: string): string {
    const out: string[] = [];
    // The git upstream: a teammate's commit changes this very file.
    const g = check?.git;
    if (g && g.upstream && g.behind > 0 && Array.isArray(g.incoming) && g.incoming.includes(rel))
        out.push(
            `Behind git: a commit on ${g.upstream} you don't have changes ${rel}. Tell the user and suggest pulling git first (workspace_pull with git: true) before editing it.`
        );
    const r = check?.result;
    const rec = recordOfFile(rel);
    if (r && r.behind && Array.isArray(r.changes) && rec) {
        const hits = r.changes.filter((c: any) => (rec === '*' ? isStructure(c.key) : c.key === rec));
        if (hits.length) {
            const what = hits
                .slice(0, 5)
                .map(
                    (c: any) =>
                        `${c.key}${c.updatedBy ? ` (${c.updatedBy}${c.updatedOn ? ', ' + c.updatedOn : ''})` : ''}`
                )
                .join(', ');
            out.push(
                `Behind the instance: ${what}${hits.length > 5 ? ` and ${hits.length - 5} more` : ''} changed on the instance since this workspace's last pull. ` +
                    'Your edit lands on an old version and will conflict. Tell the user and suggest Pull latest (or run workspace_pull with check: true, then workspace_pull) before editing it.'
            );
        }
    }
    return out.join(' ');
}

export class SyncManager {
    private checks = new Map<string, SyncCheck>();
    private running = new Map<string, Promise<SyncCheck>>();
    private pulls = new Map<string, PullRecord>();
    private pulling = new Set<string>();

    constructor(private readonly ctx: ForgeContext) {}

    private engine() {
        const w = this.ctx.core.workspace;
        if (!w || !w.behind || !w.pull)
            throw Object.assign(new Error('Pulling is not available in this run'), { code: 'unavailable' });
        return w as Required<typeof w>;
    }

    private project(projectId: string) {
        const p = this.ctx.store.project(projectId);
        if (!p) throw new Error('Unknown project');
        return p;
    }

    /** The project's last check, last pull and whether one is running (no instance call). */
    state(projectId: string) {
        return {
            check: this.checks.get(projectId) || null,
            pull: this.pulls.get(projectId) || null,
            checking: this.running.has(projectId),
            pulling: this.pulling.has(projectId),
        };
    }

    /** The last check (the agent's write warnings read it). */
    last(projectId: string): SyncCheck | undefined {
        return this.checks.get(projectId);
    }

    /**
     * Is the project behind its instance? Reuses an answer younger than MIN_GAP_MS unless forced, and joins a check
     * already running. A folder that isn't a workspace answers without asking the instance.
     * @param force check now even when the last answer is fresh
     */
    async check(projectId: string, force = false): Promise<SyncCheck> {
        const p = this.project(projectId);
        const last = this.checks.get(projectId);
        if (!force && last && Date.now() - Date.parse(last.at) < MIN_GAP_MS) return last;
        const inflight = this.running.get(projectId);
        if (inflight) return inflight;
        const run = (async (): Promise<SyncCheck> => {
            if (!this.ctx.core.workspaceFacts(p.path)) {
                const st: SyncCheck = {
                    at: new Date().toISOString(),
                    error: { message: 'Not a workspace', code: 'not_workspace' },
                };
                this.checks.set(projectId, st);
                return st;
            }
            let st: SyncCheck;
            try {
                const result = await this.engine().behind(p.path);
                st = { at: new Date().toISOString(), result, git: result.git };
            } catch (e: any) {
                // An unreachable instance or a missing profile: the indicator shows it; the last good answer is kept,
                // and git is still read (it needs no instance).
                const git = await this.ctx.core.workspace?.git?.(p.path).catch(() => undefined);
                st = {
                    at: new Date().toISOString(),
                    result: last?.result,
                    git: git || last?.git,
                    error: { message: String(e?.message || e), code: e?.code },
                };
            }
            this.checks.set(projectId, st);
            return st;
        })();
        this.running.set(projectId, run);
        this.ctx.bus.emit({ type: 'sync', projectId });
        try {
            return await run;
        } finally {
            this.running.delete(projectId);
            this.ctx.bus.emit({ type: 'sync', projectId });
        }
    }

    /** The pull's dry run: what it takes, the conflicts it leaves, what it restores (writes nothing). */
    plan(projectId: string) {
        return this.engine().pull(this.project(projectId).path, { check: true });
    }

    /**
     * The re-pull. Files it changes are recorded in the ledger as `pull` edits (one id per pull), the push plan goes
     * stale through the files event, and the behind check runs again.
     */
    pull(projectId: string): Promise<PullRecord> {
        return this.run(projectId, 'instance');
    }

    /**
     * The git pull (`git pull --ff-only` from the upstream, rpf-core gitPull): teammates' commits. Its file changes go
     * into the ledger like the instance pull's; undoing it is git's job (no Undo pull). Refused (diverged, local edits
     * in the way) results come back as they are.
     */
    gitPull(projectId: string): Promise<PullRecord> {
        return this.run(projectId, 'git');
    }

    /** One pull of either upstream, its file changes recorded in the ledger as `pull` edits. */
    private async run(projectId: string, source: 'instance' | 'git'): Promise<PullRecord> {
        const p = this.project(projectId);
        if (this.pulling.has(projectId))
            throw Object.assign(new Error('A pull is already running for this project'), { code: 'running' });
        this.pulling.add(projectId);
        this.ctx.bus.emit({ type: 'sync', projectId });
        try {
            const before = readTextFiles(p.path);
            const result = await this.engine().pull(p.path, source === 'git' ? { git: true } : { check: false });
            const after = readTextFiles(p.path);
            const id = randomUUID();
            const files: PulledFile[] = [];
            const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
            for (const path of paths) {
                const b = before.has(path) ? before.get(path)! : null;
                const a = after.has(path) ? after.get(path)! : null;
                if (b === a) continue;
                const rec = this.ctx.ledger.record(p.id, { chatId: '', turnId: id, path, kind: 'pull' }, b, a);
                files.push({
                    path,
                    status: b === null ? 'added' : a === null ? 'deleted' : 'modified',
                    editId: rec.editId,
                });
            }
            const pr: PullRecord = { id, source, at: new Date().toISOString(), result, files };
            this.pulls.set(projectId, pr);
            this.ctx.bus.emit({ type: 'files', projectId });
            // The indicator moves at once: the next check reads the new base.
            void this.check(projectId, true).catch(() => undefined);
            return pr;
        } finally {
            this.pulling.delete(projectId);
            this.ctx.bus.emit({ type: 'sync', projectId });
        }
    }

    /**
     * Restores the files the last pull changed, newest first (forge.workspace.json stays: the base is the instance's
     * latest, so the restored versions read as local changes). Stops at the first file that changed since.
     */
    undoPull(
        projectId: string,
        pullId: string
    ): { ok: boolean; undone: number; conflictPath?: string; message?: string } {
        const p = this.project(projectId);
        const pr = this.pulls.get(projectId);
        if (!pr || pr.id !== pullId || pr.undone || pr.source !== 'instance')
            throw Object.assign(new Error('That pull is not the last one, or it was already undone'), {
                code: 'stale',
            });
        const recs = this.ctx.ledger
            .all(p.id)
            .filter((r) => r.kind === 'pull' && r.turnId === pullId && r.path !== 'forge.workspace.json')
            .reverse();
        let undone = 0;
        for (const rec of recs) {
            const r = undoEdit(this.ctx.ledger, p.id, p.path, rec, '');
            if (!r.ok) {
                this.ctx.bus.emit({ type: 'files', projectId });
                return { ok: false, undone, conflictPath: rec.path, message: r.message };
            }
            undone++;
        }
        pr.undone = true;
        this.ctx.bus.emit({ type: 'files', projectId });
        void this.check(projectId, true).catch(() => undefined);
        return { ok: true, undone };
    }
}
