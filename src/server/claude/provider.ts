import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { SDKControlInitializeResponse } from '@anthropic-ai/claude-agent-sdk';
import type { ForgeContext } from '../context.ts';
import type { Connection, ModelInfo } from '../settings.ts';
import { cleanEnv } from '../agent/commands.ts';
import { CLAUDE_MIN_VERSION, CLAUDE_MODELS, CLAUDE_RECOMMENDED_VERSION, compareVersions } from './model-catalog.ts';
import {
    loadSdk,
    readTranscript,
    replayRunner,
    sdkRunner,
    type QueryRunner,
    type QuerySession,
} from './query-runner.ts';
import type { UsageLimit } from './usage.ts';

/**
 * The Claude provider (design §10a), as the reference app structures its Claude driver:
 * - **Status** comes from a capabilities probe: the SDK's `query()` with a prompt that never yields, so no API
 *   request is sent, and its `initializationResult()` (account, models). Cached for five minutes; Refresh forces it.
 *   Signed in = a token or key source, an email or a subscription type. The Claude Code version comes from the SDK's
 *   bundled build, or `<binary> --version` when the connection points at its own `claude`.
 * - **Sessions:** one long-lived query per chat (streaming input; each turn offers one prompt), closed after an
 *   interrupt, after 15 idle minutes, when the chat is deleted, or when Forge exits. The next turn resumes it by the
 *   SDK session id kept on the chat.
 * - **Parked calls:** `canUseTool` requests that need the user (approvals, the agent's questions) wait here until
 *   the UI answers through `chats.answerSdk`.
 */

/** What Settings and the picker show about the Claude provider. */
export interface ClaudeStatus {
    status: 'ready' | 'warning' | 'error' | 'unknown';
    /** "Authenticated · Claude Max Subscription", "Not authenticated", "Checking provider status" … */
    headline: string;
    /** The detail line (the fix, when there is one). */
    message: string;
    /** Claude Code's version. */
    version: string;
    /** The Agent SDK's version. */
    sdkVersion: string;
    /** "Limited support" / "Unsupported version" when the version is outside the supported range. */
    advisory?: string;
    auth?: { email?: string; label: string; type?: string };
    models: ModelInfo[];
    checkedAt?: string;
    /** The latest plan-limit notice (a banner while blocked). */
    limit: UsageLimit | null;
}

/** A parked `canUseTool` call. */
interface Parked {
    chatId: string;
    resolve: (a: { approved: boolean; always?: boolean; answer?: string }) => void;
}

/** An open query session for a chat. */
export interface ChatSession {
    chatId: string;
    session: QuerySession;
    messages: AsyncIterator<any>;
    /** The SDK session id (also stored on the chat for resumes). */
    sessionId: string;
    /** The turn currently reading this session (the gate and hooks write into it). */
    turn: any | null;
    /**
     * The id of the turn that last started on this session. Set at each turn start and kept after the turn ends: the
     * session's hooks outlive the turn that opened it, so they read the current turn here, never a captured one.
     */
    turnId?: string;
    idle?: ReturnType<typeof setTimeout>;
    /** The Safety switches the session's tool list was built for (a change reopens the session). */
    safetyKey?: string;
    /** The last result's `total_cost_usd`: the SDK reports it cumulative for the session (turn cost = the difference). */
    costTotal?: number;
    /** The session's Claude sub-agents (claude/turn.ts NativeRegistry): its gate and hooks outlive a turn. */
    native?: unknown;
}

const PROBE_TTL_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 25_000;
const IDLE_MS = 15 * 60_000;

