import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { ForgeContext } from './context.ts';
import type { ChatRecord, PlanRecord, ProjectEntry } from './store.ts';
import { resolveInRoot } from './agent/sandbox.ts';
// Pure functions (no module state), so bundling this copy into the server is safe: see the module's header.
import {
    checkGate,
    checkPlan,
    allPhasesDone,
    implementPrompt,
    phaseSection,
    isPlanMarkdown,
    isPlanPath,
    parityGate,
    parityStatus,
    parseBuildMessage,
    parsePlan,
    phaseDone,
    planHash,
    planRevision,
    planSlug,
    planTitle,
    progressOnly,
    queryKey,
    revisionLabel,
    resumePhase,
    withPlanMarker,
    type ParityStatus,
    type PlanProblem,
    type QueryCheck,
} from '@quixomatic/rpf-core/plans.ts';
import { outOfPlanProblems } from '@quixomatic/rpf-core/plans-components.ts';

/**
 * Plans in Forge (.plans/forge-portal-builder.md §6): a `.plans/*.md` file carrying `<!-- forge-plan -->` is a plan.
 * The chat whose turn wrote it keeps one record per file (status, the turns that touched it, the approved hash and
 * text, the phase being built). Everything else is read from the file when asked (title, phases, checklist, the
 * checks), because the file is what the user reviews and edits.
 *
 * The flow follows the reference app's proposed plans (`orchestrationV2.ts` plan artifacts, `ProposedPlanCard`,
 * Implement) with Forge's deviations: the default is a plan file written in Build mode; Approve is explicit and runs
 * the checks; the build goes phase by phase and auto-continues; an edit after approval (other than ticking boxes and
 * `>` notes) stops it until the user approves again.
 */

/** The reference app's answer to a captured plan (ClaudeAdapterV2.ts ExitPlanMode), used for both connection kinds. */
export const PLAN_CAPTURED =
    "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.";

/**
 * The plan-mode instruction for connections without a native plan mode (the reference app's
 * T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS, orchestrationInstructions.ts, with Forge's capture tool named).
 */
export const PLAN_MODE_INSTRUCTIONS = `## Forge interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, call propose_plan with a concrete implementation plan (Markdown in the plan format above) and do not start implementing it. Treat this mode as active until Forge supplies a different interaction-mode instruction.`;

/** A plan record id: stable per chat and path. */
export function planId(chatId: string, path: string): string {
    return createHash('sha256').update(`${chatId}\n${path}`).digest('hex').slice(0, 16);
}

/** The last user message id of a chat ('' when there is none). */
export function lastTurnId(chat: ChatRecord): string {
    return [...chat.messages].reverse().find((m) => m.role === 'user')?.id || '';
}

/**
 * Notes a write to a project file: a plan file gets (or updates) its record on the chat that wrote it. A new plan
 * supersedes the chat's earlier drafts and approved plans (the reference app supersedes the previous proposed plan).
 * Saved at once, so the stream's own saves (which re-read the chat) keep it.
 * @param ctx the server context
 * @param projectId the project
 * @param chatId the chat whose turn wrote it
 * @param turnId the turn (its user message id)
 * @param rel the project-relative path
 * @param content the file after the write (null: deleted)
 * @param source 'plan-mode' for a plan captured from plan mode
 * @returns the record, or null when the file isn't a plan
 */
export function notePlanWrite(
    ctx: ForgeContext,
    projectId: string,
    chatId: string,
    turnId: string,
    rel: string,
    content: string | null,
    source: PlanRecord['source'] = 'file'
): PlanRecord | null {
    const path = rel.replace(/\\/g, '/');
    if (!isPlanPath(path) || content === null || !isPlanMarkdown(content)) return null;
    const chat = ctx.store.chat(projectId, chatId);
    if (!chat) return null;
    const now = new Date().toISOString();
    const plans = chat.plans || [];
    let rec = plans.find((p) => p.path === path);
    if (!rec) {
        rec = {
            id: planId(chatId, path),
            path,
            status: 'draft',
            source,
            createdAt: now,
            updatedAt: now,
            turns: turnId ? [turnId] : [],
            revisions: 0,
        };
        plans.push(rec);
    } else {
        rec.updatedAt = now;
        rec.revisions += 1;
        if (turnId && !rec.turns.includes(turnId)) rec.turns.push(turnId);
        // A superseded or finished plan written again is the chat's plan again.
        if (rec.status === 'superseded' || rec.status === 'completed') {
            rec.status = 'draft';
            delete rec.supersededBy;
        }
    }
    for (const p of plans)
        if (p !== rec && (p.status === 'draft' || p.status === 'approved') && !p.handedTo) {
            p.status = 'superseded';
            p.supersededBy = rec.id;
        }
    chat.plans = plans;
    ctx.store.saveChat(projectId, chat);
    ctx.bus.emit({ type: 'chats', projectId });
    return rec;
}

