import { initTRPC, TRPCError, tracked } from '@trpc/server';
import { z } from 'zod';
import type { ForgeContext } from './context.ts';
import { BUILTIN_MODELS, needsKey } from './agent/providers.ts';
import { Connection, ModelSelection } from './settings.ts';
import { gitInfo, listTree } from './project-info.ts';
import { resolveInRoot, writeRefusal } from './agent/sandbox.ts';
import { sha, undoEdit } from './ledger.ts';
import { changedFiles, fileDiff, overlaps } from './diffs.ts';
import { compactChat } from './agent/compact.ts';
import { chatUsage, readAllUsage, usageReport } from './usage.ts';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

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
    return { ...c, key: hint, needsKey: needsKey(c.kind) };
}

/** Throws NOT_FOUND for an unknown project id. */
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
    })),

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
        setModel: proc
            .input(z.object({ projectId: z.string(), chatId: z.string(), model: ModelSelection }))
            .mutation(({ ctx, input }) => {
                const c = ctx.store.chat(input.projectId, input.chatId);
                if (!c) throw new TRPCError({ code: 'NOT_FOUND' });
                c.model = input.model;
                ctx.store.saveChat(input.projectId, c);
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
                    .filter(
                        (r) => r.chatId === c.id && turns.has(r.turnId) && r.kind === 'agent' && !done.has(r.editId)
                    )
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
                fork.allowPrefixes = c.allowPrefixes;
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
            ctx.store.deleteChat(input.projectId, input.chatId);
            ctx.bus.emit({ type: 'chats', projectId: input.projectId });
        }),
        stop: proc.input(z.object({ chatId: z.string() })).mutation(({ ctx, input }) => {
            ctx.runs.get(input.chatId)?.abort();
            return { stopped: ctx.runs.has(input.chatId) };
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
                if (!c.models.length) c.models = BUILTIN_MODELS[c.kind] || [];
                if (input.apiKey !== undefined) ctx.settings.setKey(c.id, input.apiKey.trim());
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
            if (ctx.core.secrets) ctx.settings.setKey(input.id, '');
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
        setTheme: proc.input(z.object({ theme: z.enum(['system', 'light', 'dark']) })).mutation(({ ctx, input }) => {
            ctx.settings.update((s) => {
                s.appearance.theme = input.theme;
            });
            ctx.bus.emit({ type: 'settings' });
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
                            r.chatId === input.chatId &&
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
                ctx.ledger.record(p.id, { chatId: '', turnId: '', path: rel, kind: 'human' }, cur, input.content);
                ctx.bus.emit({ type: 'files', projectId: p.id });
                return { hash: sha(input.content) };
            }),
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

    /** Models the picker offers: every enabled connection's models, with whether it can run now. */
    models: proc.query(({ ctx }) =>
        ctx.settings
            .read()
            .connections.filter((c) => c.enabled && (c.kind !== 'mock' || ctx.devMock))
            .map((c) => ({
                connectionId: c.id,
                name: c.name,
                kind: c.kind,
                ready: !needsKey(c.kind) || ctx.settings.keyHint(c.id).set,
                defaultModel: c.defaultModel,
                models: c.models,
            }))
    ),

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
