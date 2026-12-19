import { initTRPC, TRPCError, tracked } from '@trpc/server';
import { z } from 'zod';
import type { ForgeContext } from './context.ts';
import { BUILTIN_MODELS, effectiveModel, needsKey } from './agent/providers.ts';
import { Connection, ModelSelection } from './settings.ts';
import { gitInfo, listTree, searchFiles } from './project-info.ts';
import { resolveInRoot, writeRefusal } from './agent/sandbox.ts';
import { ofChat, sha, undoEdit } from './ledger.ts';
import { SYNC_INTERVALS } from '#src/shared/sync-interval.ts';
import { changedFiles, fileDiff, headState, overlaps } from './diffs.ts';
import { compactChat } from './agent/compact.ts';
import { chatUsage, priceFor, rangeDays, readAllUsage, usageReport, usageSlices } from './usage.ts';
import { fetchModels, testConnection } from './connections.ts';
import type { ProfilesApi } from './core.ts';
import { CLAUDE_EFFORTS, CLAUDE_MODELS } from './claude/model-catalog.ts';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { readNotices } from './notices.ts';
import { codedMessage, userFolder } from './create.ts';
import { runRpfJson } from './rpf-cli.ts';
import { settleOpenToolCalls, userParts } from './agent/run.ts';
import { steerClaudeTurn } from './claude/turn.ts';
import { MAX_INPUT_CHARS } from '#src/shared/attachments.ts';
import { answerChildApproval, childApprovals, stopSubagent } from './subagents.ts';
import { listSkills } from './skills.ts';
import { PlanError, approvePlan, buildPhase, nextPhase, viewPlan } from './plans.ts';
import {
    RefError,
    addFiles,
    linkFolder,
    listRefs,
    mainImage,
    removeRef,
    updateRef,
} from '@quixomatic/rpf-core/refs/refs.ts';
// Stateless forge-core modules (file work only), so a second copy in the server bundle is harmless (see plans.ts).
import { listEvidence, readEvidence } from '@quixomatic/rpf-core/compare/evidence.ts';
import { checkPlanItem } from '@quixomatic/rpf-core/plans-parity.ts';
import { ParityError } from '@quixomatic/rpf-core/plans.ts';
import { importPortal } from '@quixomatic/rpf-core/workspace/layout.ts';
import { declareModuleLine, importTargets } from '@quixomatic/rpf-core/workspace/import-targets.ts';
import { readAttachment, saveAttachment } from './attachments.ts';
import { listAnnotations, saveAnnotation } from '@quixomatic/rpf-core/annotations/store.ts';
import { describeReferenceImage, visionHelper } from './describe.ts';
import {
    clientVoiceSettings,
    disableVoice,
    enableVoice,
    removeVoicePack,
    speechFor,
    updateVoiceSettings,
    voiceCall,
} from './speech/index.ts';
import { VoiceSettingsPatch } from './speech/settings.ts';
import { removeGrant } from '#src/server/agent/grants.ts';

/** A Claude turn's approval or question whose waiting turn is gone (it ended, or Forge restarted). */
export const SDK_ANSWER_EXPIRED =
    'This request expired: the turn that asked it is no longer running. Send a message to continue.';

/**
 * The app API (design §1b): tRPC v11 over fetch, served under /api/trpc, with one SSE subscription (`events`) for
 * live state. Runs themselves go through the AI SDK chat endpoint, not tRPC.
 */

const t = initTRPC.context<ForgeContext>().create();

/** Runs an engine call, turning its errors (no profile, stale plan, refusals) into readable tRPC errors. */
async function wrap<T>(fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (e: any) {
        const code =
            e?.code === 'stale' || e?.code === 'running'
                ? 'CONFLICT'
                : e?.code === 'confirm'
                  ? 'BAD_REQUEST'
                  : 'PRECONDITION_FAILED';
        throw new TRPCError({ code, message: String(e?.message || e) });
    }
}
const proc = t.procedure;

/** The connection as the browser may see it: no key, only whether one is set and its last four characters. */
function publicConnection(ctx: ForgeContext, c: Connection) {
    const hint = ctx.settings.keyHint(c.id);
    const stored = ctx.settings.environment(c);
    // Sensitive variables reach the browser as "set" or not, never their values.
    const environment = (c.environment || []).map((v) =>
        v.sensitive ? { name: v.name, sensitive: true, set: !!stored[v.name] } : { ...v, set: !!v.value }
    );
    // Models as Forge uses them (the provider-documented capabilities of built-in ids, see effectiveModel).
    const models = c.models.map((m) => effectiveModel(c.kind, m));
    return { ...c, models, environment, key: hint, needsKey: needsKey(c.kind) };
}

/** The injected profiles API, or PRECONDITION_FAILED when this rpf build has none. */
function profilesOr412(ctx: ForgeContext): ProfilesApi {
    if (!ctx.core.profiles)
        throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Profiles are managed with rpf auth in this build',
        });
    return ctx.core.profiles;
}

/** The Reasoning options a connection kind's models offer in the picker (none for most API connections yet). */
function efforts(kind: string) {
    return kind === 'claude-subscription' ? CLAUDE_EFFORTS : [];
}

/** A speech model by its catalog id. */
const VoiceModelId = z.object({ modelId: z.string().min(1).max(160) });

/** The wizard's extras (rpf init's "Also write"). */
const Extras = z.object({
    prettierrc: z.boolean(),
    gitignore: z.boolean(),
    readme: z.boolean(),
    skills: z.boolean(),
    git: z.boolean(),
});

/** Runs a create API call, turning its coded refusals into PRECONDITION_FAILED with "<code>: <message>". */
async function created<T>(fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (e) {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: codedMessage(e) });
    }
}

/** The folder new projects go in: the user's setting (`~` expanded), else `~/rpf-projects`. */
export function projectsHome(ctx: ForgeContext): string {
    const v = ctx.settings.read().projectsHome;
    return v ? resolve(v.replace(/^~(?=$|[\\/])/, homedir())) : join(homedir(), 'rpf-projects');
}

/** Runs a plan action, turning its refusals into readable tRPC errors (the problems ride along as JSON). */
async function planned<T>(fn: () => T | Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (e) {
        if (!(e instanceof PlanError)) throw e;
        const code = e.code === 'not_found' ? 'NOT_FOUND' : e.code === 'running' ? 'CONFLICT' : 'PRECONDITION_FAILED';
        throw new TRPCError({ code, message: e.message, cause: e });
    }
}

/** Throws NOT_FOUND for an unknown project id. */
/** The licenses as a zod enum tuple. */
const REF_LICENSE_VALUES = ['study-only', 'own', 'permissive'] as const;

/** Runs a reference operation, turning its errors (bad path, unknown id) into readable tRPC errors. */
function refCall<T>(fn: () => T): T {
    try {
        return fn();
    } catch (e: any) {
        if (e instanceof RefError)
            throw new TRPCError({ code: e.code === 'not_found' ? 'NOT_FOUND' : 'BAD_REQUEST', message: e.message });
        throw e;
    }
}

function projectOr404(ctx: ForgeContext, id: string) {
    const p = ctx.store.project(id);
    if (!p) throw new TRPCError({ code: 'NOT_FOUND', message: 'Unknown project' });
    return p;
}