/**
 * Saves a plan captured in plan mode (Claude's ExitPlanMode, BYOK's propose_plan) to `.plans/<slug>.md` (the reference
 * app's "Save to workspace", done for the user) and records it. The chat's own plan with the same title is revised in
 * place; another file of that name gets a numbered name.
 * @param ctx the server context
 * @param project the project
 * @param chatId the chat
 * @param turnId the turn
 * @param markdown the captured plan
 * @returns the saved path and record
 */
export function saveCapturedPlan(
    ctx: ForgeContext,
    project: { id: string; path: string },
    chatId: string,
    turnId: string,
    markdown: string
): { path: string; record: PlanRecord | null } {
    const content = withPlanMarker(markdown);
    const slug = planSlug(planTitle(content) || 'plan');
    const mine = new Set((ctx.store.chat(project.id, chatId)?.plans || []).map((p) => p.path));
    let rel = `.plans/${slug}.md`;
    for (let n = 2; existsSync(join(project.path, rel)) && !mine.has(rel); n++) rel = `.plans/${slug}-${n}.md`;
    const { abs } = resolveInRoot(project.path, rel);
    const before = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    ctx.ledger.record(project.id, { chatId, turnId, path: rel, kind: 'agent' }, before, content);
    ctx.bus.emit({ type: 'files', projectId: project.id });
    return { path: rel, record: notePlanWrite(ctx, project.id, chatId, turnId, rel, content, 'plan-mode') };
}

/** Pattern and reference ids per project folder, reused for a minute (each check asks; they rarely change). */
const contexts = new WeakMap<object, Map<string, { at: number; facts: Promise<PlanFacts> }>>();
interface PlanFacts {
    patternIds: string[] | null;
    referenceIds: string[];
}

/**
 * The checks' outside knowledge for a project: rpf's planContext (the instance's pattern ids, the workspace's
 * references), or, without it, no pattern ids and the references index read here.
 * @param ctx the server context
 * @param dir the project folder
 */
function planFacts(ctx: ForgeContext, dir: string): Promise<PlanFacts> {
    let byDir = contexts.get(ctx.core);
    if (!byDir) contexts.set(ctx.core, (byDir = new Map()));
    const hit = byDir.get(dir);
    if (hit && Date.now() - hit.at < 60_000) return hit.facts;
    const facts = (async (): Promise<PlanFacts> => {
        if (ctx.core.planContext) {
            const f = await ctx.core.planContext(dir).catch(() => null);
            if (f) return { patternIds: f.patternIds, referenceIds: f.referenceIds };
        }
        return { patternIds: null, referenceIds: localReferenceIds(dir) };
    })();
    byDir.set(dir, { at: Date.now(), facts });
    return facts;
}

/** references/index.json's ids ([] without one), for builds of rpf that don't inject planContext. */
function localReferenceIds(dir: string): string[] {
    try {
        const j = JSON.parse(readFileSync(join(dir, 'references', 'index.json'), 'utf8'));
        return (Array.isArray(j?.refs) ? j.refs : []).map((r: any) => String(r?.id || '')).filter(Boolean);
    } catch {
        return [];
    }
}

/**
 * The data_query calls of a chat with their results, by queryKey: the evidence Forge's check accepts ("checked with
 * data_query in this chat"). Later calls of the same query win.
 * @param chat the chat
 */
