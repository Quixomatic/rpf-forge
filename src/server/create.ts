import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import type { ForgeContext } from './context.ts';
import type { CreateApi, CreateExtras } from './core.ts';
import { withStableShapes } from './create-shapes.ts';

/**
 * The new-project wizard's runs (design §3.2): a create (the approved plan, then the pull and extras) or a pull of an
 * existing portal, each a job with a progress log that reaches the dialog through `create` events. A finished job
 * registers the folder as a project; a create whose pull failed keeps its job for "Retry pull" (the draft exists).
 */

/** One wizard run. */
export interface CreateJob {
    id: string;
    kind: 'create' | 'pull' | 'component';
    state: 'running' | 'done' | 'failed' | 'pull_failed';
    log: string[];
    folder: string;
    profile: string;
    /** For Retry pull: what to pull and into which set. */
    portal?: string;
    updateSet?: string;
    extras: CreateExtras;
    result?: Record<string, any>;
    error?: string;
    /** The registered project once the folder is a workspace. */
    projectId?: string;
}

/**
 * Turns a refusal from the create API into "<code>: <message>", so the wizard can show the fix for the code.
 * @param e the thrown error
 */
export function codedMessage(e: any): string {
    const msg = String(e?.message || e);
    return e?.code && !msg.startsWith(`${e.code}:`) ? `${e.code}: ${msg}` : msg;
}

/** Expands `~` and resolves a folder the user typed (absolute only, so a relative path can't land beside rpf). */
export function userFolder(p: string): string {
    const v = p.trim().replace(/^~(?=$|[\\/])/, homedir());
    if (!isAbsolute(v)) throw Object.assign(new Error('Use an absolute folder path (or ~/…)'), { code: 'bad_answers' });
    return resolve(v);
}

export class CreateManager {
    readonly jobs = new Map<string, CreateJob>();

    constructor(private readonly ctx: ForgeContext) {}

    /**
     * The injected create API with its reads normalized (create-shapes.ts), or a readable error in builds without it.
     * Every wizard route goes through here, so both engines reach the client in one shape.
     */
    api(): CreateApi {
        if (!this.ctx.core.create)
            throw Object.assign(new Error('This rpf build creates projects with rpf init'), { code: 'unavailable' });
        return withStableShapes(this.ctx.core.create);
    }

    /** Appends a progress line and tells the dialog. */
    private log(job: CreateJob, line: string): void {
        job.log.push(line);
        this.ctx.bus.emit({ type: 'create', id: job.id, line, state: job.state });
    }

    /** Marks a job finished, registering its folder as a project when it holds a workspace. */
    private finish(job: CreateJob, state: CreateJob['state']): void {
        job.state = state;
        if (state === 'done') {
            try {
                job.projectId = this.ctx.store.openProject(job.folder).id;
                this.ctx.bus.emit({ type: 'projects' });
            } catch (e) {
                job.state = 'failed';
                job.error = (e as Error).message;
            }
        }
        this.ctx.bus.emit({ type: 'create', id: job.id, state: job.state });
    }

    /**
     * Runs an approved plan: create, then pull and extras (rpf init step 14).
     * @returns the job (it continues in the background)
     */
    startCreate(
        profile: string,
        answers: Record<string, any>,
        o: { folder: string; extras: CreateExtras; planHash: string; requestId?: string }
    ): CreateJob {
        const api = this.api();
        const job: CreateJob = {
            id: randomUUID(),
            kind: 'create',
            state: 'running',
            log: [],
            folder: o.folder,
            profile,
            extras: o.extras,
        };
        this.jobs.set(job.id, job);
        void (async () => {
            try {
                const r = await api.create(profile, answers, { ...o, requestId: o.requestId || job.id }, (l) =>
                    this.log(job, l)
                );
                job.result = r;
                job.portal = r.created?.id || r.slug;
                job.updateSet = r.updateSet?.id;
                if (r.pullError) {
                    job.error = r.pullError;
                    this.log(job, `The pull failed: ${r.pullError}. The draft portal exists; retry the pull.`);
                    this.finish(job, 'pull_failed');
                } else this.finish(job, 'done');
            } catch (e) {
                job.error = codedMessage(e);
                this.log(job, job.error);
                this.finish(job, 'failed');
            }
        })();
        return job;
    }

    /**
     * The Component start: a component workspace (app, update set or a new one, picked components, an optional new
     * one) in an empty folder, as a job like the others.
     * @returns the job (it continues in the background)
     */
    startComponents(profile: string, o: Parameters<CreateApi['componentWorkspace']>[1]): CreateJob {
        const api = this.api();
        const job: CreateJob = {
            id: randomUUID(),
            kind: 'component',
            state: 'running',
            log: [],
            folder: o.folder,
            profile,
            extras: o.extras,
        };
        this.jobs.set(job.id, job);
        void (async () => {
            try {
                job.result = await api.componentWorkspace(profile, o, (l) => this.log(job, l));
                this.finish(job, 'done');
            } catch (e) {
                job.error = codedMessage(e);
                this.log(job, job.error);
                this.finish(job, 'failed');
            }
        })();
        return job;
    }

    /** Pulls an existing portal (the Pull start), or retries the pull of a create job. */
    startPull(
        profile: string,
        o: { portal: string; folder: string; updateSet: string; extras: CreateExtras },
        retryOf?: CreateJob
    ): CreateJob {
        const api = this.api();
        const job: CreateJob = retryOf || {
            id: randomUUID(),
            kind: 'pull',
            state: 'running',
            log: [],
            folder: o.folder,
            profile,
            portal: o.portal,
            updateSet: o.updateSet,
            extras: o.extras,
        };
        job.state = 'running';
        job.error = undefined;
        this.jobs.set(job.id, job);
        void (async () => {
            try {
                const r = await api.pull(profile, { ...o, retry: !!retryOf }, (l) => this.log(job, l));
                job.result = { ...(job.result || {}), ...r, pullError: undefined };
                this.finish(job, 'done');
            } catch (e) {
                job.error = codedMessage(e);
                this.log(job, job.error);
                this.finish(job, retryOf ? 'pull_failed' : 'failed');
            }
        })();
        return job;
    }
}
