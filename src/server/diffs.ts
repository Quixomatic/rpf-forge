import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { ForgeContext } from './context.ts';
import { ofChat, sha, type EditRecord } from './ledger.ts';
import { lineStat } from './agent/file-tools.ts';
import { gitInfo } from './project-info.ts';
import { resolveInRoot } from './agent/sandbox.ts';
import { LOCAL_ONLY } from '@quixomatic/rpf-core/workspace/layout.ts';

/**
 * The Diff tab's scopes (design §6): what changed in a chat's latest turn, in the chat's session (since its first edit,
 * or since the user last accepted a file), or against git HEAD. Agent edits come from the ledger; a file whose content
 * differs from the ledger's last version of it was changed outside Forge (the user, their editor, a tool) and is shown
 * as such, never reverted automatically.
 */

export type DiffScope = 'turn' | 'session' | 'head' | 'instance';

// LOCAL_ONLY (rpf-core workspace/layout.ts): files the workspace engine keeps local (never pushed), so they never
// differ from the instance base (README.md, forge.workspace.json, the dotfiles, stage.json, tsconfig.json).

/** Every file under a folder (relative, forward slashes), skipping .git, .forge, node_modules and .claude. */
function listTree(dir: string): string[] {
    const out: string[] = [];
    if (!existsSync(dir)) return out;
    const walk = (d: string) => {
        for (const name of readdirSync(d)) {
            const full = join(d, name);
            if (statSync(full).isDirectory()) {
                if (name === '.forge' || name === 'node_modules' || name === '.git' || name === '.claude') continue;
                walk(full);
            } else out.push(relative(dir, full).split(sep).join('/'));
        }
    };
    walk(dir);
    return out;
}

/**
 * The instance base (the workspace engine's `.forge/base/`, the files as of the last pull or push): path → text, for
 * the "vs instance" scope. Read locally, so the scope never calls the instance. Empty when the folder has no base yet.
 */
function instanceBase(root: string): Map<string, string | null> {
    const baseDir = join(root, '.forge', 'base');
    const out = new Map<string, string | null>();
    if (!existsSync(join(baseDir, 'portal.mjs'))) return out;
    for (const p of listTree(baseDir)) if (!LOCAL_ONLY.has(p)) out.set(p, readCurrent(baseDir, p));
    return out;
}

export interface ChangedFile {
    path: string;
    status: 'modified' | 'added' | 'deleted';
    added: number;
    removed: number;
    /** agent: last written by Forge; outside: changed since Forge's last write; git: from git status (head scope). */
    origin: 'agent' | 'outside' | 'git';
}

/** Reads a project file as text (null when absent, a folder, or larger than 2 MB). */
function readCurrent(root: string, rel: string): string | null {
    const abs = join(root, rel);
    if (!existsSync(abs)) return null;
    const st = statSync(abs);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
    return readFileSync(abs, 'utf8');
}

/** The file as git HEAD has it (null when untracked or no repository). */
function gitHead(root: string, rel: string): string | null {
    try {
        return execFileSync('git', ['show', `HEAD:${rel}`], {
            cwd: root,
            encoding: 'utf8',
            windowsHide: true,
            maxBuffer: 8 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'ignore'],
        });
    } catch {
        return null;
    }
}

/**
 * The base version of each file for a scope (path → base text, null for "didn't exist").
 * @param recs the chat's ledger records (oldest first)
 */
function bases(
    ctx: ForgeContext,
    projectId: string,
    recs: EditRecord[],
    scope: DiffScope,
    turnId?: string
): Map<string, string | null> {
    const out = new Map<string, string | null>();
    const turn = scope === 'turn' ? turnId || [...recs].reverse().find((r) => r.turnId)?.turnId : undefined;
    for (const r of recs) {
        if (scope === 'turn' && r.turnId !== turn) continue;
        // Accepting a file moves its session base to that moment.
        if (r.kind === 'accept') {
            if (scope === 'session') out.set(r.path, ctx.ledger.getText(projectId, r.after));
            continue;
        }
        if (!out.has(r.path)) out.set(r.path, ctx.ledger.getText(projectId, r.before));
    }
    return out;
}

/** Last version Forge wrote of each path (to tell outside edits apart). */
function lastWritten(projectId: string, all: EditRecord[]): Map<string, string | null> {
    const m = new Map<string, string | null>();
    for (const r of all) if (r.kind !== 'accept') m.set(r.path, r.after);
    return m;
}

/**
 * The changed files of a scope.
 * @param chatId the chat (turn and session scopes)
 */
