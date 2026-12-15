import { runGit, type GitOptions } from '@quixomatic/rpf-core/git.ts';
import type { ForgeContext } from './context.ts';

/**
 * Pushes from Forge (design §3.6, §11): the workspace engine's status and check for the Push plan tab, and the push
 * dialog's two steps. The dialog always shows a dry run Forge itself just made (never the model's text); "Push" sends
 * exactly that plan's hash, so the instance refuses it (409) if the files or any planned record changed since. A force
 * push needs the portal's slug typed back. Pushes are serialized per project, and they're never undone by Forge.
 */

export interface PlanState {
    at: string;
    force: boolean;
    result: Record<string, any>;
    /** A project file changed since this dry run: its hash would be refused, so the dialog offers a new dry run. */
    stale?: boolean;
}

/** A real push in progress: the chunk being written (chunk progress in the dialog). */
export interface PushProgress {
    phase: 'chunk' | 'finishing';
    chunk: number;
    of: number;
}

export interface PushState {
    at: string;
    result: Record<string, any>;
    commit?: { ok: boolean; message: string };
}

export class PushManager {
    private plans = new Map<string, PlanState>();
    private last = new Map<string, PushState>();
    private running = new Map<string, PushProgress | null>();
    constructor(private readonly ctx: ForgeContext) {
        // Any change to a project's files (the agent's, the user's, an editor's) makes its plan stale. The watcher
        // ignores .forge/, so the dry run's own last-plan.json doesn't count.
        ctx.bus.on((e) => {
            if (e.type !== 'files') return;
            const plan = this.plans.get(e.projectId);
            if (!plan || plan.stale || this.running.has(e.projectId)) return;
            plan.stale = true;
            ctx.bus.emit({ type: 'push', projectId: e.projectId, state: 'planned' });
        });
    }

    private engine() {
        const w = this.ctx.core.workspace;
        if (!w)
            throw Object.assign(new Error('The workspace engine is not available in this run'), {
                code: 'unavailable',
            });
        return w;
    }

    private project(projectId: string) {
        const p = this.ctx.store.project(projectId);
        if (!p) throw new Error('Unknown project');
        return p;
    }

    /** The engine's status (local / instance / conflicts / converged). */
    status(projectId: string) {
        return this.engine().status(this.project(projectId).path);
    }

    /** The engine's check (Prettier, lint, compile, the dry run, the update set). */
    check(projectId: string) {
        return this.engine().check(this.project(projectId).path);
    }

    /** The latest plan and push of a project (for the dialog and the Push plan tab). */
    state(projectId: string): { plan?: PlanState; push?: PushState; running: boolean; progress: PushProgress | null } {
        return {
            plan: this.plans.get(projectId),
            push: this.last.get(projectId),
            running: this.running.has(projectId),
            progress: this.running.get(projectId) || null,
        };
    }

    /** Base / local / instance diffs of entries, for the conflicts view (read only). */
    diff(projectId: string, keys: string[]) {
        const w = this.engine();
        if (!w.diff) throw Object.assign(new Error('Diffs are not available in this run'), { code: 'unavailable' });
        return w.diff(this.project(projectId).path, keys);
    }

    /**
     * Step 1: a fresh dry run from the instance (its plan per chunk and its planHash).
     * @param force plan a force push (instance changes and conflicts overwritten; each one listed)
     */
    async plan(projectId: string, force: boolean): Promise<PlanState> {
        const p = this.project(projectId);
        const result = await this.engine().push(p.path, { dryRun: true, force });
        const st: PlanState = { at: new Date().toISOString(), force, result };
        this.plans.set(projectId, st);
        this.ctx.bus.emit({ type: 'push', projectId, state: 'planned' });
        return st;
    }

