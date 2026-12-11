import { join } from 'node:path';
import { z } from 'zod';
import type { SecretStore } from './core.ts';
import { FORGE_FORMAT, readJson, writeJson } from './paths.ts';
import { DEFAULT_VOICE_SETTINGS, VoiceSettings } from './speech/settings.ts';

/**
 * Forge settings and model connections (design §3.7, §10): connection instances with an id, kind and name; a model
 * selection = connection id + model; per-project overrides of the defaults; secrets never sent to the browser. Keys
 * live in rpf's encrypted credential store (AES-256-GCM, key in the OS keyring) as `ai:<connection id>` entries;
 * non-secret settings live in ~/.rpforge/forge.json.
 */

/** Connection kinds. `mock` replays scripted streams for development and tests (never offered in a normal run). */
export const CONNECTION_KINDS = [
    'anthropic',
    'openai',
    'google',
    'zai',
    'openai-compatible',
    'claude-subscription',
    'mock',
] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

/** z.ai's two OpenAI-style endpoints (verified in F0): the general API and the GLM Coding Plan. */
export const ZAI_BASE_URLS = {
    general: 'https://api.z.ai/api/paas/v4',
    coding: 'https://api.z.ai/api/coding/paas/v4',
} as const;

export const ModelInfo = z.object({
    id: z.string().min(1),
    name: z.string().optional(),
    /** Context window in tokens (compaction triggers at 70%). */
    context: z.number().int().positive().optional(),
    vision: z.boolean().optional(),
    /** The user set `vision` in Settings (it then wins over the built-in list's value). */
    visionSet: z.boolean().optional(),
    reasoning: z.boolean().optional(),
    /** Added by the user with "Add custom model" (capability labels prove nothing for it). */
    custom: z.boolean().optional(),
    /** Kept in the list but left out of the model picker (Settings › Models switch). */
    hidden: z.boolean().optional(),
});
export type ModelInfo = z.infer<typeof ModelInfo>;

/** One environment variable of a connection (a sensitive one carries no value in forge.json). */
export const EnvVar = z.object({
    name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
    value: z.string().max(8192).optional(),
    sensitive: z.boolean().default(true),
});
export type EnvVar = z.infer<typeof EnvVar>;

export const Connection = z.object({
    /** Letters, digits, '-' or '_' (shown in the provider list; the key entry is `ai:<id>`). */
    id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    kind: z.enum(CONNECTION_KINDS),
    name: z.string().min(1).max(80),
    enabled: z.boolean().default(true),
    /** OpenAI-compatible and z.ai: the API base URL. */
    baseURL: z.string().url().optional(),
    /** OpenAI-compatible: extra request headers (non-secret). */
    headers: z.record(z.string(), z.string()).optional(),
    models: z.array(ModelInfo).default([]),
    /** The provider default (a star in the models list). */
    defaultModel: z.string().optional(),
    /** Claude subscription: Claude Code's executable (empty = the build bundled with the Agent SDK). */
    binaryPath: z.string().max(1000).optional(),
    /** Claude subscription: Claude Code's config folder (CLAUDE_CONFIG_DIR; empty = ~/.claude). */
    homePath: z.string().max(1000).optional(),
    /** A hex accent (`#rrggbb`) that badges the brand mark with the connection's initials (picker, provider list). */
    accentColor: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .optional(),
    /**
     * Claude subscription: extra environment variables for Claude Code (the reference app's per-instance Variables).
     * A sensitive variable's value is kept in the credential store (`env:<NAME>` in the `ai:<id>` entry), never here.
     */
    environment: z.array(EnvVar).max(50).optional(),
    /** Last status check (Settings shows "Checked … ago"). */
    checkedAt: z.string().optional(),
    status: z.enum(['ready', 'error', 'unknown']).optional(),
    message: z.string().optional(),
});
export type Connection = z.infer<typeof Connection>;

/** A model choice: which connection, which model id. */
export const ModelSelection = z.object({
    connectionId: z.string(),
    model: z.string(),
    /** The picker's reasoning level where the model has one ('' or absent = the model's default). */
    effort: z.string().max(20).optional(),
});
export type ModelSelection = z.infer<typeof ModelSelection>;