export async function changedFiles(
    ctx: ForgeContext,
    projectId: string,
    chatId: string,
    scope: DiffScope,
    turnId?: string
): Promise<ChangedFile[]> {
    const project = ctx.store.project(projectId);
    if (!project) return [];
    const root = project.path;
    const all = ctx.ledger.all(projectId);
    const written = lastWritten(projectId, all);
    const files: ChangedFile[] = [];
    const push = (path: string, base: string | null, cur: string | null, origin: ChangedFile['origin']) => {
        if (base === cur) return;
        const st = lineStat(base, cur);
        files.push({ path, status: base === null ? 'added' : cur === null ? 'deleted' : 'modified', ...st, origin });
    };
    if (scope === 'head') {
        const git = await gitInfo(root);
        // Without a commit there is nothing to compare with: every file would show as added (headState says why).
        if (git.unborn) return [];
        for (const path of Object.keys(git.changes)) push(path, gitHead(root, path), readCurrent(root, path), 'git');
    } else if (scope === 'instance') {
        const base = instanceBase(root);
        if (!base.size) return [];
        const paths = new Set([...base.keys(), ...listTree(root).filter((p) => !LOCAL_ONLY.has(p))]);
        for (const path of paths) {
            const cur = readCurrent(root, path);
            const curHash = cur === null ? null : sha(cur);
            push(path, base.get(path) ?? null, cur, written.get(path) === curHash ? 'agent' : 'outside');
        }
    } else {
        const recs = all.filter((r) => ofChat(r, chatId));
        for (const [path, base] of bases(ctx, projectId, recs, scope, turnId)) {
            const cur = readCurrent(root, path);
            const curHash = cur === null ? null : sha(cur);
            push(path, base, cur, written.get(path) === curHash ? 'agent' : 'outside');
        }
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
}

/** What the git HEAD scope has to compare with. */
export interface HeadState {
    state: 'ready' | 'no-commits' | 'no-repository' | 'unavailable';
    /** Why git could not answer (`unavailable`). */
    problem?: string;
}

/**
 * Whether a project has a git HEAD to compare with, for the Diff tab's empty states.
 * @param ctx the server context
 * @param projectId the project
 */
export async function headState(ctx: ForgeContext, projectId: string): Promise<HeadState> {
    const project = ctx.store.project(projectId);
    if (!project) return { state: 'no-repository' };
    const git = await gitInfo(project.path);
    if (git.repo) return { state: git.unborn ? 'no-commits' : 'ready' };
    return git.problem ? { state: 'unavailable', problem: git.problem } : { state: 'no-repository' };
}

/** Base and current text of one file in a scope (for the diff view). */
export function fileDiff(
    ctx: ForgeContext,
    projectId: string,
    chatId: string,
    scope: DiffScope,
    path: string,
    turnId?: string
) {
    const project = ctx.store.project(projectId);
    if (!project) throw new Error('Unknown project');
    // The path comes from the browser: keep it inside the project (and so inside .forge/base for the instance scope).
    resolveInRoot(project.path, path);
    const cur = readCurrent(project.path, path);
    if (scope === 'head') return { path, old: gitHead(project.path, path) ?? '', new: cur ?? '' };
    if (scope === 'instance')
        return {
            path,
            old: (!LOCAL_ONLY.has(path) && readCurrent(join(project.path, '.forge', 'base'), path)) || '',
            new: cur ?? '',
        };
    const recs = ctx.ledger.all(projectId).filter((r) => ofChat(r, chatId));
    const base = bases(ctx, projectId, recs, scope, turnId).get(path);
    return { path, old: base ?? '', new: cur ?? '' };
}

/**
 * Same-file warnings for parallel chats (design §4.2): files this chat's latest turn edited that another chat's latest
 * turn also edited, while either chat is running. Returns one entry per (file, other chat).
 */
export function overlaps(
    ctx: ForgeContext,
    projectId: string,
    chatId: string
): { path: string; chatId: string; title: string; running: boolean }[] {
    const me = ctx.store.chat(projectId, chatId);
    if (!me) return [];
    const all = ctx.ledger.all(projectId).filter((r) => r.kind === 'agent');
    const latestTurn = (c: { messages: { id: string; role: string }[] }) =>
        [...c.messages].reverse().find((m) => m.role === 'user')?.id || '';
    const pathsOf = (cid: string, turn: string) =>
        new Set(all.filter((r) => ofChat(r, cid) && r.turnId === turn).map((r) => r.path));
    const mine = pathsOf(chatId, latestTurn(me));
    if (!mine.size) return [];
    const out: { path: string; chatId: string; title: string; running: boolean }[] = [];
    const meRunning = ctx.runs.has(chatId);
    for (const s of ctx.store.chats(projectId)) {
        if (s.id === chatId) continue;
        const running = ctx.runs.has(s.id);
        if (!running && !meRunning) continue;
        const other = ctx.store.chat(projectId, s.id);
        if (!other) continue;
        for (const path of pathsOf(s.id, latestTurn(other)))
            if (mine.has(path)) out.push({ path, chatId: s.id, title: other.title, running });
    }
    return out;
}

/**
 * Watches project folders for changes (the agent's, the user's, an editor's) and tells the UI, debounced, so the
 * Diff tab, the file tree and open file tabs refresh. `.git/`, `.forge/` and `node_modules/` are ignored.
 */
export class FileWatchers {
    private watchers = new Map<string, FSWatcher>();
    private timers = new Map<string, NodeJS.Timeout>();
    constructor(private readonly ctx: ForgeContext) {}

    ensure(projectId: string): void {
        if (this.watchers.has(projectId)) return;
        const p = this.ctx.store.project(projectId);
        if (!p || p.missing) return;
        try {
            const w = watch(p.path, { recursive: true }, (_ev, file) => {
                const f = String(file || '').replace(/\\/g, '/');
                if (/(^|\/)(\.git|\.forge|node_modules)(\/|$)/.test(f)) return;
                clearTimeout(this.timers.get(projectId));
                this.timers.set(
                    projectId,
                    setTimeout(() => this.ctx.bus.emit({ type: 'files', projectId }), 300)
                );
            });
            w.on('error', () => this.stop(projectId));
            this.watchers.set(projectId, w);
        } catch {
            // Recursive watching unsupported here: the UI refreshes on its own events instead.
        }
    }

    stop(projectId: string): void {
        this.watchers.get(projectId)?.close();
        this.watchers.delete(projectId);
        clearTimeout(this.timers.get(projectId));
    }

    closeAll(): void {
        for (const id of [...this.watchers.keys()]) this.stop(id);
    }
}