/** The account label the status line shows (the reference app's wording). */
function authLabel(a: SDKControlInitializeResponse['account']): string {
    if (a.apiProvider && a.apiProvider !== 'firstParty')
        return a.apiProvider === 'bedrock'
            ? 'Amazon Bedrock'
            : a.apiProvider === 'gateway'
              ? 'Custom API endpoint'
              : a.apiProvider;
    if (a.apiKeySource && a.apiKeySource !== 'none' && !a.subscriptionType) return 'Claude API Key';
    const t = String(a.subscriptionType || '').toLowerCase();
    const plan =
        t === 'max' || t === 'max5' ? 'Max' : t === 'max20' ? 'Ultra' : t ? t.charAt(0).toUpperCase() + t.slice(1) : '';
    return plan ? `Claude ${plan} Subscription` : 'Claude account';
}

/** Whether the init result shows a signed-in Claude Code. */
function signedIn(a: SDKControlInitializeResponse['account']): boolean {
    return (
        (!!a.apiProvider && a.apiProvider !== 'firstParty') ||
        (!!a.tokenSource && a.tokenSource !== 'none') ||
        (!!a.apiKeySource && a.apiKeySource !== 'none') ||
        !!a.email ||
        !!a.subscriptionType
    );
}

/** The Agent SDK's own version and the Claude Code build it bundles. */
function bundledVersions(): { sdk: string; claude: string } {
    try {
        const req = createRequire(import.meta.url);
        const pj = JSON.parse(readFileSync(req.resolve('@anthropic-ai/claude-agent-sdk/package.json'), 'utf8'));
        return { sdk: pj.version || '', claude: pj.claudeCodeVersion || '' };
    } catch {
        return { sdk: '', claude: '' };
    }
}

/** `<binary> --version` → "2.1.332" ('' when it can't run). */
function binaryVersion(bin: string): Promise<string> {
    return new Promise((resolve) => {
        execFile(bin, ['--version'], { timeout: 20_000, windowsHide: true }, (err, out) =>
            resolve(err ? '' : (/(\d+\.\d+\.\d+)/.exec(String(out))?.[1] ?? ''))
        );
    });
}

export class ClaudeProvider {
    /** Claude Code's slash commands as its last session start listed them (the composer's `/` menu, Claude chats). */
    slashCommands: string[] = [];
    private runnerOverride: QueryRunner | null = null;
    private cached: ClaudeStatus | null = null;
    private probing: Promise<ClaudeStatus> | null = null;
    private limitState: UsageLimit | null = null;
    readonly sessions = new Map<string, ChatSession>();
    readonly parked = new Map<string, Parked>();

    constructor(private readonly ctx: ForgeContext) {}

    /** Uses another runner (tests: a replay of a transcript). */
    setRunner(r: QueryRunner | null): void {
        this.runnerOverride = r;
        this.cached = null;
    }

    /** The runner for new sessions. */
    runner(): QueryRunner {
        if (this.runnerOverride) return this.runnerOverride;
        // Development and tests: FORGE_CLAUDE_REPLAY=<transcript> replays a fixture instead of the SDK. Read per
        // session so a test can switch scenarios; honored only with FORGE_DEV_MOCK=1 (an installed rpf never reads it).
        const file = process.env.FORGE_CLAUDE_REPLAY;
        if (file && this.ctx.devMock)
            return replayRunner(file, { delayMs: Number(process.env.FORGE_CLAUDE_REPLAY_DELAY_MS ?? 40) });
        return sdkRunner;
    }

    /** The first enabled Claude connection's settings (binary path, config folder), if any. */
    connection(): Connection | undefined {
        return this.ctx.settings.read().connections.find((c) => c.kind === 'claude-subscription');
    }

    /**
     * The environment Claude Code runs with: the cleaned environment, the connection's Variables (Settings), then its
     * config folder. Variables are the user's own choice, so they may set what cleaning removed.
     */
    env(c?: Connection): Record<string, string> {
        const env = cleanEnv(process.env);
        if (c) Object.assign(env, this.ctx.settings.environment(c));
        if (c?.homePath) env.CLAUDE_CONFIG_DIR = c.homePath;
        return env;
    }

    /** The latest plan-limit notice. */
    get limit(): UsageLimit | null {
        // A limit whose reset time has passed no longer blocks.
        if (this.limitState?.resetsAt && Date.parse(this.limitState.resetsAt) < Date.now()) this.limitState = null;
        return this.limitState;
    }

