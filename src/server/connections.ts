import { generateText } from 'ai';
import { ZAI_BASE_URLS, scrubSecrets, type Connection, type ModelInfo } from './settings.ts';
import { BUILTIN_MODELS, languageModel, needsKey } from './agent/providers.ts';

/**
 * Connection checks for Settings › Providers (design §3.7, §14): the provider's model list and the "Test" call.
 *
 * Same flow as the reference app's API connections: `GET /models` (where the provider has one) proves the key and
 * fills the models list, then one tiny "Reply with OK." call on the connection's cheapest known model measures the
 * round trip. Errors come back scrubbed of the key. Both calls cost (the test call a few tokens), so they run only
 * when the user presses Test / Refresh models, never on their own.
 */

/** The OpenAI-style default base URL per kind (z.ai's general API unless the connection sets the coding plan). */
function baseUrl(c: Connection): string {
    if (c.baseURL) return c.baseURL.replace(/\/+$/, '');
    if (c.kind === 'zai') return ZAI_BASE_URLS.general;
    if (c.kind === 'openai') return 'https://api.openai.com/v1';
    return '';
}

/** A readable error from a provider response (its own message when JSON carries one). */
async function httpError(r: Response): Promise<Error> {
    let msg = `${r.status} ${r.statusText}`.trim();
    try {
        const j: any = await r.json();
        msg = j?.error?.message || j?.message || j?.error || msg;
    } catch {
        // not JSON
    }
    return new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
}

/**
 * Turns a model id into a display name when the provider gives none ("glm-5.3-flash" → "GLM 5.3 Flash").
 * @param id the provider's model id
 */
export function prettyModelName(id: string): string {
    return id
        .split(/[-_]/)
        .map((w) =>
            /^(glm|gpt|o\d)$/i.test(w) ? w.toUpperCase() : /^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)
        )
        .join(' ')
        .replace(/(\d) (\d)/g, '$1.$2');
}

/**
 * Fetches the models a connection's key can use.
 * @param c the connection
 * @param apiKey its key from the credential store
 * @returns the provider's models (ids sorted, names from the provider where it has them)
 * @throws with the provider's message (key scrubbed) on failure
 */
export async function fetchModels(c: Connection, apiKey: string): Promise<ModelInfo[]> {
    if (c.kind === 'mock' || c.kind === 'claude-subscription') return BUILTIN_MODELS[c.kind] || [];
    if (needsKey(c.kind) && !apiKey) throw new Error('Add a key first');
    try {
        if (c.kind === 'anthropic') {
            const r = await fetch('https://api.anthropic.com/v1/models?limit=100', {
                headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
            });
            if (!r.ok) throw await httpError(r);
            const j: any = await r.json();
            const known = new Map((BUILTIN_MODELS.anthropic || []).map((m) => [m.id, m]));
            return (j.data || []).map((m: any) => ({
                ...known.get(m.id),
                id: String(m.id),
                name: String(m.display_name || prettyModelName(m.id)),
            }));
        }
        if (c.kind === 'google') {
            const r = await fetch(
                `https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=${encodeURIComponent(apiKey)}`
            );
            if (!r.ok) throw await httpError(r);
            const j: any = await r.json();
            return (j.models || [])
                .filter((m: any) => (m.supportedGenerationMethods || []).includes('generateContent'))
                .map((m: any) => ({
                    id: String(m.name).replace(/^models\//, ''),
                    name: String(m.displayName || m.name),
                    ...(m.inputTokenLimit ? { context: Number(m.inputTokenLimit) } : {}),
                }));
        }
        // OpenAI, z.ai and OpenAI-compatible endpoints: GET <base>/models with a bearer key.
        const base = baseUrl(c);
        if (!base) throw new Error(`${c.name} has no base URL`);
        const r = await fetch(`${base}/models`, {
            headers: { ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}), ...(c.headers || {}) },
        });
        if (!r.ok) throw await httpError(r);
        const j: any = await r.json();
        const known = new Map((BUILTIN_MODELS[c.kind] || []).map((m) => [m.id, m]));
        return (j.data || [])
            .map((m: any) => String(m.id))
            .sort()
            .map((id: string) => known.get(id) || { id, name: prettyModelName(id) });
    } catch (e) {
        throw new Error(scrubSecrets(String((e as Error)?.message || e), [apiKey]));
    }
}

/** The result of a Test press (never contains the key). */
export interface TestResult {
    ok: boolean;
    /** Round trip of the tiny call, in ms. */
    latencyMs: number;
    model: string;
    /** Characters in the reply (the reply itself isn't shown). */
    replyChars: number;
    /** Models the key can use, when the provider lists them. */
    models?: number;
    message?: string;
}

/**
 * The connection's test: its model list where the provider has one, then one tiny call.
 * @param c the connection
 * @param apiKey its key
 * @param model the model to call (the connection's default, else its first model)
 */
export async function testConnection(c: Connection, apiKey: string, model?: string): Promise<TestResult> {
    const id = model || c.defaultModel || c.models[0]?.id || '';
    const t0 = Date.now();
    try {
        if (needsKey(c.kind) && !apiKey) throw new Error('Add a key first');
        if (!id) throw new Error('No model to test with: refresh the models list first');
        let count: number | undefined;
        if (c.kind !== 'mock') count = (await fetchModels(c, apiKey)).length;
        const r = await generateText({
            model: languageModel(c, id, apiKey),
            prompt: 'Reply with OK.',
            maxOutputTokens: 16,
            maxRetries: 0,
            abortSignal: AbortSignal.timeout(30_000),
        });
        return { ok: true, latencyMs: Date.now() - t0, model: id, replyChars: r.text.length, models: count };
    } catch (e) {
        return {
            ok: false,
            latencyMs: Date.now() - t0,
            model: id,
            replyChars: 0,
            message: scrubSecrets(String((e as Error)?.message || e), [apiKey]).slice(0, 500),
        };
    }
}