export const Price = z.object({ input: z.number(), cached: z.number().optional(), output: z.number() });

export const ForgeSettings = z.object({
    /** FORGE_FORMAT (paths.ts); a newer number is kept as read so writeJson refuses to replace that file. */
    format: z.number().int().min(1).default(1),
    connections: z.array(Connection).default([]),
    defaults: z
        .object({
            chat: ModelSelection.optional(),
            /** Titles, compaction summaries; unset = same as the chat model. */
            helper: ModelSelection.optional(),
        })
        .default({}),
    /** Per-project overrides, keyed by project id. */
    projects: z
        .record(z.string(), z.object({ chat: ModelSelection.optional(), helper: ModelSelection.optional() }))
        .default({}),
    /** User price overrides per `<connection kind>:<model id>`, USD per million tokens. */
    prices: z.record(z.string(), Price).default({}),
    appearance: z.object({ theme: z.enum(['system', 'light', 'dark']).default('system') }).default({ theme: 'system' }),
    /** Where the new-project wizard puts new workspace folders (default: `~/rpf-projects`). */
    projectsHome: z.string().max(1000).optional(),
    /** Settings › Diffs (the reference app's diff settings). */
    diffs: z
        .object({
            layout: z.enum(['stacked', 'split']).default('stacked'),
            ignoreWhitespace: z.boolean().default(false),
            colors: z.enum(['red-green', 'blue-orange']).default('red-green'),
        })
        .default({ layout: 'stacked', ignoreWhitespace: false, colors: 'red-green' }),
    /**
     * Settings › Keybindings: the user's changes to the default shortcuts, one per command (`key: ''` = unassigned).
     * Commands without an entry keep their default.
     */
    keybindings: z
        .array(z.object({ command: z.string().min(1).max(80), key: z.string().max(60) }))
        .max(200)
        .default([]),
    /**
     * Settings › General › "Check for upstream changes": minutes between the periodic behind checks of an open project
     * (0 = off; the checks on open and on focus stay). shared/sync-interval.ts holds the choices.
     */
    sync: z.object({ intervalMinutes: z.number().int().min(0).max(30).default(5) }).default({ intervalMinutes: 5 }),
    /** Settings › Voice: voice input on this computer, off by default (speech/settings.ts). */
    voice: VoiceSettings.default(DEFAULT_VOICE_SETTINGS),
    /** First-run onboarding (design §17): finished or skipped once, it doesn't show again unless reset in About. */
    onboarding: z.object({ completedAt: z.string().optional() }).default({}),
});
export type ForgeSettings = z.infer<typeof ForgeSettings>;

/** The entry name in the credential store for a connection's key. Profile names can't contain ':', so no clash. */
export const keyEntry = (connectionId: string) => `ai:${connectionId}`;

/**
 * Reads and writes forge.json and the connection keys.
 */
export class SettingsStore {
    readonly file: string;
    constructor(
        home: string,
        private readonly secrets: SecretStore | null
    ) {
        this.file = join(home, 'forge.json');
    }

    /**
     * The settings (defaults filled in). A forge.json from a newer Forge is read as far as this build understands
     * it; when its shape doesn't parse at all, the defaults stand in, still marked with the newer format so that
     * update() refuses to overwrite the file.
     * @returns the settings
     */
    read(): ForgeSettings {
        const raw = readJson<Record<string, unknown>>(this.file, {});
        const format = typeof raw?.format === 'number' ? raw.format : 1;
        if (format <= FORGE_FORMAT) return ForgeSettings.parse(raw);
        const parsed = ForgeSettings.safeParse(raw);
        return parsed.success ? parsed.data : ForgeSettings.parse({ format });
    }

    /**
     * Changes the settings in place and writes them.
     * @param fn mutates the settings object
     * @returns the new settings
     */
    update(fn: (s: ForgeSettings) => void): ForgeSettings {
        const s = this.read();
        fn(s);
        const next = ForgeSettings.parse(s);
        writeJson(this.file, next);
        return next;
    }

    /** The API key of a connection, from the encrypted store ('' when none). Backend only. */
    key(connectionId: string): string {
        if (!this.secrets) return '';
        return this.secrets.get(keyEntry(connectionId)).apiKey || '';
    }