    /** Records a plan-limit notice (null clears it) and tells the UI. */
    setLimit(l: UsageLimit | null): void {
        this.limitState = l;
        if (this.cached) this.cached.limit = l;
        this.ctx.bus.emit({ type: 'claude' });
    }

    /**
     * The provider's status (probe cached for five minutes).
     * @param force run the probe now (Refresh)
     */
    async status(force = false): Promise<ClaudeStatus> {
        const fresh = this.cached?.checkedAt && Date.now() - Date.parse(this.cached.checkedAt) < PROBE_TTL_MS;
        if (this.cached && fresh && !force) return this.cached;
        if (!this.probing)
            this.probing = this.probe().finally(() => {
                this.probing = null;
            });
        const s = await this.probing;
        this.cached = s;
        this.ctx.bus.emit({ type: 'claude' });
        return s;
    }

    /** The status without probing (Settings' first paint). */
    peek(): ClaudeStatus {
        return (
            this.cached || {
                status: 'unknown',
                headline: 'Checking provider status',
                message: 'Claude provider status has not been checked in this session yet.',
                version: '',
                sdkVersion: '',
                models: CLAUDE_MODELS,
                limit: this.limitState,
            }
        );
    }

    /** Runs the capabilities probe. */
    private async probe(): Promise<ClaudeStatus> {
        const c = this.connection();
        const v = bundledVersions();
        const base: ClaudeStatus = {
            status: 'unknown',
            headline: '',
            message: '',
            version: v.claude,
            sdkVersion: v.sdk,
            models: CLAUDE_MODELS,
            checkedAt: new Date().toISOString(),
            limit: this.limitState,
        };
        if (c && !c.enabled)
            return { ...base, status: 'warning', headline: 'Disabled', message: 'Claude is turned off in Settings.' };
        if (c?.binaryPath) {
            base.version = await binaryVersion(c.binaryPath);
            if (!base.version)
                return {
                    ...base,
                    status: 'error',
                    headline: 'Not found',
                    message: `Claude Code didn't run from ${c.binaryPath}. Fix the binary path, or clear it to use the bundled one.`,
                };
        }
        if (base.version && compareVersions(base.version, CLAUDE_MIN_VERSION) < 0)
            base.advisory = `Unsupported version: Forge needs Claude Code ${CLAUDE_MIN_VERSION} or newer`;
        else if (base.version && compareVersions(base.version, CLAUDE_RECOMMENDED_VERSION) < 0)
            base.advisory = `Limited support: update Claude Code to ${CLAUDE_RECOMMENDED_VERSION} or newer`;
        let init: SDKControlInitializeResponse;
        try {
            init = await this.initResult(c);
        } catch (e) {
            const msg = String((e as Error)?.message || e);
            return {
                ...base,
                status: 'warning',
                headline: 'Needs attention',
                message: /timed out/i.test(msg)
                    ? `Timed out after ${PROBE_TIMEOUT_MS / 1000}s while checking the Claude account.`
                    : `Claude Code failed while checking the account: ${msg.split('\n')[0]}`,
            };
        }
        const models = this.mergeModels(init.models || []);
        if (!signedIn(init.account || {}))
            return {
                ...base,
                models,
                status: 'error',
                headline: 'Not authenticated',
                message: 'Claude Code is not signed in. Run `claude auth login` in a terminal, then Refresh.',
            };
        const label = authLabel(init.account);
        return {
            ...base,
            models,
            status: 'ready',
            headline: `Authenticated · ${label}`,
            message: init.account.email ? `Signed in as ${init.account.email}` : 'Signed in',
            auth: { email: init.account.email, label, type: init.account.subscriptionType },
        };
    }