export const router = t.router({
    meta: proc.query(({ ctx }) => ({
        version: ctx.core.version,
        home: ctx.core.home,
        devMock: ctx.devMock,
        keyStore: ctx.core.secrets ? ctx.core.secrets.describe() : null,
        projectsHome: projectsHome(ctx),
        /** Where this Forge runs (Settings › About): a browser tab, or the desktop app with its own version. */
        host: { kind: ctx.host.kind, appVersion: ctx.host.appVersion ?? null },
    })),

    /**
     * The new-project wizard (design §3.2) and first-run onboarding (§17): rpf init's and rpf pull's steps through
     * the injected core. Everything but `run` and `pull` only reads; `run` executes the plan the user reviewed.
     */
    wizard: t.router({
        /** What the wizard and the welcome page start from: whether creating works here, the projects folder. */
        context: proc.query(({ ctx }) => {
            const s = ctx.settings.read();
            return {
                available: !!ctx.core.create,
                projectsHome: projectsHome(ctx),
                onboarded: !!s.onboarding.completedAt,
                firstRun:
                    !s.onboarding.completedAt &&
                    !s.connections.some((c) => c.kind !== 'mock') &&
                    !ctx.store.projects().length,
            };
        }),
        preflight: proc
            .input(z.object({ profile: z.string() }))
            .query(({ ctx, input }) => created(() => ctx.create.api().preflight(input.profile))),
        updateSets: proc
            .input(z.object({ profile: z.string(), appId: z.string() }))
            .query(({ ctx, input }) => created(() => ctx.create.api().updateSets(input.profile, input.appId))),
        portals: proc
            .input(z.object({ profile: z.string() }))
            .query(({ ctx, input }) => created(() => ctx.create.api().portals(input.profile))),
        /** The Component start's picker: an application's components. */
        components: proc
            .input(z.object({ profile: z.string(), appId: z.string() }))
            .query(({ ctx, input }) => created(() => ctx.create.api().components(input.profile, input.appId))),
        portal: proc
            .input(z.object({ profile: z.string(), ref: z.string() }))
            .query(({ ctx, input }) => created(() => ctx.create.api().portal(input.profile, input.ref))),
        themes: proc
            .input(z.object({ profile: z.string() }))
            .query(({ ctx, input }) => created(() => ctx.create.api().themes(input.profile))),
        layouts: proc
            .input(z.object({ profile: z.string() }))
            .query(({ ctx, input }) => created(() => ctx.create.api().layouts(input.profile))),
        /** The live slug check (step 4). */
        slug: proc
            .input(z.object({ profile: z.string(), slug: z.string().max(60) }))
            .query(({ ctx, input }) => created(() => ctx.create.api().slugAvailable(input.profile, input.slug))),
        /** A brand color's tokens and contrast report (local; the theme preview). */
        brandTheme: proc
            .input(
                z.object({
                    color: z.string().max(60),
                    tint: z.enum(['neutral', 'tinted']).optional(),
                    contrast: z.enum(['AA', 'AAA']).optional(),
                })
            )
            .query(({ ctx, input }) => created(() => ctx.create.api().brandTheme(input))),
        /** The folder a slug would get (the projects folder) and whether a folder is free (step 6). */
        folder: proc
            .input(z.object({ path: z.string().max(1000).optional(), slug: z.string().max(60).optional() }))
            .query(({ ctx, input }) =>
                created(async () => {
                    const folder = input.path
                        ? userFolder(input.path)
                        : join(projectsHome(ctx), input.slug || 'portal');
                    return { folder, ...ctx.create.api().defaults(folder) };
                })
            ),
        /** Step 7: the instance's dry run and its hash (writes nothing). */
        plan: proc
            .input(
                z.object({
                    profile: z.string(),
                    answers: z.record(z.string(), z.any()),
                    folder: z.string(),
                    extras: Extras,
                })
            )
            .mutation(({ ctx, input }) =>
                created(() =>
                    ctx.create
                        .api()
                        .plan(input.profile, input.answers, { folder: userFolder(input.folder), extras: input.extras })
                )
            ),
        /** "Create and open": runs exactly the reviewed plan (its hash; the instance refuses a changed plan). */
        run: proc
            .input(
                z.object({
                    profile: z.string(),
                    answers: z.record(z.string(), z.any()),
                    folder: z.string(),
                    extras: Extras,
                    planHash: z.string().min(8),
                    requestId: z.string().max(80).optional(),
                })
            )
            .mutation(({ ctx, input }) =>
                created(async () => {
                    const job = ctx.create.startCreate(input.profile, input.answers, {
                        folder: userFolder(input.folder),
                        extras: input.extras,
                        planHash: input.planHash,
                        requestId: input.requestId,
                    });
                    return { jobId: job.id };
                })
            ),
        /** The Pull start: an existing portal into an empty folder (instance reads only). */
        pull: proc
            .input(
                z.object({
                    profile: z.string(),
                    portal: z.string(),
                    folder: z.string(),
                    updateSet: z.string(),
                    extras: Extras,
                })
            )
            .mutation(({ ctx, input }) =>
                created(async () => {
                    const job = ctx.create.startPull(input.profile, { ...input, folder: userFolder(input.folder) });
                    return { jobId: job.id };
                })
            ),
        /** The Component start: a component workspace into an empty folder (a new update set is the only write). */
        startComponents: proc
            .input(
                z.object({
                    profile: z.string(),
                    app: z.string(),
                    components: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,39}\/[a-z][a-z0-9-]{0,79}$/)).max(200),
                    newComponent: z
                        .object({
                            id: z.string().regex(/^[a-z][a-z0-9_-]{0,39}\/[a-z][a-z0-9-]{0,79}$/),
                            kind: z.enum(['widget', 'primitive', 'block', 'layout', 'utility']),
                        })
                        .nullable()
                        .optional(),
                    folder: z.string(),
                    updateSet: z.union([z.string(), z.object({ create: z.string().min(1).max(80) })]),
                    extras: Extras,
                    namespace: z
                        .string()
                        .regex(/^[a-z][a-z0-9_-]{0,39}$/)
                        .optional(),
                })
            )
            .mutation(({ ctx, input }) =>
                created(async () => {
                    const job = ctx.create.startComponents(input.profile, {
                        ...input,
                        newComponent: input.newComponent || null,
                        folder: userFolder(input.folder),
                    });
                    return { jobId: job.id };
                })
            ),
        /** "Retry pull" after a create whose pull failed. */
        retryPull: proc.input(z.object({ jobId: z.string() })).mutation(({ ctx, input }) =>
            created(async () => {
                const job = ctx.create.jobs.get(input.jobId);
                if (!job || job.state !== 'pull_failed' || !job.portal || !job.updateSet)
                    throw Object.assign(new Error('Nothing to retry for this run'), { code: 'bad_answers' });
                ctx.create.startPull(
                    job.profile,
                    { portal: job.portal, folder: job.folder, updateSet: job.updateSet, extras: job.extras },
                    job
                );
                return { jobId: job.id };
            })
        ),
        job: proc.input(z.object({ id: z.string() })).query(({ ctx, input }) => {
            const j = ctx.create.jobs.get(input.id);
            if (!j) throw new TRPCError({ code: 'NOT_FOUND', message: 'Unknown run' });
            return j;
        }),
    }),

    /** Settings › Doctor and Skills (design §3.8): the CLI's own commands, read as JSON. */
    tools: t.router({
        /** `rpf doctor --json` for a profile (or the project's), with the project folder for the workspace check. */
        doctor: proc
            .input(z.object({ profile: z.string().max(80).optional(), projectId: z.string().optional() }))
            .mutation(async ({ ctx, input }) => {
                const p = input.projectId ? ctx.store.project(input.projectId) : null;
                const args = ['doctor'];
                if (input.profile) args.push('--profile', input.profile);
                if (p && !p.missing) args.push('--dir', p.path);
                return wrap(() => runRpfJson(ctx, args));
            }),
        /** `rpf skills list --json` in a project (the project's state and the global one). */
        skills: proc.input(z.object({ projectId: z.string().optional() })).query(async ({ ctx, input }) => {
            const p = input.projectId ? ctx.store.project(input.projectId) : null;
            return wrap(() => runRpfJson(ctx, ['skills', 'list', ...(p && !p.missing ? ['--dir', p.path] : [])]));
        }),
        /** Install or update the skills in a project (or globally); edited files are kept unless `force`. */
        syncSkills: proc
            .input(
                z.object({
                    projectId: z.string().optional(),
                    mode: z.enum(['install', 'update']),
                    global: z.boolean().default(false),
                    force: z.boolean().default(false),
                })
            )
            .mutation(async ({ ctx, input }) => {
                const p = input.projectId ? ctx.store.project(input.projectId) : null;
                const args = ['skills', input.mode];
                if (input.global) args.push('--global');
                else if (p && !p.missing) args.push('--dir', p.path);
                if (input.force) args.push('--force');
                return wrap(() => runRpfJson(ctx, args));
            }),
    }),

    /** Settings › About and updates, and Open-source licenses. */
    about: t.router({
        /** The updater's state (no network); later changes arrive as `update` events. Null without rpf's update API. */
        update: proc.query(({ ctx }) => (ctx.core.update ? ctx.updater.state() : null)),
        /**
         * Check for updates (the user clicked): always asks the registry. `checked: false` when no check could run
         * (updates are off, or another update step is running); a failed check is the `error` state.
         */
        checkUpdate: proc.mutation(async ({ ctx }) => {
            if (!ctx.core.update)
                throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Updates are checked by rpf update here' });
            const r = await ctx.updater.check('manual');
            return { ...r.state, checked: r.checked };
        }),
        /**
         * Update (quit and install): Forge hands the install to rpf's detached helper and exits; the helper installs
         * and starts Forge again on the same port, and the relaunched Forge reports the outcome (`lastUpdate`). The
         * answer goes out before Forge exits. `rpf update` in a terminal calls this too when Forge is running.
         */
        runUpdate: proc.mutation(async ({ ctx }) => {
            if (!ctx.core.update)
                throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Update rpf with rpf update here' });
            return ctx.updater.install();
        }),
        /** The page showed the last update's outcome: forget it (every tab). */
        dismissUpdate: proc.mutation(({ ctx }) => {
            if (!ctx.core.update) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'No updater here' });
            return ctx.updater.dismissUpdate();
        }),
        /** The bundled packages' notices (THIRD_PARTY_NOTICES.txt next to the client). */
        notices: proc.query(({ ctx }) => {
            try {
                return readNotices(ctx.appDir);
            } catch (e) {
                throw new TRPCError({ code: 'NOT_FOUND', message: (e as Error).message });
            }
        }),
    }),

    projects: t.router({
        list: proc.query(({ ctx }) =>
            ctx.store.projects().map((p) => ({
                ...p,
                running: [...ctx.runs.keys()].filter((id) => ctx.store.chat(p.id, id)),
                workspace: !p.missing && !!ctx.core.workspaceFacts(p.path),
                dev: ctx.dev.status(p.id).state,
            }))
        ),
        get: proc.input(z.object({ id: z.string() })).query(({ ctx, input }) => {
            const p = projectOr404(ctx, input.id);
            return { ...p, facts: ctx.core.workspaceFacts(p.path) };
        }),
        /** Facts for the workspace bar and the projects table: manifest, profile, git (local reads only). */
        info: proc.input(z.object({ id: z.string() })).query(async ({ ctx, input }) => {
            const p = projectOr404(ctx, input.id);
            const facts = p.missing ? null : ctx.core.workspaceFacts(p.path);
            const host = facts?.instance ? new URL(facts.instance).hostname.split('.')[0] : undefined;
            return {
                id: p.id,
                facts: facts && { ...facts, host },
                profile: facts && ctx.core.profileFor ? ctx.core.profileFor(p.path) : '',
                git: p.missing ? null : await gitInfo(p.path),
                lastActivity: ctx.store.chats(p.id)[0]?.updatedAt || p.lastOpened,
                dev: ctx.dev.status(p.id).state,
            };
        }),
        open: proc.input(z.object({ path: z.string().min(1) })).mutation(({ ctx, input }) => {
            const p = ctx.store.openProject(input.path);
            ctx.bus.emit({ type: 'projects' });
            return p;
        }),
        remove: proc.input(z.object({ id: z.string() })).mutation(({ ctx, input }) => {
            ctx.store.removeProject(input.id);
            ctx.bus.emit({ type: 'projects' });
        }),
        /** Settings › Projects: the project's display name ('' = the folder name). The folder is never renamed. */
        rename: proc.input(z.object({ id: z.string(), name: z.string().max(80) })).mutation(({ ctx, input }) => {
            projectOr404(ctx, input.id);
            ctx.store.renameProject(input.id, input.name);
            ctx.bus.emit({ type: 'projects' });
        }),
    }),

    chats: t.router({
        list: proc.input(z.object({ projectId: z.string() })).query(({ ctx, input }) => {
            projectOr404(ctx, input.projectId);
            return ctx.store.chats(input.projectId).map((c) => ({ ...c, running: ctx.runs.has(c.id) }));
        }),
        /** Chats of every known project, newest first (the sidebar's Recent view). */
        recent: proc
            .input(z.object({ limit: z.number().int().min(1).max(200).default(60) }))
            .query(({ ctx, input }) => {
                const models = new Map<string, string>();
                for (const c of ctx.settings.read().connections)
                    for (const m of c.models) models.set(`${c.id}/${m.id}`, m.name || m.id);
                return ctx.store
                    .projects()
                    .filter((p) => !p.missing)
                    .flatMap((p) =>
                        ctx.store.chats(p.id).map((c) => ({
                            ...c,
                            projectId: p.id,
                            projectName: p.name,
                            running: ctx.runs.has(c.id),
                            modelName: c.model
                                ? models.get(`${c.model.connectionId}/${c.model.model}`) || c.model.model
                                : '',
                        }))
                    )
                    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
                    .slice(0, input.limit);
            }),
        get: proc.input(z.object({ projectId: z.string(), chatId: z.string() })).query(({ ctx, input }) => {
            const c = ctx.store.chat(input.projectId, input.chatId);
            if (!c) throw new TRPCError({ code: 'NOT_FOUND', message: 'Unknown chat' });
            return { ...c, running: ctx.runs.has(c.id) };
        }),
        create: proc.input(z.object({ projectId: z.string() })).mutation(({ ctx, input }) => {
            projectOr404(ctx, input.projectId);
            const c = ctx.store.createChat(input.projectId, ctx.settings.defaultChatModel(input.projectId));
            ctx.bus.emit({ type: 'chats', projectId: input.projectId });
            return c;
        }),
        rename: proc
            .input(z.object({ projectId: z.string(), chatId: z.string(), title: z.string().min(1).max(120) }))
            .mutation(({ ctx, input }) => {
                const c = ctx.store.chat(input.projectId, input.chatId);
                if (!c) throw new TRPCError({ code: 'NOT_FOUND' });
                c.title = input.title.trim();
                ctx.store.saveChat(input.projectId, c);
                ctx.bus.emit({ type: 'chats', projectId: input.projectId });
            }),
        /** The user opened the chat: its finished turn is seen (the sidebar's Done clears). */
        visit: proc.input(z.object({ projectId: z.string(), chatId: z.string() })).mutation(({ ctx, input }) => {
            ctx.store.patchChatView(input.projectId, input.chatId, { visitedAt: new Date().toISOString() });
        }),
        /** Pins or unpins a chat (pinned chats sort first in the sidebar). */
        setPinned: proc
            .input(z.object({ projectId: z.string(), chatId: z.string(), pinned: z.boolean() }))
            .mutation(({ ctx, input }) => {
                if (!ctx.store.patchChatView(input.projectId, input.chatId, { pinned: input.pinned }))
                    throw new TRPCError({ code: 'NOT_FOUND' });
                ctx.bus.emit({ type: 'chats', projectId: input.projectId });
            }),
        setModel: proc
            .input(z.object({ projectId: z.string(), chatId: z.string(), model: ModelSelection }))
            .mutation(({ ctx, input }) => {
                const c = ctx.store.chat(input.projectId, input.chatId);
                if (!c) throw new TRPCError({ code: 'NOT_FOUND' });
                c.model = input.model;
                ctx.store.saveChat(input.projectId, c);
            }),
        /**
         * The chat's interaction mode (the reference app's Build / Plan, the composer's chip and `/plan`), saved
         * before the next send and effective from the next turn.
         */
        setInteractionMode: proc
            .input(z.object({ projectId: z.string(), chatId: z.string(), mode: z.enum(['build', 'plan']) }))
            .mutation(({ ctx, input }) => {
                const c = ctx.store.chat(input.projectId, input.chatId);
                if (!c) throw new TRPCError({ code: 'NOT_FOUND' });
                c.interactionMode = input.mode;
                ctx.store.saveChat(input.projectId, c);
                ctx.bus.emit({ type: 'chats', projectId: input.projectId });
                return { mode: input.mode };
            }),
        /** The Safety chip's switches for one chat (remote write tools; browser writes, each approved). */
        setSafety: proc
            .input(
                z.object({
                    projectId: z.string(),
                    chatId: z.string(),
                    safety: z.object({ remoteWrites: z.boolean(), browserWrites: z.boolean() }),
                })
            )
            .mutation(({ ctx, input }) => {
                const c = ctx.store.chat(input.projectId, input.chatId);
                if (!c) throw new TRPCError({ code: 'NOT_FOUND' });
                c.safety = input.safety;
                ctx.store.saveChat(input.projectId, c);
                return c.safety;
            }),
        /**
         * The chat's approval mode (shared/approval-modes.ts): Ask, Workspace (the default) or Full access. The gates
         * read it on every call, so it applies to the next call, even mid-turn.
         */
        setApprovalMode: proc
            .input(z.object({ projectId: z.string(), chatId: z.string(), mode: z.enum(['ask', 'workspace', 'full']) }))
            .mutation(({ ctx, input }) => {
                const c = ctx.store.chat(input.projectId, input.chatId);
                if (!c) throw new TRPCError({ code: 'NOT_FOUND' });
                c.approvalMode = input.mode;
                ctx.store.saveChat(input.projectId, c);
                ctx.bus.emit({ type: 'chats', projectId: input.projectId });
                return { mode: c.approvalMode };
            }),
        /** Removes one "Allow for this chat" grant (`key`), or all of them (no key). */
        revokeGrant: proc
            .input(z.object({ projectId: z.string(), chatId: z.string(), key: z.string().max(400).optional() }))
            .mutation(({ ctx, input }) => {
                if (!ctx.store.chat(input.projectId, input.chatId)) throw new TRPCError({ code: 'NOT_FOUND' });
                return { grants: removeGrant(ctx, input.projectId, input.chatId, input.key) };
            }),
        /**
         * Rewind to before a user message: undo the edits of that turn and every later one (newest first), and fork the
         * chat there. The original keeps all its turns, marked as rewound; the fork continues from the earlier point.
         */
        rewind: proc
            .input(z.object({ projectId: z.string(), chatId: z.string(), messageId: z.string() }))
            .mutation(({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                const c = ctx.store.chat(p.id, input.chatId);
                if (!c) throw new TRPCError({ code: 'NOT_FOUND' });
                if (ctx.runs.has(c.id)) throw new TRPCError({ code: 'CONFLICT', message: 'Stop the run first' });
                const at = c.messages.findIndex((m) => m.id === input.messageId && m.role === 'user');
                if (at < 0) throw new TRPCError({ code: 'NOT_FOUND', message: 'Unknown message' });
                const turns = new Set(
                    c.messages
                        .slice(at)
                        .filter((m) => m.role === 'user')
                        .map((m) => m.id)
                );
                const done = ctx.ledger.undone(p.id);
                const recs = ctx.ledger
                    .all(p.id)
                    .filter((r) => ofChat(r, c.id) && turns.has(r.turnId) && r.kind === 'agent' && !done.has(r.editId))
                    .reverse();
                for (const rec of recs) {
                    const r = undoEdit(ctx.ledger, p.id, p.path, rec, c.id);
                    if (!r.ok) throw new TRPCError({ code: 'CONFLICT', message: `${rec.path}: ${r.message}` });
                }
                const msg = c.messages[at]!;
                const text = msg.parts.map((x: any) => (x.type === 'text' ? x.text : '')).join('\n');
                const fork = ctx.store.createChat(p.id, c.model);
                fork.title = c.title;
                fork.messages = c.messages.slice(0, at);
                fork.safety = c.safety;
                // A fork keeps the chat's mode and grants (they are the user's choices for this conversation).
                fork.approvalMode = c.approvalMode;
                fork.grants = c.grants;
                ctx.store.saveChat(p.id, fork);
                (c as any).rewoundAt = input.messageId;
                (c as any).rewoundTo = fork.id;
                ctx.store.saveChat(p.id, c);
                ctx.bus.emit({ type: 'chats', projectId: p.id });
                ctx.bus.emit({ type: 'files', projectId: p.id });
                return { chatId: fork.id, text, undone: recs.length };
            }),
        delete: proc.input(z.object({ projectId: z.string(), chatId: z.string() })).mutation(({ ctx, input }) => {
            ctx.runs.get(input.chatId)?.abort();
            ctx.claude.closeSession(input.chatId);
            // Its sub-agents go with it (their chats are deleted by the store): stop their runs and parked calls.
            for (const id of ctx.store.childIds(input.projectId, input.chatId)) {
                ctx.runs.get(id)?.abort();
                ctx.claude.declineAll(id);
            }
            ctx.store.deleteChat(input.projectId, input.chatId);
            ctx.bus.emit({ type: 'chats', projectId: input.projectId });
        }),
        /**
         * Steers a running Claude subscription turn (the reference app's native steer): the message goes into the live
         * query and shows in the turn where it was sent. `steered: false` when no turn can take it (it ended or is
         * ending): the composer then sends it as the next turn.
         */
        steer: proc
            .input(
                z.object({
                    projectId: z.string(),
                    chatId: z.string(),
                    text: z.string().max(MAX_INPUT_CHARS),
                    files: z.array(z.any()).max(20).optional(),
                })
            )
            .mutation(({ ctx, input }) => {
                if (!input.text.trim() && !input.files?.length) return { steered: false };
                let parts;
                try {
                    parts = userParts([...(input.files || []), { type: 'text', text: input.text }], (id) =>
                        readAttachment(ctx.core.home, input.projectId, id)
                    ).parts;
                } catch (e) {
                    throw new TRPCError({ code: 'BAD_REQUEST', message: (e as Error).message });
                }
                return steerClaudeTurn(ctx, input.chatId, parts);
            }),
        /**
         * Answers a parked call of a running Claude subscription turn: an approval (`sdk:<id>`, with "always" for a
         * rule the card offered) or the agent's question (`toolCallId` + `answer`). The turn continues in its open stream.
         */
        answerSdk: proc
            .input(
                z.object({
                    chatId: z.string(),
                    projectId: z.string().optional(),
                    approvalId: z.string().optional(),
                    approved: z.boolean().optional(),
                    always: z.boolean().optional(),
                    toolCallId: z.string().optional(),
                    answer: z.string().max(2000).optional(),
                    /** A decline's redirect (the message the person sent while the approval waited). */
                    feedback: z.string().max(20_000).optional(),
                })
            )
            .mutation(({ ctx, input }) => {
                const ok = input.approvalId
                    ? ctx.claude.answer(input.chatId, input.approvalId, {
                          approved: !!input.approved,
                          always: !!input.always,
                          ...(!input.approved && input.feedback?.trim() ? { feedback: input.feedback.trim() } : {}),
                      })
                    : input.toolCallId && input.answer !== undefined
                      ? ctx.claude.answer(input.chatId, `ask:${input.toolCallId}`, {
                            approved: true,
                            answer: input.answer,
                        })
                      : false;
                if (ok) return { answered: true };
                // Nothing in this process is waiting: the turn ended, or Forge restarted while it waited (the gate
                // lives in memory). Settle the stored request so the chat stops offering an answer nobody hears.
                if (input.projectId && !ctx.runs.has(input.chatId)) {
                    const chat = ctx.store.chat(input.projectId, input.chatId);
                    if (chat && settleOpenToolCalls(chat, false)) {
                        ctx.store.saveChat(input.projectId, chat);
                        ctx.bus.emit({ type: 'chats', projectId: input.projectId });
                    }
                    throw new TRPCError({ code: 'CONFLICT', message: SDK_ANSWER_EXPIRED });
                }
                throw new TRPCError({ code: 'CONFLICT', message: 'Nothing is waiting for that answer' });
            }),
        stop: proc.input(z.object({ chatId: z.string() })).mutation(({ ctx, input }) => {
            const run = ctx.runs.get(input.chatId);
            run?.abort();
            // Stop always frees the chat: a run that hasn't reached its own abort handling (still setting up, or
            // stuck before its first event) lets go a moment later even if it never answers the abort.
            if (run)
                setTimeout(() => {
                    if (ctx.runs.get(input.chatId) !== run) return;
                    ctx.runs.delete(input.chatId);
                    ctx.claude.closeSession(input.chatId);
                    const projectId = ctx.store.projects().find((p) => ctx.store.chat(p.id, input.chatId))?.id;
                    if (projectId) ctx.bus.emit({ type: 'run', projectId, chatId: input.chatId, state: 'idle' });
                }, 3_000).unref?.();
            return { stopped: !!run };
        }),
        /** /compact: summarize the turns before the newest four with the helper model (design §4.1). */
        compact: proc
            .input(z.object({ projectId: z.string(), chatId: z.string() }))
            .mutation(async ({ ctx, input }) => {
                const chat = ctx.store.chat(input.projectId, input.chatId);
                if (!chat) throw new TRPCError({ code: 'NOT_FOUND', message: 'Unknown chat' });
                if (ctx.runs.has(chat.id))
                    throw new TRPCError({ code: 'CONFLICT', message: 'Wait for the run to finish, then compact' });
                const model = chat.model || ctx.settings.defaultChatModel(input.projectId);
                if (!model) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Connect a provider first' });
                let c;
                try {
                    c = await compactChat(ctx, input.projectId, chat, model);
                } catch (e) {
                    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: String((e as Error).message) });
                }
                if (!c)
                    throw new TRPCError({
                        code: 'BAD_REQUEST',
                        message: 'Nothing to compact yet: the newest four turns always stay as they are',
                    });
                return c;
            }),
        /** Same-file warnings: files this chat's latest turn shares with another running chat's (design §4.2). */
        overlaps: proc
            .input(z.object({ projectId: z.string(), chatId: z.string() }))
            .query(({ ctx, input }) => overlaps(ctx, input.projectId, input.chatId)),
        /** The chat's usage: totals and per-message cost (the composer and the turn footer). */
        usage: proc
            .input(z.object({ projectId: z.string(), chatId: z.string() }))
            .query(({ ctx, input }) => chatUsage(ctx.core.home, input.projectId, input.chatId)),
        /**
         * Stops one sub-agent (the reference app's subagent.stop): a BYOK child's run is aborted, a Claude child is
         * stopped through the SDK; its record settles as cancelled.
         */
        stopSubagent: proc
            .input(z.object({ projectId: z.string(), chatId: z.string(), subagentId: z.string() }))
            .mutation(async ({ ctx, input }) => {
                projectOr404(ctx, input.projectId);
                return { stopped: await stopSubagent(ctx, input.projectId, input.chatId, input.subagentId) };
            }),
        /** The approvals a chat's sub-agents wait on, shown above its composer (the reference app's child approvals). */
        childApprovals: proc
            .input(z.object({ projectId: z.string(), chatId: z.string() }))
            .query(({ ctx, input }) => childApprovals(ctx, input.projectId, input.chatId)),
        /** Answers a sub-agent's approval from the parent's view. */
        answerChild: proc
            .input(
                z.object({
                    projectId: z.string(),
                    chatId: z.string(),
                    childChatId: z.string(),
                    approvalId: z.string(),
                    approved: z.boolean(),
                })
            )
            .mutation(({ ctx, input }) => {
                const ok = answerChildApproval(ctx, input.projectId, input.chatId, input);
                if (!ok) throw new TRPCError({ code: 'CONFLICT', message: 'Nothing is waiting for that answer' });
                return { answered: true };
            }),
    }),

    /**
     * Preview annotations (.plans/forge-portal-builder.md §7.6, B8): the Preview tab hands over what the user pointed
     * at; it is saved to the workspace (`.forge/annotations/<id>/`, where `rpf annotations` and the MCP's
     * annotation_read read it), its spot is cropped in a page of Forge's agent browser, and the model's copy of the
     * crop becomes a chat attachment, so the composer's chip carries it like any image (vision rules included).
     */
    annotations: t.router({
        /** Saves one annotation and takes its screenshot (kept without one when the crop fails). */
        add: proc
            .input(z.object({ projectId: z.string(), annotation: z.record(z.string(), z.unknown()) }))
            .mutation(async ({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                let annotation: Record<string, any>;
                try {
                    annotation = saveAnnotation(p.path, input.annotation, 'forge') as unknown as Record<string, any>;
                } catch (e: any) {
                    throw new TRPCError({ code: 'BAD_REQUEST', message: String(e?.message || e) });
                }
                let attachment: ReturnType<typeof saveAttachment> | null = null;
                let shotPath: string | null = null;
                let shotError: string | null = null;
                if (!ctx.core.annotationShot) shotError = 'Screenshots need rpf forge';
                else
                    try {
                        const attach = await ctx.browsers.endpoint(p.id).catch(() => '');
                        const r = await ctx.core.annotationShot(p.path, annotation.id, { attach: attach || undefined });
                        if (!r) shotError = 'Nothing picked was on screen';
                        else {
                            annotation = r.annotation;
                            shotPath = r.path;
                            attachment = saveAttachment(ctx.core.home, p.id, {
                                name: `annotation-${annotation.id}.${r.image.mimeType === 'image/webp' ? 'webp' : 'png'}`,
                                mimeType: r.image.mimeType,
                                bytes: Buffer.from(r.image.data, 'base64'),
                            });
                        }
                    } catch (e: any) {
                        shotError = String(e?.message || e).slice(0, 300);
                    }
                return { annotation, attachment, shotPath, shotError };
            }),
        /** The workspace's saved annotations, newest first. */
        list: proc.input(z.object({ projectId: z.string() })).query(({ ctx, input }) => {
            const p = projectOr404(ctx, input.projectId);
            return listAnnotations(p.path, 50);
        }),
    }),

    /**
     * References (.plans/forge-portal-builder.md §7): the References tab's list, folder links, license and notes,
     * the user's own URL captures (no approval: the user started them), image descriptions with the vision helper,
     * "Save to references" from chat attachments, and Remove. The same forge-core functions as `rpf refs` and the MCP.
     */
    refs: t.router({
        /** The references with their main image (thumbnails) and whether capture and descriptions can run here. */
        list: proc.input(z.object({ projectId: z.string() })).query(({ ctx, input }) => {
            const p = projectOr404(ctx, input.projectId);
            const helper = visionHelper(ctx, p.id);
            return {
                refs: listRefs(p.path).map((r) => ({ ...r, mainImage: mainImage(r) })),
                canCapture: !!ctx.core.captureReference,
                describeHelper: 'error' in helper ? { error: helper.error } : { model: helper.selection.model },
            };
        }),
        link: proc
            .input(
                z.object({
                    projectId: z.string(),
                    path: z.string().min(1).max(1000),
                    title: z.string().max(120).optional(),
                    license: z.enum(REF_LICENSE_VALUES).optional(),
                })
            )
            .mutation(({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                const r = refCall(() =>
                    linkFolder(p.path, { path: input.path, title: input.title, license: input.license })
                );
                ctx.bus.emit({ type: 'refs', projectId: p.id });
                return r;
            }),
        update: proc
            .input(
                z.object({
                    projectId: z.string(),
                    id: z.string(),
                    title: z.string().max(120).optional(),
                    license: z.enum(REF_LICENSE_VALUES).optional(),
                    notes: z.string().max(8000).optional(),
                })
            )
            .mutation(({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                const r = refCall(() =>
                    updateRef(p.path, input.id, { title: input.title, license: input.license, notes: input.notes })
                );
                ctx.bus.emit({ type: 'refs', projectId: p.id });
                return r;
            }),
        /** Remove: the user's own click (the agent tools never delete); a linked folder itself is never touched. */
        remove: proc.input(z.object({ projectId: z.string(), id: z.string() })).mutation(({ ctx, input }) => {
            const p = projectOr404(ctx, input.projectId);
            refCall(() => removeRef(p.path, input.id));
            ctx.bus.emit({ type: 'refs', projectId: p.id });
            return { removed: input.id };
        }),
        capture: proc
            .input(
                z.object({
                    projectId: z.string(),
                    url: z.string().min(1).max(2000),
                    widths: z.array(z.number().int().min(320).max(2560)).min(1).max(4).optional(),
                    modes: z
                        .array(z.enum(['light', 'dark']))
                        .min(1)
                        .max(2)
                        .optional(),
                    instance: z.boolean().optional(),
                    title: z.string().max(120).optional(),
                    id: z.string().max(64).optional(),
                })
            )
            .mutation(async ({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                if (!ctx.core.captureReference)
                    throw new TRPCError({
                        code: 'PRECONDITION_FAILED',
                        message: 'Capture needs rpf forge (this build has no capture browser)',
                    });
                const { projectId: _p, ...rest } = input;
                try {
                    const r = await ctx.core.captureReference(p.path, rest);
                    ctx.bus.emit({ type: 'refs', projectId: p.id });
                    return r;
                } catch (e: any) {
                    throw new TRPCError({ code: 'BAD_REQUEST', message: String(e?.message || e) });
                }
            }),
        /** Describes an image with the vision helper and caches it (a described image is returned as it is). */
        describe: proc
            .input(
                z.object({
                    projectId: z.string(),
                    id: z.string(),
                    file: z.string().optional(),
                    force: z.boolean().optional(),
                })
            )
            .mutation(async ({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                try {
                    const description = await describeReferenceImage(
                        ctx,
                        p,
                        input.id,
                        input.file,
                        undefined,
                        !!input.force
                    );
                    return { description };
                } catch (e: any) {
                    throw new TRPCError({ code: 'BAD_REQUEST', message: String(e?.message || e) });
                }
            }),
        /** "Save to references": copies chat attachments into a new reference (or into an existing one). */
        fromAttachments: proc
            .input(
                z.object({
                    projectId: z.string(),
                    attachmentIds: z.array(z.string()).min(1).max(100),
                    title: z.string().max(120).optional(),
                    into: z.string().optional(),
                    license: z.enum(REF_LICENSE_VALUES).optional(),
                })
            )
            .mutation(({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                const files = input.attachmentIds.map((id) => {
                    const a = readAttachment(ctx.core.home, p.id, id);
                    if (!a) throw new TRPCError({ code: 'NOT_FOUND', message: 'That attachment is gone' });
                    return { name: a.name, path: a.path };
                });
                const r = refCall(() =>
                    addFiles(p.path, { files, title: input.title, into: input.into, license: input.license })
                );
                ctx.bus.emit({ type: 'refs', projectId: p.id });
                return r;
            }),
    }),

    /**
     * Visual comparison (.plans/forge-portal-builder.md §9): the Compare tab's saved results, a new comparison (the
     * same function as ref_compare and `rpf refs compare`, in a page of Forge's agent browser), the portal's routes for
     * its picker, and the reuse report (§3.7) for the Build plan tab.
     */
    compare: t.router({
        /** Saved comparisons and kept screenshots, newest first (summary fields). */
        list: proc
            .input(z.object({ projectId: z.string(), ref: z.string().max(64).optional() }))
            .query(({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                return listEvidence(p.path, { ref: input.ref, limit: 60 });
            }),
        /** One saved result (result.json): the source and style tables, the pixel boxes. */
        get: proc.input(z.object({ projectId: z.string(), id: z.string().max(40) })).query(({ ctx, input }) => {
            const p = projectOr404(ctx, input.projectId);
            const r = readEvidence(p.path, input.id);
            if (!r) throw new TRPCError({ code: 'NOT_FOUND', message: `No comparison ${input.id}` });
            return r as Record<string, any>;
        }),
        /** Runs a comparison against the project's dev page (the dev server must be running). */
        run: proc
            .input(
                z.object({
                    projectId: z.string(),
                    ref: z.string().min(1).max(64),
                    route: z.string().max(300).optional(),
                    width: z.number().int().min(320).max(2560).optional(),
                    mode: z.enum(['light', 'dark']).optional(),
                    kind: z.enum(['all', 'source', 'styles', 'pixels']).optional(),
                    region: z.string().max(500).optional(),
                })
            )
            .mutation(async ({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                if (!ctx.core.compareReference)
                    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Compare needs rpf forge' });
                const attach = await ctx.browsers.endpoint(p.id).catch(() => '');
                const { projectId: _p, ...rest } = input;
                try {
                    const r = await ctx.core.compareReference(p.path, rest, { attach: attach || undefined });
                    ctx.bus.emit({ type: 'refs', projectId: p.id });
                    return r;
                } catch (e: any) {
                    throw new TRPCError({ code: 'BAD_REQUEST', message: String(e?.message || e) });
                }
            }),
        /** The portal's page routes (portal.mjs) for the route picker. */
        routes: proc.input(z.object({ projectId: z.string() })).query(async ({ ctx, input }) => {
            const p = projectOr404(ctx, input.projectId);
            const f = join(p.path, 'portal.mjs');
            if (!existsSync(f)) return [] as string[];
            try {
                const def = await importPortal(f);
                return (Array.isArray(def?.pages) ? def.pages : [])
                    .map((x: any) => String(x?.route || ''))
                    .filter(Boolean) as string[];
            } catch {
                return [] as string[];
            }
        }),
        /** The reuse report (local: the workspace against its last pull). */
        reuse: proc.input(z.object({ projectId: z.string() })).query(async ({ ctx, input }) => {
            const p = projectOr404(ctx, input.projectId);
            if (!ctx.core.reuseReport) return null;
            return ctx.core.reuseReport(p.path);
        }),
    }),

    /**
     * Plans (.plans/forge-portal-builder.md §6): the plan files chats wrote, with what the file says now; Approve (and
     * build), the next phase after a build turn (auto-continue), a phase on demand, and "Pause after each phase".
     */
    plans: t.router({
        /** A chat's plans, or (without chatId) every chat's plans in the project, newest first. */
        list: proc
            .input(z.object({ projectId: z.string(), chatId: z.string().optional() }))
            .query(async ({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                const chats = input.chatId
                    ? [ctx.store.chat(p.id, input.chatId)].filter((c) => !!c)
                    : ctx.store
                          .chats(p.id)
                          .map((s) => ctx.store.chat(p.id, s.id))
                          .filter((c) => !!c);
                const views = [];
                for (const c of chats) for (const rec of c!.plans || []) views.push(await viewPlan(ctx, p, c!.id, rec));
                return views.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
            }),
        /** Approve (and build): checks, stores the approved hash, returns the chat and the first build message. */
        approve: proc
            .input(
                z.object({
                    projectId: z.string(),
                    chatId: z.string(),
                    planId: z.string(),
                    anyway: z.boolean().optional(),
                    newChat: z.boolean().optional(),
                })
            )
            .mutation(({ ctx, input }) =>
                planned(() =>
                    approvePlan(ctx, projectOr404(ctx, input.projectId), input.chatId, input.planId, {
                        anyway: input.anyway,
                        newChat: input.newChat,
                    })
                )
            ),
        /** After a build turn: the next phase's message, or why the build stops (auto-continue, §6.6). */
        next: proc
            .input(z.object({ projectId: z.string(), chatId: z.string() }))
            .mutation(({ ctx, input }) => nextPhase(ctx, projectOr404(ctx, input.projectId), input.chatId)),
        /** The message that builds a phase now (after a pause or a stop). */
        buildPhase: proc
            .input(
                z.object({
                    projectId: z.string(),
                    chatId: z.string(),
                    planId: z.string(),
                    phase: z.string().max(20).optional(),
                })
            )
            .mutation(({ ctx, input }) =>
                planned(() =>
                    buildPhase(ctx, projectOr404(ctx, input.projectId), input.chatId, input.planId, input.phase)
                )
            ),
        /** "Pause after each phase" (auto-continue off) for one plan. */
        setPause: proc
            .input(z.object({ projectId: z.string(), chatId: z.string(), planId: z.string(), pause: z.boolean() }))
            .mutation(({ ctx, input }) => {
                const c = ctx.store.chat(input.projectId, input.chatId);
                const rec = c?.plans?.find((x) => x.id === input.planId);
                if (!c || !rec) throw new TRPCError({ code: 'NOT_FOUND', message: 'Unknown plan' });
                rec.pauseAfterPhase = input.pause || undefined;
                ctx.store.saveChat(input.projectId, c);
                ctx.bus.emit({ type: 'chats', projectId: input.projectId });
                return { pause: input.pause };
            }),
        /**
         * Marks a parity item passed, failed or n/a from the Compare tab or the Build plan tab (plan_check's function:
         * the box and a `> check:` line in the plan file; a look item passes only with evidence, the compare id).
         */
        markItem: proc
            .input(
                z.object({
                    projectId: z.string(),
                    plan: z.string().min(1).max(300),
                    item: z.string().min(1).max(20),
                    status: z.enum(['pass', 'fail', 'n/a']),
                    evidence: z.string().max(300).optional(),
                    note: z.string().min(1).max(400),
                })
            )
            .mutation(({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                if (!/^\.plans\/[^/\\]+\.md$/i.test(input.plan))
                    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Plans live in .plans/' });
                try {
                    const r = checkPlanItem(p.path, {
                        plan: input.plan,
                        item: input.item,
                        status: input.status,
                        evidence: input.evidence,
                        note: input.note,
                    });
                    ctx.bus.emit({ type: 'files', projectId: p.id });
                    return r;
                } catch (e) {
                    if (e instanceof ParityError) throw new TRPCError({ code: 'BAD_REQUEST', message: e.message });
                    throw e;
                }
            }),
    }),

    /** The Usage view (design §3.7): tokens and cost per day, by project, model and connection. No budgets. */
    usage: t.router({
        report: proc
            .input(z.object({ days: z.number().int().min(0).max(3650).default(30) }))
            .query(({ ctx, input }) => {
                const since = input.days ? new Date(Date.now() - input.days * 86400_000).toISOString() : '';
                const names = Object.fromEntries(ctx.store.projects().map((p) => [p.id, p.name]));
                const s = ctx.settings.read();
                const conns = Object.fromEntries(s.connections.map((c) => [c.id, c.name]));
                return { ...usageReport(readAllUsage(ctx.core.home), since, names), connectionNames: conns };
            }),
        /**
         * The Usage chart's slices (ported cloud-spend chart): rows in range grouped by connection, model, project or
         * chat, each with its parts and day series.
         */
        slices: proc
            .input(
                z.object({
                    days: z.number().int().min(0).max(3650).default(30),
                    grouping: z.enum(['connection', 'model', 'project', 'chat']).default('connection'),
                })
            )
            .query(({ ctx, input }) => {
                const now = Date.now();
                const since = input.days ? new Date(now - input.days * 86400_000).toISOString() : '';
                // The previous period of equal length (the chart's dashed ring); none for all time.
                const prevSince = input.days ? new Date(now - 2 * input.days * 86400_000).toISOString() : '';
                const all = readAllUsage(ctx.core.home);
                const rows = since ? all.filter((r) => r.at >= since) : all;
                const prevRows = input.days ? all.filter((r) => r.at >= prevSince && r.at < since) : [];
                const names: Record<string, string> = {};
                for (const p of ctx.store.projects()) {
                    names[`project:${p.id}`] = p.name;
                    for (const c of ctx.store.chats(p.id)) names[`chat:${p.id}/${c.id}`] = c.title;
                }
                for (const c of ctx.settings.read().connections) names[`connection:${c.id}`] = c.name;
                return {
                    slices: usageSlices(rows, input.grouping, names, rangeDays(input.days, rows), 6, prevRows),
                    hasPrevious: input.days > 0,
                };
            }),
    }),

    settings: t.router({
        get: proc.query(({ ctx }) => {
            const s = ctx.settings.read();
            const connections = s.connections
                .filter((c) => c.kind !== 'mock' || ctx.devMock)
                .map((c) => publicConnection(ctx, c));
            return { ...s, connections };
        }),
        /** Adds or updates a connection; `apiKey` (write-only) replaces the stored key when given. */
        saveConnection: proc
            .input(z.object({ connection: Connection, apiKey: z.string().max(4096).optional() }))
            .mutation(({ ctx, input }) => {
                const c = input.connection;
                if (c.kind === 'mock' && !ctx.devMock)
                    throw new TRPCError({ code: 'BAD_REQUEST', message: 'development only' });
                if (!c.models.length)
                    c.models =
                        c.kind === 'claude-subscription'
                            ? CLAUDE_MODELS.map((m) => ({ ...m }))
                            : BUILTIN_MODELS[c.kind] || [];
                if (input.apiKey !== undefined) ctx.settings.setKey(c.id, input.apiKey.trim());
                if (c.environment) c.environment = ctx.settings.saveEnvironment(c.id, c.environment);
                ctx.settings.update((s) => {
                    const i = s.connections.findIndex((x) => x.id === c.id);
                    if (i >= 0) s.connections[i] = c;
                    else s.connections.push(c);
                    // The first connection's default model becomes the chat default when the user has none yet.
                    if (!s.defaults.chat && (c.defaultModel || c.models[0]))
                        s.defaults.chat = { connectionId: c.id, model: c.defaultModel || c.models[0]!.id };
                });
                ctx.bus.emit({ type: 'settings' });
                return publicConnection(ctx, c);
            }),
        removeConnection: proc.input(z.object({ id: z.string() })).mutation(({ ctx, input }) => {
            ctx.settings.forget(input.id);
            ctx.settings.update((s) => {
                s.connections = s.connections.filter((c) => c.id !== input.id);
                if (s.defaults.chat?.connectionId === input.id) delete s.defaults.chat;
                if (s.defaults.helper?.connectionId === input.id) delete s.defaults.helper;
            });
            ctx.bus.emit({ type: 'settings' });
        }),
        setDefault: proc
            .input(z.object({ which: z.enum(['chat', 'helper']), model: ModelSelection.nullable() }))
            .mutation(({ ctx, input }) => {
                ctx.settings.update((s) => {
                    if (input.model) s.defaults[input.which] = input.model;
                    else delete s.defaults[input.which];
                });
                ctx.bus.emit({ type: 'settings' });
            }),
        /**
         * Test (design §3.7): the provider's model list where it has one, then one tiny "Reply with OK." call. The
         * result is stamped on the connection ("Checked … ago"); errors arrive scrubbed of the key.
         */
        testConnection: proc.input(z.object({ id: z.string() })).mutation(async ({ ctx, input }) => {
            const c = ctx.settings.read().connections.find((x) => x.id === input.id);
            if (!c) throw new TRPCError({ code: 'NOT_FOUND', message: 'Unknown connection' });
            if (c.kind === 'claude-subscription') {
                const st = await ctx.claude.status(c.id, true);
                return {
                    ok: st.status === 'ready',
                    latencyMs: 0,
                    model: '',
                    replyChars: 0,
                    message: st.message,
                };
            }
            const r = await testConnection(c, ctx.settings.key(c.id));
            ctx.settings.update((s) => {
                const x = s.connections.find((y) => y.id === c.id);
                if (!x) return;
                x.checkedAt = new Date().toISOString();
                x.status = r.ok ? 'ready' : 'error';
                x.message = r.ok ? `Replied in ${r.latencyMs} ms` : r.message;
            });
            ctx.bus.emit({ type: 'settings' });
            return r;
        }),
        /** The models the connection's key can use (Refresh models); the caller saves the ones the user keeps. */
        fetchModels: proc.input(z.object({ id: z.string() })).mutation(async ({ ctx, input }) => {
            const c = ctx.settings.read().connections.find((x) => x.id === input.id);
            if (!c) throw new TRPCError({ code: 'NOT_FOUND', message: 'Unknown connection' });
            try {
                return await fetchModels(c, ctx.settings.key(c.id));
            } catch (e) {
                throw new TRPCError({ code: 'PRECONDITION_FAILED', message: (e as Error).message });
            }
        }),
        /** A user price per `<kind>:<model>` (USD per million tokens); null goes back to the bundled table. */
        setPrice: proc
            .input(
                z.object({
                    key: z.string().min(3).max(200),
                    price: z
                        .object({
                            input: z.number().min(0),
                            cached: z.number().min(0).optional(),
                            output: z.number().min(0),
                        })
                        .nullable(),
                })
            )
            .mutation(({ ctx, input }) => {
                ctx.settings.update((s) => {
                    if (input.price) s.prices[input.key] = input.price;
                    else delete s.prices[input.key];
                });
                ctx.bus.emit({ type: 'settings' });
            }),
        /** The prices Settings lists: every enabled model with its effective price and where it comes from. */
        prices: proc.query(({ ctx }) => {
            const s = ctx.settings.read();
            return s.connections
                .filter((c) => c.kind !== 'claude-subscription' && (c.kind !== 'mock' || ctx.devMock))
                .flatMap((c) =>
                    c.models.map((m) => {
                        const key = `${c.kind}:${m.id}`;
                        return {
                            key,
                            connection: c.name,
                            kind: c.kind,
                            model: m.id,
                            name: m.name || m.id,
                            price: priceFor(s, c.kind, m.id),
                        };
                    })
                )
                .filter((r, i, a) => a.findIndex((x) => x.key === r.key) === i);
        }),
        /** "Overridden for this project": a project's own chat / helper default (null = use the user default). */
        setProjectDefault: proc
            .input(
                z.object({
                    projectId: z.string(),
                    which: z.enum(['chat', 'helper']),
                    model: ModelSelection.nullable(),
                })
            )
            .mutation(({ ctx, input }) => {
                projectOr404(ctx, input.projectId);
                ctx.settings.update((s) => {
                    const o = { ...(s.projects[input.projectId] || {}) };
                    if (input.model) o[input.which] = input.model;
                    else delete o[input.which];
                    if (o.chat || o.helper) s.projects[input.projectId] = o;
                    else delete s.projects[input.projectId];
                });
                ctx.bus.emit({ type: 'settings' });
            }),
        /** Settings › General › "Check for upstream changes": the periodic check's interval (0 = off). */
        setSync: proc
            .input(
                z.object({
                    intervalMinutes: z
                        .number()
                        .int()
                        .refine((m) => (SYNC_INTERVALS as readonly number[]).includes(m), 'One of 0, 1, 5, 15, 30'),
                })
            )
            .mutation(({ ctx, input }) => {
                ctx.settings.update((s) => {
                    s.sync = { ...s.sync, intervalMinutes: input.intervalMinutes };
                });
                ctx.bus.emit({ type: 'settings' });
            }),
        /** Settings › Diffs: layout, whitespace and colors (the Diff tab and edit rows follow them). */
        setDiffs: proc
            .input(
                z.object({
                    layout: z.enum(['stacked', 'split']).optional(),
                    ignoreWhitespace: z.boolean().optional(),
                    colors: z.enum(['red-green', 'blue-orange']).optional(),
                })
            )
            .mutation(({ ctx, input }) => {
                ctx.settings.update((s) => {
                    s.diffs = { ...s.diffs, ...input };
                });
                ctx.bus.emit({ type: 'settings' });
            }),
        /**
         * Settings › Keybindings: one command's shortcut. `key` '' unassigns it; null resets it to the default (the
         * user's entry is removed).
         */
        setKeybinding: proc
            .input(z.object({ command: z.string().min(1).max(80), key: z.string().max(60).nullable() }))
            .mutation(({ ctx, input }) => {
                ctx.settings.update((s) => {
                    s.keybindings = s.keybindings.filter((k) => k.command !== input.command);
                    if (input.key !== null) s.keybindings.push({ command: input.command, key: input.key });
                });
                ctx.bus.emit({ type: 'settings' });
            }),
        /** Settings › Projects: the folder new projects go in ('' = the default, ~/rpf-projects). */
        setProjectsHome: proc.input(z.object({ path: z.string().max(1000) })).mutation(({ ctx, input }) => {
            const v = input.path.trim();
            if (v && !isAbsolute(v.replace(/^~(?=$|[\\/])/, homedir())))
                throw new TRPCError({ code: 'BAD_REQUEST', message: 'Use an absolute folder path (or ~/…)' });
            ctx.settings.update((s) => {
                if (v) s.projectsHome = v;
                else delete s.projectsHome;
            });
            ctx.bus.emit({ type: 'settings' });
            return { projectsHome: projectsHome(ctx) };
        }),
        /** Onboarding finished or skipped (true), or shown again from About (false). */
        setOnboarded: proc.input(z.object({ done: z.boolean() })).mutation(({ ctx, input }) => {
            ctx.settings.update((s) => {
                s.onboarding = input.done ? { completedAt: new Date().toISOString() } : {};
            });
            ctx.bus.emit({ type: 'settings' });
        }),
        setTheme: proc.input(z.object({ theme: z.enum(['system', 'light', 'dark']) })).mutation(({ ctx, input }) => {
            ctx.settings.update((s) => {
                s.appearance.theme = input.theme;
            });
            ctx.bus.emit({ type: 'settings' });
        }),
    }),

    /**
     * Settings › Instances (design §3.3): rpf's profiles through the injected core, the same store and sign-in code as
     * `rpf auth`. Secrets go in write-only and never come back; a sign-in reports through `profiles` events.
     */
    profiles: t.router({
        list: proc.query(({ ctx }) => {
            const api = profilesOr412(ctx);
            const projects = ctx.store.projects();
            const r = api.list();
            // Projects using each profile (design §3.3: "Projects using the profile are listed").
            const using: Record<string, string[]> = {};
            if (ctx.core.profileFor)
                for (const p of projects) {
                    if (p.missing || !ctx.core.workspaceFacts(p.path)) continue;
                    const n = ctx.core.profileFor(p.path);
                    if (n) (using[n] ||= []).push(p.name);
                }
            return {
                ...r,
                kinds: api.kinds,
                kindSecrets: api.kindSecrets,
                profiles: r.profiles.map((x) => ({ ...x, projects: using[x.name] || [] })),
                logins: [...ctx.logins.values()].map((l) => ({ id: l.id, profile: l.profile, url: l.url })),
            };
        }),
        save: proc
            .input(
                z.object({
                    name: z.string().min(1).max(64),
                    instance: z.string().min(1).max(300),
                    kind: z.string().min(1).max(40),
                    user: z.string().max(200).optional(),
                    clientId: z.string().max(200).optional(),
                    scope: z.string().max(500).optional(),
                    redirectUri: z.string().max(300).optional(),
                    apiKeyHeader: z.string().max(100).optional(),
                    cert: z.string().max(1000).optional(),
                    key: z.string().max(1000).optional(),
                    ca: z.string().max(1000).optional(),
                    secrets: z.record(z.string(), z.string().max(8192)).optional(),
                    makeDefault: z.boolean().optional(),
                    verify: z.boolean().optional(),
                    replaces: z.string().max(64).optional(),
                })
            )
            .mutation(async ({ ctx, input }) => {
                const api = profilesOr412(ctx);
                try {
                    const r = await api.save(input);
                    ctx.bus.emit({ type: 'profiles' });
                    return r;
                } catch (e) {
                    throw new TRPCError({ code: 'BAD_REQUEST', message: String((e as Error).message || e) });
                }
            }),
        /**
         * Asks the instance, before saving, whether it has the browser sign-in's client (React Portal sign-in checks
         * this and falls back to the custom client or a password when it doesn't). "unknown" when this rpf can't ask.
         */
        checkOAuthClient: proc
            .input(
                z.object({
                    instance: z.string().min(1).max(300),
                    clientId: z.string().max(200).optional(),
                    redirectUri: z.string().max(300).optional(),
                })
            )
            .mutation(async ({ ctx, input }) => {
                const api = profilesOr412(ctx);
                if (!api.checkOAuthClient) return { state: 'unknown' as const, builtIn: !input.clientId, message: '' };
                try {
                    return await api.checkOAuthClient(input);
                } catch (e) {
                    throw new TRPCError({ code: 'BAD_REQUEST', message: String((e as Error).message || e) });
                }
            }),
        setDefault: proc.input(z.object({ name: z.string() })).mutation(({ ctx, input }) => {
            profilesOr412(ctx).setDefault(input.name);
            ctx.bus.emit({ type: 'profiles' });
        }),
        remove: proc.input(z.object({ name: z.string() })).mutation(async ({ ctx, input }) => {
            const r = await profilesOr412(ctx).remove(input.name);
            ctx.bus.emit({ type: 'profiles' });
            return r;
        }),
        verify: proc.input(z.object({ name: z.string() })).mutation(async ({ ctx, input }) => {
            try {
                const s = await profilesOr412(ctx).verify(input.name);
                ctx.bus.emit({ type: 'profiles' });
                return s;
            } catch (e) {
                throw new TRPCError({ code: 'PRECONDITION_FAILED', message: String((e as Error).message || e) });
            }
        }),
        logout: proc.input(z.object({ name: z.string() })).mutation(async ({ ctx, input }) => {
            const r = await profilesOr412(ctx).logout(input.name);
            ctx.bus.emit({ type: 'profiles' });
            return r;
        }),
        /** Starts a sign-in (the browser opens for oauth-code); the outcome arrives as a `profiles` event. */
        login: proc
            .input(z.object({ name: z.string(), openBrowser: z.boolean().default(true) }))
            .mutation(async ({ ctx, input }) => {
                const api = profilesOr412(ctx);
                let started;
                try {
                    started = await api.loginStart(input.name, { openBrowser: input.openBrowser });
                } catch (e) {
                    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: String((e as Error).message || e) });
                }
                ctx.logins.set(started.id, { id: started.id, profile: input.name, url: started.url });
                ctx.bus.emit({ type: 'profiles' });
                api.loginWait(started.id).then(
                    (s) => {
                        ctx.logins.delete(started.id);
                        ctx.bus.emit({ type: 'profiles', login: { id: started.id, ok: true, user: s?.user } });
                    },
                    (e) => {
                        ctx.logins.delete(started.id);
                        ctx.bus.emit({
                            type: 'profiles',
                            login: { id: started.id, ok: false, error: String((e as Error)?.message || e) },
                        });
                    }
                );
                return started;
            }),
        /** The paste-back field: the address the browser ended on, or the code, when the loopback page didn't load. */
        loginPaste: proc
            .input(z.object({ id: z.string(), value: z.string().min(1).max(4000) }))
            .mutation(({ ctx, input }) => {
                try {
                    profilesOr412(ctx).loginPaste(input.id, input.value);
                } catch (e) {
                    throw new TRPCError({ code: 'BAD_REQUEST', message: String((e as Error).message || e) });
                }
            }),
        loginCancel: proc.input(z.object({ id: z.string() })).mutation(({ ctx, input }) => {
            profilesOr412(ctx).loginCancel(input.id);
            ctx.logins.delete(input.id);
            ctx.bus.emit({ type: 'profiles' });
        }),
    }),

    /** The projects' dev servers (design §8): status, start or attach, heartbeat, restart, stop. */
    dev: t.router({
        status: proc
            .input(z.object({ projectId: z.string() }))
            .query(({ ctx, input }) => ctx.dev.status(input.projectId)),
        ensure: proc.input(z.object({ projectId: z.string() })).mutation(({ ctx, input }) => {
            projectOr404(ctx, input.projectId);
            return ctx.dev.ensure(input.projectId);
        }),
        touch: proc.input(z.object({ projectId: z.string() })).mutation(({ ctx, input }) => {
            ctx.dev.touch(input.projectId);
        }),
        restart: proc
            .input(z.object({ projectId: z.string() }))
            .mutation(({ ctx, input }) => ctx.dev.restart(input.projectId)),
        stop: proc
            .input(z.object({ projectId: z.string() }))
            .mutation(({ ctx, input }) => ctx.dev.stop(input.projectId)),
    }),

    /** The agent's browser: state, live frames (SSE), and Open window (restart visible). */
    agent: t.router({
        info: proc
            .input(z.object({ projectId: z.string() }))
            .query(({ ctx, input }) => ctx.browsers.info(input.projectId)),
        frames: proc.input(z.object({ projectId: z.string() })).subscription(async function* ({ ctx, input, signal }) {
            for await (const f of ctx.browsers.frames(input.projectId, signal)) yield f;
        }),
        /** Parked writes from the agent's browser for a chat. */
        writes: proc.input(z.object({ chatId: z.string() })).query(({ ctx, input }) => ctx.writes.list(input.chatId)),
        answerWrite: proc
            .input(z.object({ id: z.string(), approved: z.boolean() }))
            .mutation(({ ctx, input }) => ({ answered: ctx.writes.answer(input.id, input.approved) })),
        openWindow: proc
            .input(z.object({ projectId: z.string(), headless: z.boolean().default(false) }))
            .mutation(async ({ ctx, input }) => {
                projectOr404(ctx, input.projectId);
                await ctx.browsers.reopen(input.projectId, input.headless);
                return ctx.browsers.info(input.projectId);
            }),
    }),

    /** Terminal sessions: the user's shells and read-only mirrors of the agent's commands. */
    terminals: t.router({
        list: proc.input(z.object({ projectId: z.string() })).query(({ ctx, input }) => ctx.ptys.list(input.projectId)),
        create: proc
            .input(
                z.object({
                    projectId: z.string(),
                    cols: z.number().int().optional(),
                    rows: z.number().int().optional(),
                })
            )
            .mutation(({ ctx, input }) => {
                projectOr404(ctx, input.projectId);
                return ctx.ptys.createShell(input.projectId, input.cols, input.rows);
            }),
        close: proc.input(z.object({ id: z.string() })).mutation(({ ctx, input }) => ctx.ptys.close(input.id)),
    }),

    /** The edit ledger: one edit's diff, undo of an edit or a whole turn. */
    edits: t.router({
        diff: proc.input(z.object({ projectId: z.string(), editId: z.string() })).query(({ ctx, input }) => {
            const rec = ctx.ledger.all(input.projectId).find((r) => r.editId === input.editId);
            if (!rec) throw new TRPCError({ code: 'NOT_FOUND', message: 'Unknown edit' });
            return {
                path: rec.path,
                old: ctx.ledger.getText(input.projectId, rec.before) ?? '',
                new: ctx.ledger.getText(input.projectId, rec.after) ?? '',
                undone: ctx.ledger.undone(input.projectId).has(rec.editId),
            };
        }),
        /** Which edits are undone (the rows show "Undone"). */
        undone: proc
            .input(z.object({ projectId: z.string() }))
            .query(({ ctx, input }) => [...ctx.ledger.undone(input.projectId)]),
        undo: proc
            .input(z.object({ projectId: z.string(), chatId: z.string(), editId: z.string() }))
            .mutation(({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                const rec = ctx.ledger.all(p.id).find((r) => r.editId === input.editId);
                if (!rec) throw new TRPCError({ code: 'NOT_FOUND', message: 'Unknown edit' });
                const r = undoEdit(ctx.ledger, p.id, p.path, rec, input.chatId);
                ctx.bus.emit({ type: 'files', projectId: p.id });
                return { ok: r.ok, conflict: !!r.conflict, message: r.message, merged: r.merged };
            }),
        /** Undo every edit of a turn, newest first; stops at the first conflict (nothing after it is touched). */
        undoTurn: proc
            .input(z.object({ projectId: z.string(), chatId: z.string(), turnId: z.string() }))
            .mutation(({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                const done = ctx.ledger.undone(p.id);
                const recs = ctx.ledger
                    .all(p.id)
                    .filter(
                        (r) =>
                            ofChat(r, input.chatId) &&
                            r.turnId === input.turnId &&
                            r.kind === 'agent' &&
                            !done.has(r.editId)
                    )
                    .reverse();
                let undone = 0;
                for (const rec of recs) {
                    const r = undoEdit(ctx.ledger, p.id, p.path, rec, input.chatId);
                    if (!r.ok) {
                        ctx.bus.emit({ type: 'files', projectId: p.id });
                        return { ok: false, undone, conflictPath: rec.path, message: r.message };
                    }
                    undone++;
                }
                ctx.bus.emit({ type: 'files', projectId: p.id });
                return { ok: true, undone };
            }),
    }),

    /** The Diff tab: changed files of a scope, one file's base and current text, accept and revert per file. */
    diffs: t.router({
        files: proc
            .input(
                z.object({
                    projectId: z.string(),
                    chatId: z.string().default(''),
                    scope: z.enum(['turn', 'session', 'head', 'instance']),
                    turnId: z.string().optional(),
                })
            )
            .query(({ ctx, input }) => changedFiles(ctx, input.projectId, input.chatId, input.scope, input.turnId)),
        /** What "vs git HEAD" compares with: a commit, or why there is none. */
        head: proc
            .input(z.object({ projectId: z.string() }))
            .query(({ ctx, input }) => headState(ctx, input.projectId)),
        file: proc
            .input(
                z.object({
                    projectId: z.string(),
                    chatId: z.string().default(''),
                    scope: z.enum(['turn', 'session', 'head', 'instance']),
                    path: z.string(),
                    turnId: z.string().optional(),
                })
            )
            .query(({ ctx, input }) =>
                fileDiff(ctx, input.projectId, input.chatId, input.scope, input.path, input.turnId)
            ),
        /** Accept: the file's session base moves to now (nothing on disk changes). */
        accept: proc
            .input(z.object({ projectId: z.string(), chatId: z.string(), path: z.string() }))
            .mutation(({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                const { abs, rel } = resolveInRoot(p.path, input.path);
                const cur = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
                ctx.ledger.record(p.id, { chatId: input.chatId, turnId: '', path: rel, kind: 'accept' }, cur, cur);
                ctx.bus.emit({ type: 'files', projectId: p.id });
            }),
        /** Revert: the file goes back to its session base (recorded, so it can be undone). */
        revert: proc
            .input(z.object({ projectId: z.string(), chatId: z.string(), path: z.string() }))
            .mutation(({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                const { abs, rel } = resolveInRoot(p.path, input.path);
                const why = writeRefusal(rel);
                if (why) throw new TRPCError({ code: 'BAD_REQUEST', message: why });
                const base = fileDiff(ctx, p.id, input.chatId, 'session', rel);
                const recs = ctx.ledger.all(p.id).filter((r) => r.chatId === input.chatId && r.path === rel);
                const existedBefore = recs.find((r) => r.kind !== 'accept')?.before !== null;
                const cur = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
                const next = existedBefore ? base.old : null;
                if (next === null) {
                    if (existsSync(abs)) unlinkSync(abs);
                } else {
                    mkdirSync(dirname(abs), { recursive: true });
                    writeFileSync(abs, next);
                }
                ctx.ledger.record(p.id, { chatId: input.chatId, turnId: '', path: rel, kind: 'undo' }, cur, next);
                ctx.bus.emit({ type: 'files', projectId: p.id });
            }),
    }),

    /**
     * Pushes (design §3.6): status and check for the Push plan tab; the dialog's dry run and the real push of exactly
     * the reviewed planHash; resolve. Errors carry the engine's message (no profile, refused, stale plan).
     */
    push: t.router({
        state: proc
            .input(z.object({ projectId: z.string() }))
            .query(({ ctx, input }) => ctx.push.state(input.projectId)),
        status: proc
            .input(z.object({ projectId: z.string() }))
            .mutation(({ ctx, input }) => wrap(() => ctx.push.status(input.projectId))),
        check: proc
            .input(z.object({ projectId: z.string() }))
            .mutation(({ ctx, input }) => wrap(() => ctx.push.check(input.projectId))),
        plan: proc
            .input(z.object({ projectId: z.string(), force: z.boolean().default(false) }))
            .mutation(({ ctx, input }) => wrap(() => ctx.push.plan(input.projectId, input.force))),
        run: proc
            .input(
                z.object({
                    projectId: z.string(),
                    planHash: z.string().min(8).max(64),
                    force: z.boolean().default(false),
                    confirm: z.string().optional(),
                    commit: z.object({ message: z.string().min(1).max(500) }).optional(),
                })
            )
            .mutation(({ ctx, input }) =>
                wrap(() =>
                    ctx.push.run(input.projectId, {
                        planHash: input.planHash,
                        force: input.force,
                        confirm: input.confirm,
                        commit: input.commit,
                    })
                )
            ),
        /** Base / local / instance diffs of entries (the conflicts view; read only). */
        diff: proc
            .input(z.object({ projectId: z.string(), keys: z.array(z.string()).min(1).max(50) }))
            .query(({ ctx, input }) => wrap(() => ctx.push.diff(input.projectId, input.keys))),
        resolve: proc
            .input(
                z.object({
                    projectId: z.string(),
                    keys: z.array(z.string()).min(1).max(200),
                    action: z.enum(['take-instance', 'take-local', 'merge']),
                })
            )
            .mutation(({ ctx, input }) => wrap(() => ctx.push.resolve(input.projectId, input.keys, input.action))),
    }),

    /**
     * Behind the instance (.plans/forge-repull.md): the last check (no instance call), a check (reused when fresh
     * unless forced), the pull's dry run, the pull, and the undo of the last pull's file changes.
     */
    sync: t.router({
        state: proc.input(z.object({ projectId: z.string() })).query(({ ctx, input }) => {
            projectOr404(ctx, input.projectId);
            return ctx.sync.state(input.projectId);
        }),
        check: proc
            .input(z.object({ projectId: z.string(), force: z.boolean().default(false) }))
            .mutation(({ ctx, input }) => wrap(() => ctx.sync.check(input.projectId, input.force))),
        plan: proc
            .input(z.object({ projectId: z.string() }))
            .mutation(({ ctx, input }) => wrap(() => ctx.sync.plan(input.projectId))),
        pull: proc
            .input(z.object({ projectId: z.string() }))
            .mutation(({ ctx, input }) => wrap(() => ctx.sync.pull(input.projectId))),
        gitPull: proc
            .input(z.object({ projectId: z.string() }))
            .mutation(({ ctx, input }) => wrap(() => ctx.sync.gitPull(input.projectId))),
        undoPull: proc
            .input(z.object({ projectId: z.string(), pullId: z.string() }))
            .mutation(({ ctx, input }) => wrap(async () => ctx.sync.undoPull(input.projectId, input.pullId))),
    }),

    /** The project tree, one folder level per call, with git badges. */
    files: t.router({
        /** A project file for a file tab (text, its hash for safe saves). */
        read: proc.input(z.object({ projectId: z.string(), path: z.string() })).query(({ ctx, input }) => {
            const p = projectOr404(ctx, input.projectId);
            let r: { abs: string; rel: string };
            try {
                r = resolveInRoot(p.path, input.path);
            } catch (e) {
                throw new TRPCError({ code: 'BAD_REQUEST', message: (e as Error).message });
            }
            if (!existsSync(r.abs) || !statSync(r.abs).isFile())
                throw new TRPCError({ code: 'NOT_FOUND', message: 'No such file' });
            const size = statSync(r.abs).size;
            if (size > 2 * 1024 * 1024)
                return { path: r.rel, content: '', hash: '', size, readOnly: true, binary: false, tooLarge: true };
            const buf = readFileSync(r.abs);
            if (buf.subarray(0, 8192).includes(0))
                return { path: r.rel, content: '', hash: '', size, readOnly: true, binary: true, tooLarge: false };
            const content = buf.toString('utf8');
            return {
                path: r.rel,
                content,
                hash: sha(content),
                size,
                readOnly: !!writeRefusal(r.rel),
                binary: false,
                tooLarge: false,
            };
        }),
        /**
         * Where an import in a project file points (Ctrl/Cmd+click in the file view): the first existing target of
         * rpf-core's import rules (a relative file, the workspace component, its .forge/deps copy, or the host's
         * `declare module` in .forge/types), with the line to reveal. null when the workspace has no file for it.
         */
        resolveImport: proc
            .input(z.object({ projectId: z.string(), from: z.string().max(500), specifier: z.string().max(300) }))
            .query(({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                const t = importTargets(input.from, input.specifier);
                for (const c of t.candidates) {
                    let r: { abs: string; rel: string };
                    try {
                        r = resolveInRoot(p.path, c);
                    } catch {
                        continue;
                    }
                    if (!existsSync(r.abs) || !statSync(r.abs).isFile()) continue;
                    const line = t.declares ? declareModuleLine(readFileSync(r.abs, 'utf8'), t.declares) || null : null;
                    return { path: r.rel, line };
                }
                return null;
            }),
        /** Saves a human edit from a file tab; refused if the file changed since it was opened (baseHash). */
        write: proc
            .input(
                z.object({
                    projectId: z.string(),
                    path: z.string(),
                    content: z.string().max(2 * 1024 * 1024),
                    baseHash: z.string(),
                })
            )
            .mutation(({ ctx, input }) => {
                const p = projectOr404(ctx, input.projectId);
                const { abs, rel } = resolveInRoot(p.path, input.path);
                const why = writeRefusal(rel);
                if (why) throw new TRPCError({ code: 'BAD_REQUEST', message: why });
                const cur = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
                if ((cur === null ? '' : sha(cur)) !== input.baseHash)
                    throw new TRPCError({
                        code: 'CONFLICT',
                        message: 'The file changed since you opened it; reload it first',
                    });
                writeFileSync(abs, input.content);
                // Autosaves arrive every half second while typing; recordHuman folds a burst into one edit.
                ctx.ledger.recordHuman(p.id, rel, cur, input.content);
                ctx.bus.emit({ type: 'files', projectId: p.id });
                return { hash: sha(input.content) };
            }),
        /** Paths matching the Files tree's search field (files and folders, best first, capped at 200). */
        search: proc
            .input(z.object({ projectId: z.string(), query: z.string().max(256) }))
            .query(({ ctx, input }) => searchFiles(projectOr404(ctx, input.projectId).path, input.query)),
        tree: proc.input(z.object({ projectId: z.string(), path: z.string() })).query(async ({ ctx, input }) => {
            const p = projectOr404(ctx, input.projectId);
            // The same boundary as the agent's file tools: realpath, no escape from the root.
            let rel = '';
            try {
                rel = input.path ? resolveInRoot(p.path, input.path).rel : '';
            } catch (e) {
                throw new TRPCError({ code: 'BAD_REQUEST', message: (e as Error).message });
            }
            const git = await gitInfo(p.path);
            return listTree(p.path, rel === '.' ? '' : rel, git);
        }),
    }),

    /**
     * The Claude provider (design §10a): status per Claude connection (each probed with its own binary, Variables and
     * config folder; cached five minutes per connection; refresh forces it).
     */
    claude: t.router({
        /** One connection's status without probing (absent = the default Claude connection). */
        status: proc
            .input(z.object({ connectionId: z.string().optional() }).optional())
            .query(({ ctx, input }) => ctx.claude.peek(input?.connectionId)),
        /** Every Claude connection's status without probing, by connection id. */
        statuses: proc.query(({ ctx }) => ctx.claude.peekAll()),
        /** Probes one connection (absent = the default one); `force: false` reuses a fresh cached probe. */
        refresh: proc
            .input(z.object({ connectionId: z.string().optional(), force: z.boolean().optional() }).optional())
            .mutation(({ ctx, input }) => ctx.claude.status(input?.connectionId, input?.force ?? true)),
        /** Probes every Claude connection side by side; `force: false` reuses fresh cached probes. */
        refreshAll: proc
            .input(z.object({ force: z.boolean().optional() }).optional())
            .mutation(({ ctx, input }) => ctx.claude.statusAll(input?.force ?? true)),
        /**
         * Clears a connection's plan-limit banner (absent = every connection's; Try again after the reset; a blocked
         * turn sets it again).
         */
        clearLimit: proc
            .input(z.object({ connectionId: z.string().optional() }).optional())
            .mutation(({ ctx, input }) => ctx.claude.setLimit(input?.connectionId, null)),
    }),

    /** The composer's trigger menus: `$` skills and Claude Code's own `/` commands (files come from files.search). */
    composer: t.router({
        /**
         * Skills for a project: its .claude/skills, the user's personal skills, then rpf's bundled ones. With a Claude
         * connection, personal skills come from that connection's config folder (its CLAUDE_CONFIG_DIR/skills).
         */
        skills: proc
            .input(z.object({ projectId: z.string().optional(), connectionId: z.string().optional() }))
            .query(({ ctx, input }) => {
                const p = input.projectId ? ctx.store.project(input.projectId) : undefined;
                const claudeConn = input.connectionId ? ctx.claude.connection(input.connectionId) : undefined;
                return listSkills(
                    p && !p.missing ? p.path : undefined,
                    ctx.core.skillsDir?.(),
                    claudeConn ? ctx.claude.configDir(claudeConn) : undefined
                ).map(({ name, description, source, installed }) => ({ name, description, source, installed }));
            }),
        /** Claude Code's slash commands as its last session listed them (empty until a Claude chat has run). */
        claudeCommands: proc.query(({ ctx }) => ctx.claude.slashCommands),
    }),

    /** Models the picker offers: every enabled connection's models, with whether it can run now. */
    models: proc.query(({ ctx }) => {
        const conns = ctx.settings.read().connections.filter((c) => c.enabled && (c.kind !== 'mock' || ctx.devMock));
        return conns.map((c) => ({
            connectionId: c.id,
            name: c.name,
            kind: c.kind,
            accentColor: c.accentColor,
            // The initials badge tells apart two connections of one kind, or shows a chosen accent (as the
            // reference app's instance badge does).
            badge: !!c.accentColor || conns.filter((x) => x.kind === c.kind).length > 1,
            ready:
                c.kind === 'claude-subscription'
                    ? ctx.claude.peek(c.id).status !== 'error'
                    : !needsKey(c.kind) || ctx.settings.keyHint(c.id).set,
            // Claude: which sessions this connection can resume (its config folder). A chat with a Claude session
            // only switches between connections with the same key (the reference app's continuation group).
            continuationKey: c.kind === 'claude-subscription' ? ctx.claude.continuationKey(c) : undefined,
            defaultModel: c.defaultModel,
            // Claude models carry their default Reasoning level from the catalog (the picker marks it).
            models: c.models
                .filter((m) => !m.hidden)
                .map((m) => ({
                    ...m,
                    defaultEffort:
                        c.kind === 'claude-subscription'
                            ? CLAUDE_MODELS.find((x) => x.id === m.id)?.defaultEffort || 'medium'
                            : undefined,
                })),
            efforts: efforts(c.kind),
        }));
    }),

    /**
     * Settings › Voice and voice setup (src/server/speech/). The model list, downloads and the switch work
     * while voice is off (setup downloads the pack first); recordings, model loads and GPU discovery start the engine.
     */
    voice: t.router({
        status: proc.query(({ ctx }) => voiceCall(() => speechFor(ctx).status())),
        settings: proc.query(({ ctx }) => clientVoiceSettings(ctx)),
        updateSettings: proc.input(VoiceSettingsPatch).mutation(({ ctx, input }) => updateVoiceSettings(ctx, input)),
        models: proc
            .input(z.object({ includeBenchmarks: z.boolean().optional() }).optional())
            .query(({ ctx, input }) => voiceCall(() => speechFor(ctx).models(!!input?.includeBenchmarks))),
        /** Downloads a model with the silence model; resolves when both are verified (or the download was cancelled). */
        download: proc
            .input(VoiceModelId)
            .mutation(({ ctx, input }) => voiceCall(() => speechFor(ctx).downloadModel(input.modelId))),
        cancelDownload: proc
            .input(VoiceModelId)
            .mutation(({ ctx, input }) => voiceCall(() => speechFor(ctx).cancelDownload(input.modelId))),
        select: proc
            .input(VoiceModelId)
            .mutation(({ ctx, input }) => voiceCall(() => speechFor(ctx).selectModel(input.modelId))),
        remove: proc
            .input(VoiceModelId)
            .mutation(({ ctx, input }) => voiceCall(() => speechFor(ctx).removeModel(input.modelId))),
        /** Uses a model file already on this computer (a file, or a folder searched for catalog files). */
        link: proc
            .input(z.object({ path: z.string().min(1).max(2000) }))
            .mutation(({ ctx, input }) => voiceCall(() => speechFor(ctx).linkModels(input.path))),
        /** Turns voice input on once the pack is verified (PRECONDITION_FAILED names what's missing). */
        enable: proc.mutation(({ ctx }) => voiceCall(() => enableVoice(ctx))),
        /** Turns voice input off: the model unloads, the files stay. */
        disable: proc.mutation(({ ctx }) => voiceCall(() => disableVoice(ctx))),
        /** Deletes every model file and the silence model; voice turns off. */
        removePack: proc.mutation(({ ctx }) => voiceCall(() => removeVoicePack(ctx))),
    }),

    /** The live event channel (SSE). Reconnects resume after the last event id. */
    events: proc.input(z.object({ lastEventId: z.string().nullish() }).optional()).subscription(async function* ({
        ctx,
        input,
        signal,
    }) {
        const from = Number(input?.lastEventId || 0) || 0;
        for await (const s of ctx.bus.stream(from, signal)) yield tracked(String(s.id), s);
    }),
});

export type ForgeRouter = typeof router;