export function chatQueries(chat: ChatRecord): Map<string, QueryCheck> {
    const out = new Map<string, QueryCheck>();
    for (const m of chat.messages) {
        if (m.role !== 'assistant') continue;
        for (const p of m.parts as any[]) {
            if (p.type !== 'tool-data_query' || !p.input?.table) continue;
            const key = queryKey(String(p.input.table), String(p.input.query || ''));
            if (p.state === 'output-error') {
                out.set(key, { invalidTerms: [], error: String(p.errorText || 'failed').slice(0, 200) });
                continue;
            }
            if (p.state !== 'output-available') continue;
            const r = p.output?.result ?? p.output ?? {};
            if (p.output?.error || r?.error) {
                out.set(key, { invalidTerms: [], error: String(p.output?.error || r.error).slice(0, 200) });
                continue;
            }
            // data_query's invalidTerms are { term, field, reason } objects: the check names the terms.
            const invalidTerms = Array.isArray(r?.invalidTerms)
                ? r.invalidTerms.map((t: any) => String(t && typeof t === 'object' ? t.term : t))
                : [];
            out.set(key, { invalidTerms });
        }
    }
    return out;
}

/**
 * Runs the plan checks for a plan file as Forge does: pattern and reference ids from rpf, queries from the chat.
 * @param ctx the server context
 * @param project the project
 * @param chatId the chat whose data_query calls count (read fresh from disk, so this turn's earlier steps count)
 * @param content the plan file
 * @param path the plan's project-relative path: with it, components built outside a started plan are warned about
 */
export async function checkPlanText(
    ctx: ForgeContext,
    project: { id: string; path: string },
    chatId: string,
    content: string,
    path?: string
): Promise<PlanProblem[]> {
    const facts = await planFacts(ctx, project.path);
    const chat = ctx.store.chat(project.id, chatId);
    const plan = parsePlan(content);
    const problems = checkPlan(plan, {
        patternIds: facts.patternIds,
        referenceIds: facts.referenceIds,
        queries: chat ? chatQueries(chat) : new Map(),
        querySource: 'chat',
    });
    if (path) problems.push(...outOfPlanProblems(project.path, path, plan));
    return problems;
}

/** A plan as the card and the Build plan tab show it. */
export interface PlanView extends Omit<PlanRecord, 'approvedContent'> {
    chatId: string;
    title: string;
    /** The file's current content ('' when it is gone). */
    content: string;
    exists: boolean;
    problems: PlanProblem[];
    errors: number;
    /** Approved, and the file changed since in more than checkboxes and notes. */
    changedSinceApproval: boolean;
    /**
     * What that change is against the approved copy, for the card's "Revised, waiting for approval": the phases in one
     * line ("new phase 3; changed phase 1") and the added and removed lines. Null when nothing changed since approval.
     */
    revision: { label: string; lines: { kind: '+' | '-'; text: string }[] } | null;
    /**
     * The phase "Build phase N" sends: the record's phase while it has open items, else the next unfinished one
     * (null when every phase is done).
     */
    nextPhase: string | null;
    phases: {
        id: string;
        title: string;
        items: { id: string; text: string; done: boolean; owner?: string }[];
        done: boolean;
    }[];
    /**
     * The parity checklist (§9.4) with each item's kind, what it is compared at, the phase it gates, its status and
     * the latest recorded result (plan_check's `> check:` line: status, evidence id, note).
     */
    parity: {
        id: string;
        text: string;
        ref: string;
        width: number | null;
        done: boolean;
        kind: 'look' | 'behavior' | 'content';
        mode: 'light' | 'dark';
        route: string;
        phase: string;
        status: ParityStatus;
        check?: { status: 'pass' | 'fail' | 'n/a'; evidence: string; note: string; at: string };
    }[];
}

/**
 * A plan record with what its file says now (title, content, phases, checks, changed since approval).
 * @param ctx the server context
 * @param project the project
 * @param chatId the chat the record is on
 * @param rec the record
 */