    /** Claude Code's models: our catalog first, then any others it reports (unknown ones keep its display name). */
    private mergeModels(reported: SDKControlInitializeResponse['models']): ModelInfo[] {
        const out: ModelInfo[] = [...CLAUDE_MODELS];
        for (const m of reported) {
            const id = m.resolvedModel || m.value;
            if (!id || !/^claude-/.test(id) || out.some((x) => x.id === id)) continue;
            out.push({ id, name: m.displayName || id, context: 200_000, reasoning: m.supportsEffort !== false });
        }
        return out;
    }

    /** The SDK's initialization result, from a query that never sends a prompt. */
    private async initResult(c?: Connection): Promise<SDKControlInitializeResponse> {
        const r = this.runner();
        if (r.kind.startsWith('replay:')) {
            // A replay's account comes from its transcript (metadata.account), else a signed-in test account.
            const start = readTranscript(r.kind.slice('replay:'.length))[0] as any;
            return {
                commands: [],
                agents: [],
                output_style: 'default',
                available_output_styles: [],
                models: [],
                account: start?.metadata?.account || {
                    email: 'replay@example.test',
                    subscriptionType: 'max',
                    tokenSource: 'oauth',
                },
            } as unknown as SDKControlInitializeResponse;
        }
        const sdk = await loadSdk();
        const abort = new AbortController();
        // A prompt stream that never yields: Claude Code starts and initializes, and no API request is made.
        const never = (async function* () {
            await new Promise(() => {});
        })();
        const q = sdk.query({
            prompt: never as any,
            options: {
                persistSession: false,
                abortController: abort,
                settingSources: [],
                allowedTools: [],
                mcpServers: {},
                strictMcpConfig: true,
                ...(c?.binaryPath ? { pathToClaudeCodeExecutable: c.binaryPath } : {}),
                env: {
                    ...this.env(c),
                    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
                    CLAUDE_CODE_AUTO_CONNECT_IDE: '0',
                    CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: '1',
                },
                stderr: () => {},
            },
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                q.initializationResult(),
                new Promise<never>(
                    (_, rej) => (timer = setTimeout(() => rej(new Error('timed out')), PROBE_TIMEOUT_MS))
                ),
            ]);
        } finally {
            clearTimeout(timer);
            abort.abort();
        }
    }

    /**
     * Parks a `canUseTool` call until the UI answers.
     * @returns the user's answer (an abort answers "declined")
     */
    park(
        id: string,
        chatId: string,
        signal?: AbortSignal
    ): Promise<{ approved: boolean; always?: boolean; answer?: string }> {
        return new Promise((resolve) => {
            const done = (a: { approved: boolean; always?: boolean; answer?: string }) => {
                this.parked.delete(id);
                resolve(a);
            };
            this.parked.set(id, { chatId, resolve: done });
            signal?.addEventListener('abort', () => done({ approved: false }), { once: true });
        });
    }

    /**
     * Answers a parked call from the UI.
     * @returns false when nothing with that id is waiting for this chat
     */
    answer(chatId: string, id: string, a: { approved: boolean; always?: boolean; answer?: string }): boolean {
        const p = this.parked.get(id);
        if (!p || p.chatId !== chatId) return false;
        p.resolve(a);
        return true;
    }

    /** Declines everything parked for a chat (Stop). */
    declineAll(chatId: string): void {
        for (const [, p] of [...this.parked]) if (p.chatId === chatId) p.resolve({ approved: false });
    }

    /** Arms the idle timer of a chat's session. */
    touch(s: ChatSession): void {
        if (s.idle) clearTimeout(s.idle);
        s.idle = setTimeout(() => this.closeSession(s.chatId), IDLE_MS);
        s.idle.unref?.();
    }

    /** Closes a chat's session (the next turn resumes it by session id). */
    closeSession(chatId: string): void {
        const s = this.sessions.get(chatId);
        if (!s) return;
        this.sessions.delete(chatId);
        if (s.idle) clearTimeout(s.idle);
        this.declineAll(chatId);
        s.session.close();
    }

    /** Closes every session (Forge exiting). */
    closeAll(): void {
        for (const id of [...this.sessions.keys()]) this.closeSession(id);
    }
}
