import { generateText } from 'ai';
import type { ForgeContext } from './context.ts';
import { scrubSecrets, type ModelSelection } from './settings.ts';
import { costOf, priceFor, recordUsage } from './usage.ts';
import { helperModel } from './agent/compact.ts';
import { effectiveModel, languageModel, modelInfo, needsKey } from './agent/providers.ts';
import { imageMode } from './agent/context.ts';
import { updateRef, viewRef } from '../../../forge-core/src/refs/refs.ts';
import { modelImage } from '../../../forge-core/src/compare/model-image.ts';

/**
 * Vision captions for models without vision (.plans/forge-portal-builder.md §10): a reference image is described once
 * by a vision helper model and the text is cached in ref.json (`description` for the main image, `descriptions` by
 * file), so GLM 5.3 and other text-only models read the description where vision models get the image. The helper is
 * the project's helper model (Settings), else the user's default helper, else the chat's model, and must accept
 * images. Each caption is a `caption` usage row.
 */

/** What the helper is asked (fixed text, so the same image always gets the same request). */
export const DESCRIBE_PROMPT = `Describe this reference image for a developer who cannot see it and must rebuild its look in React with Tailwind. Cover, in this order and in plain sentences: the overall layout (regions, columns, widths in px where you can estimate them), the header and navigation, typography (sizes, weights, case), the color palette (approximate hex values for background, surfaces, text, accent, borders), spacing and radii, notable components (cards, buttons, inputs, tables, icons) with their states, and any text that matters. No preamble, no opinions, at most 350 words.`;

/**
 * The vision helper for a project, or why there is none.
 * @param ctx the server context
 * @param projectId the project
 * @param chatModel the chat's model (the last fallback)
 */
export function visionHelper(
    ctx: ForgeContext,
    projectId: string,
    chatModel?: ModelSelection
): { selection: ModelSelection } | { error: string } {
    const s = ctx.settings.read();
    const fallback = chatModel || ctx.settings.defaultChatModel(projectId);
    if (!fallback && !s.projects[projectId]?.helper && !s.defaults.helper)
        return { error: 'Set a helper model in Settings › Models to describe images.' };
    const sel = helperModel(ctx, projectId, fallback || (s.projects[projectId]?.helper || s.defaults.helper)!);
    const conn = s.connections.find((c) => c.id === sel.connectionId && c.enabled);
    if (!conn) return { error: 'The helper model’s connection is missing or turned off.' };
    if (conn.kind === 'claude-subscription')
        return {
            error: 'Pick an API model that accepts images as the helper model (Settings › Models) to describe images.',
        };
    const stored = conn.models.find((m) => m.id === sel.model);
    const info = stored ? effectiveModel(conn.kind, stored) : modelInfo(conn.kind, sel.model);
    if (imageMode(conn, info) === 'none')
        return { error: `The helper model (${sel.model}) can't see images: pick one that can in Settings › Models.` };
    return { selection: sel };
}

/**
 * Describes one reference image with the vision helper and caches the text (an existing description is returned
 * as it is, without a model call).
 * @param ctx the server context
 * @param project the project (id and folder)
 * @param refId the reference
 * @param file an image of it (default its main image)
 * @param chatModel the chat's model (helper fallback)
 * @param force describe again even when a description is cached
 * @returns the description
 * @throws with a readable message when no vision helper is set or the call fails
 */
export async function describeReferenceImage(
    ctx: ForgeContext,
    project: { id: string; path: string },
    refId: string,
    file?: string,
    chatModel?: ModelSelection,
    force = false
): Promise<string> {
    const v = viewRef(project.path, refId, file);
    if (v.description && !force) return v.description;
    const h = visionHelper(ctx, project.id, chatModel);
    if ('error' in h) throw new Error(h.error);
    const settings = ctx.settings.read();
    const conn = settings.connections.find((c) => c.id === h.selection.connectionId)!;
    const apiKey = ctx.settings.key(conn.id);
    if (needsKey(conn.kind) && !apiKey) throw new Error(`Add a key for ${conn.name} in Settings`);
    // The helper gets the same size cap as the agent's images (PNG shrunk in pure JS; no browser here).
    const img = await modelImage({ data: v.base64, mimeType: v.mimeType }, { format: 'png' });
    let res;
    try {
        res = await generateText({
            model: languageModel(conn, h.selection.model, apiKey),
            messages: [
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: DESCRIBE_PROMPT },
                        { type: 'file', data: img.data, mediaType: img.mimeType },
                    ],
                },
            ],
        });
    } catch (e) {
        throw new Error(scrubSecrets(String((e as Error)?.message || e), [apiKey]));
    }
    const text = res.text.trim();
    if (!text) throw new Error('The helper model returned no description');
    updateRef(project.path, refId, { describe: { file: v.file, text } });
    const u = res.totalUsage;
    const tokens = {
        input: u.inputTokens ?? 0,
        cachedInput: u.inputTokenDetails?.cacheReadTokens ?? 0,
        output: u.outputTokens ?? 0,
        reasoning: u.outputTokenDetails?.reasoningTokens ?? 0,
    };
    recordUsage(ctx.core.home, {
        at: new Date().toISOString(),
        projectId: project.id,
        chatId: '',
        messageId: '',
        kind: 'caption',
        connectionId: conn.id,
        connectionKind: conn.kind,
        model: h.selection.model,
        cost: costOf(tokens, priceFor(settings, conn.kind, h.selection.model)),
        ...tokens,
    });
    ctx.bus.emit({ type: 'refs', projectId: project.id });
    return text;
}