export async function viewPlan(
    ctx: ForgeContext,
    project: { id: string; path: string },
    chatId: string,
    rec: PlanRecord
): Promise<PlanView> {
    let content = '';
    let exists = false;
    try {
        const { abs } = resolveInRoot(project.path, rec.path);
        if (existsSync(abs)) {
            content = readFileSync(abs, 'utf8');
            exists = true;
        }
    } catch {
        // A path that no longer resolves inside the project: shown as gone.
    }
    const plan = parsePlan(content);
    const problems = exists ? await checkPlanText(ctx, project, chatId, content, rec.path) : [];
    const { approvedContent, ...rest } = rec;
    const changed = changedSinceApproval(rec, content);
    const r = changed && exists && approvedContent !== undefined ? planRevision(approvedContent, content) : null;
    const revision = r ? { label: revisionLabel(r), lines: r.lines } : null;
    return {
        ...rest,
        chatId,
        title: plan.title || rec.path.split('/').pop()!.replace(/\.md$/i, ''),
        content,
        exists,
        problems,
        errors: problems.filter((p) => p.severity === 'error').length,
        changedSinceApproval: changed,
        revision,
        nextPhase: resumePhase(plan, rec.phase)?.id ?? null,
        phases: plan.phases.map((p) => ({
            id: p.id,
            title: p.title,
            items: p.items.map((i) => ({
                id: i.id,
                text: i.text,
                done: i.done,
                ...(i.owner ? { owner: i.owner } : {}),
            })),
            done: phaseDone(p),
        })),
        parity: plan.parity.map((p) => ({
            id: p.id,
            text: p.text,
            ref: p.ref,
            width: p.width,
            done: p.done,
            kind: p.kind,
            mode: p.mode,
            route: p.route,
            phase: p.phase,
            status: parityStatus(p),
            ...(p.check
                ? { check: { status: p.check.status, evidence: p.check.evidence, note: p.check.note, at: p.check.at } }
                : {}),
        })),
    };
}

/**
 * Whether an approved plan's file changed since approval in more than checkboxes and `>` notes (§6.6).
 * @param rec the record
 * @param content the file now
 */
export function changedSinceApproval(rec: PlanRecord, content: string): boolean {
    if (!rec.approvedHash || rec.approvedContent === undefined) return false;
    if (planHash(content) === rec.approvedHash) return false;
    return !progressOnly(rec.approvedContent, content);
}

/** What Approve and Build answer for a plan whose phases are all ticked (no message is sent). */
export const EVERY_PHASE_DONE = 'Every phase is done';

/** Thrown for a refused plan action (the API turns it into a readable error). */
export class PlanError extends Error {
    constructor(
        readonly code: 'not_found' | 'problems' | 'running' | 'changed' | 'gone',
        message: string,
        readonly problems?: PlanProblem[]
    ) {
        super(message);
    }
}

/**
 * Approve (and build): checks the plan, stores its hash and text, and returns the first build message (the
 * reference app's Implement with the path and the phase). With errors only "Approve anyway" goes through, and the
 * problems are kept on the plan. `newChat` builds in a new chat (the reference app's "implement in a new thread"):
 * the record moves there and the old one says where it went. The target chat switches to Build mode.
 * @param ctx the server context
 * @param project the project
 * @param chatId the chat the plan is on
 * @param id the plan record id
 * @param o anyway: approve despite errors; newChat: build in a new chat
 * @returns the chat to send in and the message to send; for a plan whose phases are all ticked, `done` and no
 *   message (the plan is marked completed)
 */