    /**
     * Step 2: writes the plan the user reviewed.
     * @param planHash the hash shown in the dialog (must be the latest plan's)
     * @param confirm the portal slug typed back (force pushes)
     * @param commit commit the project's files and manifest after a clean push (off by default)
     */
    async run(
        projectId: string,
        o: { planHash: string; force: boolean; confirm?: string; commit?: { message: string } }
    ): Promise<PushState> {
        const p = this.project(projectId);
        const plan = this.plans.get(projectId);
        if (!plan || plan.result.planHash !== o.planHash || plan.force !== o.force)
            throw Object.assign(new Error('That plan is not the latest dry run: run the dry run again'), {
                code: 'stale',
            });
        if (plan.stale)
            throw Object.assign(new Error('The workspace files changed since the dry run: run the dry run again'), {
                code: 'stale',
            });
        if (o.force) {
            const slug = this.ctx.core.workspaceFacts(p.path)?.portal || '';
            if (!slug || o.confirm !== slug)
                throw Object.assign(new Error(`A force push needs the portal slug typed back (${slug || 'unknown'})`), {
                    code: 'confirm',
                });
        }
        if (this.running.has(projectId))
            throw Object.assign(new Error('A push is already running for this project'), { code: 'running' });
        this.running.set(projectId, null);
        this.ctx.bus.emit({ type: 'push', projectId, state: 'pushing' });
        try {
            const result = await this.engine().push(p.path, {
                dryRun: false,
                planHash: o.planHash,
                force: o.force,
                onProgress: (pr) => {
                    this.running.set(projectId, pr);
                    this.ctx.bus.emit({ type: 'push', projectId, state: 'pushing' });
                },
            });
            const st: PushState = { at: new Date().toISOString(), result };
            const clean = result.dryRun === false && !result.failed && !result.refused;
            if (clean && o.commit?.message) st.commit = commitProject(p.path, o.commit.message);
            this.last.set(projectId, st);
            // A plan is spent once pushed (or refused as stale): the next push starts with a new dry run.
            this.plans.delete(projectId);
            return st;
        } finally {
            this.running.delete(projectId);
            this.ctx.bus.emit({ type: 'push', projectId, state: 'done' });
        }
    }

    /** Settles entries the engine reports (take the instance's side, keep the local side, or merge). */
    async resolve(projectId: string, keys: string[], action: 'take-instance' | 'take-local' | 'merge') {
        const p = this.project(projectId);
        const r = await this.engine().resolve(p.path, keys, action);
        this.ctx.bus.emit({ type: 'files', projectId });
        return r;
    }
}

/**
 * "Commit the files and forge.workspace.json after the push" (decision 11): stages the project folder only and commits
 * with the user's message. Never automatic; a folder that isn't in a git repository is reported, not initialized.
 */
export function commitProject(dir: string, message: string): { ok: boolean; message: string } {
    /** One git call in the folder; its message when it fails. */
    const git = (args: string[], o: Omit<GitOptions, 'cwd'> = {}): { out: string; failed?: string } => {
        const r = runGit(args, { cwd: dir, ...o });
        return {
            out: r.stdout.toString('utf8').trim(),
            ...(r.status === 0 ? {} : { failed: (r.stderr || 'git failed').slice(0, 300) }),
        };
    };
    if (git(['rev-parse', '--is-inside-work-tree']).failed)
        return { ok: false, message: 'Not a git repository: nothing committed' };
    const added = git(['add', '-A', '--', '.'], { writes: true, timeoutMs: 120_000 });
    if (added.failed) return { ok: false, message: added.failed };
    const staged = git(['diff', '--cached', '--name-only', '--', '.']);
    if (staged.failed) return { ok: false, message: staged.failed };
    if (!staged.out) return { ok: true, message: 'Nothing to commit' };
    // The person's own commit: its hooks run and it is signed, as in their terminal. Hooks can take a while.
    const done = git(['commit', '-m', message, '--', '.'], { writes: true, hooks: 'project', timeoutMs: 600_000 });
    if (done.failed) return { ok: false, message: done.failed };
    return { ok: true, message: `Committed ${staged.out.split('\n').length} file(s)` };
}