    /**
     * Stores (or with '' removes) a connection's key. Never logged, never returned to the browser.
     * @throws when the credential store isn't available (keyring missing)
     */
    setKey(connectionId: string, apiKey: string): void {
        if (!this.secrets) throw new Error('The credential store is not available, so keys cannot be saved');
        // The entry also holds the connection's sensitive variables (`env:<NAME>`): keep them.
        const { apiKey: _old, ...rest } = this.secrets.get(keyEntry(connectionId));
        this.secrets.set(keyEntry(connectionId), apiKey ? { ...rest, apiKey } : rest);
    }

    /** Removes everything a connection keeps in the store (its key and sensitive variables). */
    forget(connectionId: string): void {
        if (this.secrets) this.secrets.set(keyEntry(connectionId), {});
    }

    /**
     * Saves a connection's environment: plain values stay in forge.json, sensitive ones move to the credential store.
     * A sensitive variable sent without a value keeps its stored one (write-only, as keys are).
     * @param connectionId the connection
     * @param vars the variables as the browser sent them
     * @returns the variables as forge.json keeps them (sensitive ones without values)
     * @throws when a sensitive value is given and the credential store isn't available
     */
    saveEnvironment(connectionId: string, vars: EnvVar[]): EnvVar[] {
        const entry = this.secrets ? this.secrets.get(keyEntry(connectionId)) : {};
        const next: Record<string, string> = {};
        // Keep the key and only the sensitive variables still listed.
        for (const [k, v] of Object.entries(entry)) if (!k.startsWith('env:')) next[k] = v;
        const out: EnvVar[] = [];
        for (const v of vars) {
            if (!v.sensitive) {
                out.push({ name: v.name, value: v.value || '', sensitive: false });
                continue;
            }
            const value = v.value !== undefined ? v.value : entry[`env:${v.name}`];
            if (value) next[`env:${v.name}`] = value;
            out.push({ name: v.name, sensitive: true });
        }
        const changed = JSON.stringify(next) !== JSON.stringify(entry);
        if (changed) {
            if (!this.secrets)
                throw new Error('The credential store is not available, so secret variables cannot be saved');
            this.secrets.set(keyEntry(connectionId), next);
        }
        return out;
    }

    /** A connection's environment with sensitive values filled in from the store (backend only: Claude Code's env). */
    environment(c: Connection): Record<string, string> {
        const entry = this.secrets ? this.secrets.get(keyEntry(c.id)) : {};
        const env: Record<string, string> = {};
        for (const v of c.environment || []) {
            const value = v.sensitive ? entry[`env:${v.name}`] : v.value;
            if (value) env[v.name] = value;
        }
        return env;
    }

    /** What the browser may know about a key: whether it is set and its last four characters. */
    keyHint(connectionId: string): { set: boolean; last4: string } {
        const k = this.key(connectionId);
        return { set: !!k, last4: k ? k.slice(-4) : '' };
    }

    /**
     * The model a new chat in a project starts with: the project's override, else the user's default, else the
     * first enabled connection's default model. Forge never picks a model of its own beyond that fallback.
     * @param projectId the project's id, or '' outside a project
     */
    defaultChatModel(projectId: string): ModelSelection | null {
        const s = this.read();
        const pick = (projectId && s.projects[projectId]?.chat) || s.defaults.chat;
        if (pick && s.connections.some((c) => c.id === pick.connectionId && c.enabled)) return pick;
        const c = s.connections.find((x) => x.enabled && (x.defaultModel || x.models[0]));
        return c ? { connectionId: c.id, model: c.defaultModel || c.models[0]!.id } : null;
    }
}

/**
 * Scrubs a provider error before it reaches the browser, a chat or a log: any key of a known connection, and anything
 * shaped like a bearer token or API key, is replaced.
 * @param text an error message
 * @param keys the keys that might appear in it
 */
export function scrubSecrets(text: string, keys: string[]): string {
    let out = String(text || '');
    for (const k of keys) if (k && k.length >= 8) out = out.split(k).join('••••');
    return out
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1••••')
        .replace(/\b(sk|pk|key|api)[-_][A-Za-z0-9._-]{12,}/gi, '••••');
}