export async function approvePlan(
    ctx: ForgeContext,
    project: ProjectEntry,
    chatId: string,
    id: string,
    o: { anyway?: boolean; newChat?: boolean } = {}
): Promise<{ chatId: string; text: string; planId: string; phase: string | null; done?: string }> {
    if (ctx.runs.has(chatId)) throw new PlanError('running', 'Wait for the run to finish, then approve');
    const chat = ctx.store.chat(project.id, chatId);
    const rec = chat?.plans?.find((p) => p.id === id);
    if (!chat || !rec) throw new PlanError('not_found', 'Unknown plan');
    const { abs } = resolveInRoot(project.path, rec.path);
    if (!existsSync(abs)) throw new PlanError('gone', `${rec.path} no longer exists`);
    const content = readFileSync(abs, 'utf8');
    const problems = await checkPlanText(ctx, project, chatId, content, rec.path);
    const errors = problems.filter((p) => p.severity === 'error');
    if (errors.length && !o.anyway)
        throw new PlanError(
            'problems',
            `${errors.length} problem${errors.length === 1 ? '' : 's'} block Approve: fix them, or use Approve anyway`,
            errors
        );
    const plan = parsePlan(content);
    const now = new Date().toISOString();
    // A plan whose phases are all ticked has nothing to build: Approve records the approval and the card shows it
    // completed, with no message (a build message here would send "phase 1" of a finished plan).
    if (allPhasesDone(plan)) {
        Object.assign(rec, {
            status: 'completed',
            approvedHash: planHash(content),
            approvedContent: content,
            approvedAt: now,
            updatedAt: now,
        });
        delete rec.stopped;
        delete rec.handedTo;
        if (o.anyway && errors.length) rec.approvedAnyway = errors;
        else delete rec.approvedAnyway;
        ctx.store.saveChat(project.id, chat);
        ctx.bus.emit({ type: 'chats', projectId: project.id });
        return { chatId, planId: rec.id, phase: null, text: '', done: EVERY_PHASE_DONE };
    }
    const phase = plan.phases.find((p) => !phaseDone(p)) || plan.phases[0];
    const approved: Partial<PlanRecord> = {
        status: 'implementing',
        approvedHash: planHash(content),
        approvedContent: content,
        approvedAt: now,
        updatedAt: now,
        ...(phase ? { phase: phase.id } : {}),
    };
    let target = chat;
    if (o.newChat) {
        target = ctx.store.createChat(project.id, chat.model);
        target.title = plan.title ? `Build: ${plan.title}`.slice(0, 60) : chat.title;
        if (chat.safety) target.safety = chat.safety;
        // The build chat keeps the planning chat's approval mode and its "Allow for this chat" grants.
        if (chat.approvalMode) target.approvalMode = chat.approvalMode;
        if (chat.grants?.length) target.grants = [...chat.grants];
        target.plans = [
            {
                ...rec,
                ...approved,
                id: planId(target.id, rec.path),
                turns: [],
                stopped: undefined,
                handedTo: undefined,
                approvedAnyway: o.anyway && errors.length ? errors : undefined,
            } as PlanRecord,
        ];
        rec.handedTo = target.id;
        rec.status = 'approved';
        rec.approvedHash = approved.approvedHash;
        rec.approvedAt = now;
        ctx.store.saveChat(project.id, chat);
    } else {
        Object.assign(rec, approved);
        delete rec.stopped;
        delete rec.handedTo;
        if (o.anyway && errors.length) rec.approvedAnyway = errors;
        else delete rec.approvedAnyway;
        // One plan is built per chat: approving this one supersedes the chat's other open plans (a build in progress
        // included), as the reference app's new active plan supersedes the previous one.
        for (const other of chat.plans || [])
            if (other !== rec && !other.handedTo && ['draft', 'approved', 'implementing'].includes(other.status)) {
                other.status = 'superseded';
                other.supersededBy = rec.id;
            }
    }
    // Implementing in plan mode can't work (it is read-only): the build turn runs in Build mode.
    target.interactionMode = 'build';
    ctx.store.saveChat(project.id, target);
    ctx.bus.emit({ type: 'chats', projectId: project.id });
    const targetRec = target.plans!.find((p) => p.path === rec.path)!;
    return {
        chatId: target.id,
        planId: targetRec.id,
        phase: phase?.id ?? null,
        text: implementPrompt(rec.path, content, phase?.id, 'first'),
    };
}

/**
 * The text a turn ends with: everything after its last tool call.
 * @param parts the assistant message's parts
 */
function closingText(parts: any[]): string {
    const from = parts.findLastIndex((p) => typeof p.type === 'string' && /^(tool-|dynamic-tool)/.test(p.type));
    return parts
        .slice(from + 1)
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('\n\n');
}

