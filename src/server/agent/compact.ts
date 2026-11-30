import { generateText } from 'ai';
import type { ForgeContext } from '#src/server/context.ts';
import { scrubSecrets, type Connection, type ModelSelection } from '#src/server/settings.ts';
import type { ChatRecord, Compaction } from '#src/server/store.ts';
import { costOf, priceFor, recordUsage } from '#src/server/usage.ts';
import { COMPACT_AT, COMPACTION_PROMPT, compactionCut, estimateTokens, transcript, visibleFrom } from './context.ts';
import { BUILTIN_MODELS, effectiveModel, languageModel, needsKey } from './providers.ts';

/**
 * Compaction with the helper model (design §4.1): the turns before the newest four are summarized into a structured
 * summary that replaces them in the model's context. Triggered at 70% of the chat model's window before a run, or by
 * the user's /compact. The full history stays in the chat and the UI shows a divider.
 */

/** The model's context window: the connection's model info, else the built-in list (0 when unknown). */
export function contextWindow(conn: Connection, model: string): number {
    const stored = conn.models.find((x) => x.id === model);
    const m = stored ? effectiveModel(conn.kind, stored) : BUILTIN_MODELS[conn.kind]?.find((x) => x.id === model);
    return m?.context || 0;
}

/** The helper model for a project: the project's override, the user's default, else the chat's own model. */
export function helperModel(ctx: ForgeContext, projectId: string, chatModel: ModelSelection): ModelSelection {
    const s = ctx.settings.read();
    const pick = s.projects[projectId]?.helper || s.defaults.helper;
    return pick && s.connections.some((c) => c.id === pick.connectionId && c.enabled) ? pick : chatModel;
}

/**
 * Whether the chat should compact before its next run: the last finished run's input reached 70% of the window.
 * @param chat the chat
 * @param window the chat model's context window (0 = unknown, never auto-compacts)
 */
export function needsCompaction(chat: ChatRecord, window: number): boolean {
    if (!window) return false;
    const start = visibleFrom(chat);
    const last = [...chat.messages.slice(start)].reverse().find((m) => m.role === 'assistant' && m.metadata?.usage);
    // The last model call's input + output (a run's input total sums every step and would trigger far too early).
    const used = last?.metadata?.usage?.context || 0;
    return used >= COMPACT_AT * window && compactionCut(chat) !== null;
}

/**
 * Compacts a chat now: summarizes up to the cut with the helper model, saves the compaction, records its usage.
 * @param chatModel the chat's model (the helper defaults to it)
 * @returns the compaction, or null when there's nothing old enough to compact
 * @throws with a readable message when the helper model can't run (no key, provider error, scrubbed)
 */
export async function compactChat(
    ctx: ForgeContext,
    projectId: string,
    chat: ChatRecord,
    chatModel: ModelSelection
): Promise<Compaction | null> {
    const upTo = compactionCut(chat);
    if (!upTo) return null;
    const sel = helperModel(ctx, projectId, chatModel);
    const conn = ctx.settings.read().connections.find((c) => c.id === sel.connectionId && c.enabled);
    if (!conn) throw new Error('The helper model’s connection is missing or turned off');
    if (conn.kind === 'claude-subscription') throw new Error('Pick an API connection as the helper model to compact');
    const apiKey = ctx.settings.key(conn.id);
    if (needsKey(conn.kind) && !apiKey) throw new Error(`Add a key for ${conn.name} in Settings`);
    const start = visibleFrom(chat);
    const end = chat.messages.findIndex((m) => m.id === upTo);
    const older = chat.messages.slice(start, end + 1);
    const previous = chat.compactions?.filter((x) => x.source !== 'claude').at(-1)?.summary;
    const text = transcript(older, previous);
    let res;
    try {
        res = await generateText({
            model: languageModel(conn, sel.model, apiKey),
            system: COMPACTION_PROMPT,
            prompt: text,
        });
    } catch (e) {
        throw new Error(scrubSecrets(String((e as Error)?.message || e), [apiKey]));
    }
    const u = res.totalUsage;
    const tokens = {
        input: u.inputTokens ?? 0,
        cachedInput: u.inputTokenDetails?.cacheReadTokens ?? 0,
        output: u.outputTokens ?? 0,
        reasoning: u.outputTokenDetails?.reasoningTokens ?? 0,
    };
    const cost = costOf(tokens, priceFor(ctx.settings.read(), conn.kind, sel.model));
    const c: Compaction = {
        upTo,
        summary: res.text.trim(),
        at: new Date().toISOString(),
        turns: older.filter((m) => m.role === 'user').length,
        before: estimateTokens(text),
        after: estimateTokens(res.text),
        model: sel,
        cost,
    };
    // Re-read before writing: a run may have saved the chat while the summary was being written.
    const fresh = ctx.store.chat(projectId, chat.id) || chat;
    fresh.compactions = [...(fresh.compactions || []), c];
    ctx.store.saveChat(projectId, fresh);
    chat.compactions = fresh.compactions;
    recordUsage(ctx.core.home, {
        at: c.at,
        projectId,
        chatId: chat.id,
        messageId: '',
        kind: 'compaction',
        connectionId: conn.id,
        connectionKind: conn.kind,
        model: sel.model,
        cost,
        ...tokens,
    });
    ctx.bus.emit({ type: 'chats', projectId });
    return c;
}
