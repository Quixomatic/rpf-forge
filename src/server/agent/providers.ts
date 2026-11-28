import type { LanguageModel } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createZai } from '@ai-sdk/zai';
import { ZAI_BASE_URLS, type Connection, type ModelInfo } from '../settings.ts';
import { mockModel } from './mock.ts';

/**
 * Model connections through the AI SDK's own provider packages (James, 2026-11-27): Anthropic, OpenAI, Google, z.ai
 * (the first-party `@ai-sdk/zai`, which tracks the AI SDK's provider spec) and any OpenAI-compatible endpoint as
 * the fallback. Keys are passed in by the caller from the encrypted store; nothing reads them from the environment.
 */

/** Built-in model lists, used until a connection's /models fetch (F6) or the user's own edits replace them. */
export const BUILTIN_MODELS: Partial<Record<Connection['kind'], ModelInfo[]>> = {
    zai: [
        { id: 'glm-5.3', name: 'GLM 5.3', context: 200_000, reasoning: true },
        { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', context: 200_000, reasoning: true },
    ],
    anthropic: [
        { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', context: 1_000_000, vision: true, reasoning: true },
        { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', context: 1_000_000, vision: true, reasoning: true },
        { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', context: 1_000_000, vision: true, reasoning: true },
    ],
    // OpenAI, Google and OpenAI-compatible connections list their models from the provider's /models endpoint.
    mock: [{ id: 'replay', name: 'Replay (development)', context: 100_000 }],
};

/** A built-in model's info (context window, vision), when the connection's own list doesn't have it. */
export function modelInfo(kind: Connection['kind'], modelId: string): ModelInfo | undefined {
    return BUILTIN_MODELS[kind]?.find((m) => m.id === modelId);
}

/**
 * The AI SDK language model for one connection and model id.
 * @param c the connection (kind, base URL, headers)
 * @param modelId the provider's model id
 * @param apiKey the key from the credential store ('' for kinds without one)
 * @param fetch a fetch override (the context budget replay captures request bodies with it; never set in a run)
 * @throws for the Claude subscription kind (its turns run through the Agent SDK, F5b) and unknown kinds
 */
export function languageModel(
    c: Connection,
    modelId: string,
    apiKey: string,
    fetch?: typeof globalThis.fetch
): LanguageModel {
    switch (c.kind) {
        case 'anthropic':
            return createAnthropic({ apiKey, fetch })(modelId);
        case 'openai':
            return createOpenAI({ apiKey, fetch, ...(c.baseURL ? { baseURL: c.baseURL } : {}) })(modelId);
        case 'google':
            return createGoogle({ apiKey, fetch })(modelId);
        case 'zai':
            return createZai({ apiKey, fetch, baseURL: c.baseURL || ZAI_BASE_URLS.general })(modelId);
        case 'openai-compatible':
            if (!c.baseURL) throw new Error(`${c.name} has no base URL`);
            return createOpenAICompatible({ name: c.id, baseURL: c.baseURL, apiKey, headers: c.headers, fetch })(
                modelId
            );
        case 'mock':
            return mockModel(modelId);
        case 'claude-subscription':
            throw new Error('Claude subscription turns run through Claude Code, not the AI SDK');
    }
}

/** Whether a kind needs an API key before it can run. */
export const needsKey = (kind: Connection['kind']) => kind !== 'mock' && kind !== 'claude-subscription';