/** Ways to hand the turn to the user without a question mark. Offers ("let me know if you want changes") aren't. */
const WAITS_FOR_USER = [
    /\bplease (?:confirm|choose|pick|decide|answer|reply|clarify|advise)\b/i,
    /\b(?:please )?(?:tell me|let me know) (?:which|whether|where|who|when|what (?!you think))/i,
    /\b(?:wait(?:ing)?|hold(?:ing)?|paus(?:e|ing)) (?:here )?(?:for|until) (?:you\b|your\b)/i,
    /\bI(?:'ll| will)? need (?:you to|your (?:answer|decision|input|choice|confirmation|go-ahead))\b/i,
    /\bonce you(?:'ve| have)? (?:confirm|answer|decide|repl(?:y|ie))(?:e?d)?\b/i,
];

/**
 * Whether a reply ends by asking the user something: a question, or words that wait for an answer, in its last two
 * paragraphs. Code, quotes, headings and tables don't count, and neither does a polite offer.
 * @param text the turn's closing text
 */
export function asksTheUser(text: string): boolean {
    const prose = String(text || '')
        .replace(/\r\n/g, '\n')
        .replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1[^\n]*$|$(?![\s\S]))/gm, '')
        .replace(/`[^`\n]*`/g, 'code')
        .replace(/\u2019/g, "'")
        .split('\n')
        .filter((l) => !/^\s*(?:>|#{1,6}\s|\|)/.test(l))
        .join('\n');
    const end = prose
        .split(/\n\s*\n/)
        .filter((p) => p.trim())
        .slice(-2)
        .join('\n');
    // A question mark that ends a sentence (URLs and `a ? b : c` don't), with markdown or a bracket after it at most.
    return /[^\s?]\?+[*_)\]]*(?=\s|$)/.test(end) || WAITS_FOR_USER.some((re) => re.test(end));
}

/** What happens after a build turn: carry on with the next phase, wait, or nothing to do. */
export type NextStep =
    | { action: 'none'; running?: boolean }
    | { action: 'continue'; planId: string; phase: string; text: string }
    | { action: 'done'; planId: string }
    | { action: 'stopped'; planId: string; reason: string };

/**
 * Auto-continue (§6.6), decided after a build turn ends: when the phase's items are all ticked and nothing else
 * stops it, the next phase's message; otherwise why it stops (a failed turn, a pending approval, a question on a card
 * or in the reply's text, Stop, a
 * plan changed since approval, open items, a workspace_check with problems other than records pointing at pages a later
 * phase creates, parity items of the phase not passed (§9.4), "Pause after each phase"). The reason is kept on the
 * plan for the card. Only a turn that was building this plan counts.
 * @param ctx the server context
 * @param project the project
 * @param chatId the chat
 */
export function nextPhase(ctx: ForgeContext, project: { id: string; path: string }, chatId: string): NextStep {
    const chat = ctx.store.chat(project.id, chatId);
    if (!chat) return { action: 'none' };
    // The turn's run may still be closing (its last save comes right after the stream ends): the caller asks again.
    if (ctx.runs.has(chatId)) return { action: 'none', running: true };
    const rec = [...(chat.plans || [])].reverse().find((p) => p.status === 'implementing');
    if (!rec) return { action: 'none' };
    const lastUser = [...chat.messages].reverse().find((m) => m.role === 'user');
    const lastText = (lastUser?.parts || []).map((p: any) => (p.type === 'text' ? p.text : '')).join('');
    if (parseBuildMessage(lastText)?.path !== rec.path) return { action: 'none' };
    const stop = (reason: string): NextStep => {
        rec.stopped = reason;
        ctx.store.saveChat(project.id, chat);
        ctx.bus.emit({ type: 'chats', projectId: project.id });
        return { action: 'stopped', planId: rec.id, reason };
    };
    const last = chat.messages.at(-1);
    const meta: any = last?.role === 'assistant' ? last.metadata || {} : {};
    const parts = (last?.role === 'assistant' ? last.parts : []) as any[];
    if (meta.error) return stop('The last turn failed.');
    if (parts.some((p) => p.state === 'approval-requested')) return stop('Waiting for an approval.');
    if (parts.some((p) => p.type === 'tool-ask' && p.state === 'input-available'))
        return stop('Waiting for your answer.');
    if (last?.role === 'assistant' && meta.createdAt && !meta.finishedAt) return stop('You stopped the build.');
    let content = '';
    try {
        content = readFileSync(resolveInRoot(project.path, rec.path).abs, 'utf8');
    } catch {
        return stop(`${rec.path} no longer exists.`);
    }
    if (changedSinceApproval(rec, content)) return stop('The plan changed since approval: approve it again to go on.');
    const plan = parsePlan(content);
    const at = plan.phases.findIndex((p) => p.id === rec.phase);
    const current = at >= 0 ? plan.phases[at]! : null;
    const next = plan.phases.slice(at + 1).find((p) => !phaseDone(p));
    const open = !!current && !phaseDone(current);
    // A question in plain text stops the build like an open question card: the next build message would otherwise be
    // the only thing the agent hears back. After the last phase there is nothing to hold.
    if ((open || next) && asksTheUser(closingText(parts)))
        return stop('The agent asked you something: answer it in the chat, then go on building.');
    if (current && open) {
        const left = current.items.filter((i) => !i.done).length;
        return stop(`Phase ${current.id} has ${left} open item${left === 1 ? '' : 's'}.`);
    }
    // The phase's last workspace_check (when it ran) must be clean, except for records that point at pages a later
    // phase creates (a menu item for a page phase 4 builds): those are expected mid-build.
    const checkPart = [...parts].reverse().find((p) => p.type === 'tool-workspace_check');
    if (checkPart?.state === 'output-error') return stop('workspace_check failed in this phase.');
    if (checkPart) {
        const { blocking } = checkGate(checkPart.output, plan, current?.id);
        if (blocking.length) {
            const shown = blocking.slice(0, 3).map((b) => (b.length > 160 ? `${b.slice(0, 157)}…` : b));
            const more = blocking.length > 3 ? ` (and ${blocking.length - 3} more)` : '';
            return stop(`workspace_check found problems in this phase: ${shown.join('; ')}${more}.`);
        }
    }
    // The phase's parity items must pass (or be n/a) before the build goes on (§9.4): items tagged with this phase,
    // and on the last phase the untagged ones. A look item counts only with evidence (plan_check enforces it).
    const gate = parityGate(plan, current?.id);
    if (gate.blocking.length) {
        const list = gate.blocking
            .slice(0, 6)
            .map((b) => `${b.id} (${b.status})`)
            .join(', ');
        return stop(
            `${current ? `Phase ${current.id}` : 'The plan'} waits on parity item${gate.blocking.length === 1 ? '' : 's'} ${list}${gate.blocking.length > 6 ? ', …' : ''}: compare with ref_compare and record each with plan_check.`
        );
    }
    if (!next) {
        rec.status = 'completed';
        delete rec.stopped;
        ctx.store.saveChat(project.id, chat);
        ctx.bus.emit({ type: 'chats', projectId: project.id });
        return { action: 'done', planId: rec.id };
    }
    if (rec.pauseAfterPhase) {
        rec.phase = next.id;
        return stop(`Paused${current ? ` after phase ${current.id}` : ''}: build phase ${next.id} when you're ready.`);
    }
    rec.phase = next.id;
    delete rec.stopped;
    ctx.store.saveChat(project.id, chat);
    ctx.bus.emit({ type: 'chats', projectId: project.id });
    return {
        action: 'continue',
        planId: rec.id,
        phase: next.id,
        text: implementPrompt(rec.path, content, next.id, 'continue', phaseSection(content, next.id)),
    };
}

/**
 * The message that builds a given phase (the card's "Build phase 3" after a pause or a stop): refused while the plan
 * changed since approval.
 * @param ctx the server context
 * @param project the project
 * @param chatId the chat
 * @param id the plan record
 * @param phase the phase id (default: the record's phase, or the next unfinished one when that phase is done)
 */
export function buildPhase(
    ctx: ForgeContext,
    project: { id: string; path: string },
    chatId: string,
    id: string,
    phase?: string
): { text: string; phase: string | null; done?: string } {
    if (ctx.runs.has(chatId)) throw new PlanError('running', 'Wait for the run to finish');
    const chat = ctx.store.chat(project.id, chatId);
    const rec = chat?.plans?.find((p) => p.id === id);
    if (!chat || !rec) throw new PlanError('not_found', 'Unknown plan');
    const { abs } = resolveInRoot(project.path, rec.path);
    if (!existsSync(abs)) throw new PlanError('gone', `${rec.path} no longer exists`);
    const content = readFileSync(abs, 'utf8');
    if (changedSinceApproval(rec, content))
        throw new PlanError('changed', 'The plan changed since approval: approve it again first');
    const plan = parsePlan(content);
    // Every phase ticked: nothing to build, so nothing is sent (the plan is marked completed).
    if (allPhasesDone(plan)) {
        rec.status = 'completed';
        delete rec.stopped;
        ctx.store.saveChat(project.id, chat);
        ctx.bus.emit({ type: 'chats', projectId: project.id });
        return { text: '', phase: null, done: EVERY_PHASE_DONE };
    }
    // An explicit phase is built as asked; otherwise the record's phase, or the next unfinished one when the record
    // still points at a phase that was finished before the build stopped.
    const ph = (phase && plan.phases.find((p) => p.id === phase)) || resumePhase(plan, rec.phase);
    rec.status = 'implementing';
    if (ph) rec.phase = ph.id;
    delete rec.stopped;
    chat.interactionMode = 'build';
    ctx.store.saveChat(project.id, chat);
    ctx.bus.emit({ type: 'chats', projectId: project.id });
    return {
        text: implementPrompt(rec.path, content, ph?.id, 'again', ph ? phaseSection(content, ph.id) : null),
        phase: ph?.id ?? null,
    };
}
