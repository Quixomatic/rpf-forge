import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { SDKControlInitializeResponse } from '@anthropic-ai/claude-agent-sdk';
import type { ForgeContext } from '#src/server/context.ts';
import type { Connection, ModelInfo } from '#src/server/settings.ts';
import { cleanEnv } from '#src/server/agent/commands.ts';
import { expandBinaryPath, resolveUserPath } from '#src/server/home-path.ts';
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
import type { ToolFingerprint } from './tool-fingerprint.ts';
import type { ToolsChangedData } from '#src/shared/tools-changed.ts';

/**
 * The Claude provider (design §10a), as the reference app structures its Claude driver:
 * - **Status** comes from a capabilities probe: the SDK's `query()` with a prompt that never yields, so no API
 *   request is sent, and its `initializationResult()` (account, models). Each Claude connection is probed on its own,
 *   with its own binary, Variables and config folder (CLAUDE_CONFIG_DIR, `~` expanded), and cached per connection
 *   for five minutes (a settings change makes it stale); Refresh forces it. Plan-limit notices are per connection too.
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
    /** The Claude connection this status belongs to. */
    connectionId?: string;
    /** The connection's config folder, absolute (CLAUDE_CONFIG_DIR as Claude Code receives it). */
    configDir?: string;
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
    resolve: (a: ParkedAnswer) => void;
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
    /**
     * The Claude connection the session's process runs with (its binary, Variables and config folder): a chat moved
     * to another connection reopens the session with that connection's environment.
     */
    connectionId?: string;
    /**
     * The fingerprint of the MCP tool definitions the session was given (claude/tool-fingerprint.ts): an open session
     * whose tools differ from the current ones is closed and the turn plans its session again.
     */
    tools?: ToolFingerprint;
    /**
     * A fresh session replacing one whose tools changed: the first prompt carries the conversation and the note, and
     * the turn shows the row. Cleared once that prompt is offered.
     */
    restart?: ToolsChangedData;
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

/** The UI's answer to a parked call. */
export interface ParkedAnswer {
    approved: boolean;
    /** "Allow for this chat": the gate records the rule the card offered. */
    always?: boolean;
    /** The agent's question's answer (`ask:` ids). */
    answer?: string;
    /** A decline's redirect: what the person sent instead of pressing Decline. */
    feedback?: string;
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

/**
 * A disabled connection's status (no probe runs).
 * @param base the status fields to keep
 */
function disabled(base: ClaudeStatus): ClaudeStatus {
    return {
        ...base,
        status: 'warning',
        headline: 'Disabled',
        message: 'This Claude connection is turned off in Settings.',
    };
}

/** `<binary> --version` → "2.1.332" ('' when it can't run). */
function binaryVersion(bin: string): Promise<string> {
    return new Promise((resolve) => {
        execFile(bin, ['--version'], { timeout: 20_000, windowsHide: true }, (err, out) =>
            resolve(err ? '' : (/(\d+\.\d+\.\d+)/.exec(String(out))?.[1] ?? ''))
        );
    });
}

/** The probe's environment for one connection (tests replace the probe with `setProbe`). */
export interface ProbeInput {
    connection: Connection;
    /** The environment Claude Code would run with (CLAUDE_CONFIG_DIR expanded). */
    env: Record<string, string>;
    /** The expanded binary path ('' = the SDK's bundled build). */
    binary: string;
}

/** A capabilities probe: the connection's Claude Code → its initialization result (account, models). */
export type ClaudeProbe = (input: ProbeInput) => Promise<SDKControlInitializeResponse>;

/** A connection's last probe and the settings it ran with (a settings change makes it stale). */
interface CachedStatus {
    status: ClaudeStatus;
    fingerprint: string;
}

export class ClaudeProvider {
    /** Claude Code's slash commands as its last session start listed them (the composer's `/` menu, Claude chats). */
    slashCommands: string[] = [];
    private runnerOverride: QueryRunner | null = null;
    private probeOverride: ClaudeProbe | null = null;
    /** Probe results per connection id. */
    private readonly cached = new Map<string, CachedStatus>();
    /** Probes in flight per connection id (a second caller waits for the same one). */
    private readonly probing = new Map<string, Promise<ClaudeStatus>>();
    /** Plan-limit notices per connection id (each connection is its own account). */
    private readonly limits = new Map<string, UsageLimit>();
    readonly sessions = new Map<string, ChatSession>();
    readonly parked = new Map<string, Parked>();

    constructor(private readonly ctx: ForgeContext) {}

    /** Uses another runner (tests: a replay of a transcript). */
    setRunner(r: QueryRunner | null): void {
        this.runnerOverride = r;
        this.cached.clear();
    }

    /** Uses another capabilities probe (tests: one account per config folder). */
    setProbe(p: ClaudeProbe | null): void {
        this.probeOverride = p;
        this.cached.clear();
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

    /** Every Claude connection in Settings, enabled or not, in Settings order. */
    connections(): Connection[] {
        return this.ctx.settings.read().connections.filter((c) => c.kind === 'claude-subscription');
    }

    /**
     * One Claude connection.
     * @param id the connection id; absent = the first enabled one (else the first), for callers with no chat
     */
    connection(id?: string): Connection | undefined {
        const all = this.connections();
        if (id) return all.find((c) => c.id === id);
        return all.find((c) => c.enabled) || all[0];
    }

    /**
     * The Variables (Settings) of a connection, with a CLAUDE_CONFIG_DIR among them expanded like the folder field
     * (the reference app expands that variable the same way).
     * @param c the connection
     */
    private variables(c: Connection): Record<string, string> {
        const vars = this.ctx.settings.environment(c);
        if (vars.CLAUDE_CONFIG_DIR) vars.CLAUDE_CONFIG_DIR = resolveUserPath(vars.CLAUDE_CONFIG_DIR);
        return vars;
    }

    /**
     * The config folder a connection's Claude Code uses, absolute: its CLAUDE_CONFIG_DIR field, else a
     * CLAUDE_CONFIG_DIR Variable, else the one Forge inherited, else `~/.claude`.
     * @param c the connection (absent = the default folder)
     */
    configDir(c?: Connection): string {
        if (c?.homePath?.trim()) return resolveUserPath(c.homePath);
        const fromVars = c ? this.variables(c).CLAUDE_CONFIG_DIR : '';
        if (fromVars) return fromVars;
        // An inherited variable is not shell-expanded (the reference app keeps a literal `~` there too).
        const inherited = process.env.CLAUDE_CONFIG_DIR?.trim();
        return inherited ? resolve(inherited) : join(homedir(), '.claude');
    }

    /**
     * The executable a connection runs, `~` expanded: its own binary path, else the host's default (the desktop app
     * ships the SDK without its bundled Claude Code and runs the user's `claude`, as the reference app does), else ''
     * (the SDK's bundled build, npm rpf).
     * @param c the connection
     */
    binary(c?: Connection): string {
        return expandBinaryPath(c?.binaryPath) || this.ctx.host?.claudeBinary || '';
    }

    /** `--version` of each Claude Code binary, read once per process (a session start shouldn't wait on it twice). */
    private readonly binaryVersions = new Map<string, Promise<string>>();

    /**
     * How a connection's Claude Code gets the MCP servers (the SDK's `mcpServersDelivery`). Over stdin
     * ('initialize'), the rpf server's env stays off Claude Code's command line, where other users of the machine can
     * read it; the SDK deprecates the command line and will make stdin its default. Stdin needs a Claude Code at least
     * as new as the SDK's bundled build, so an older binary keeps the command line ('argv'), set explicitly so it keeps
     * working when the default changes.
     * @param c the connection
     * @returns the delivery to pass to the query
     */
    async mcpDelivery(c?: Connection): Promise<'initialize' | 'argv'> {
        const bin = this.binary(c);
        if (!bin) return 'initialize';
        let pending = this.binaryVersions.get(bin);
        if (!pending) {
            pending = binaryVersion(bin);
            this.binaryVersions.set(bin, pending);
        }
        const version = await pending;
        const needed = bundledVersions().claude;
        return version && needed && compareVersions(version, needed) >= 0 ? 'initialize' : 'argv';
    }

    /**
     * Which Claude sessions a connection can resume: `claude:home:<config folder>` (the real path, so two
     * connections that reach one folder through a link share it; case-folded on Windows). A chat's Claude session
     * lives in the config folder it started in, so it only continues on a connection with the same key (the
     * reference app's continuation group).
     * @param c the connection
     */
    continuationKey(c?: Connection): string {
        const dir = this.configDir(c);
        let real = dir;
        try {
            real = realpathSync.native(dir);
        } catch {
            // A folder that doesn't exist yet keeps its resolved path.
        }
        return `claude:home:${process.platform === 'win32' ? real.toLowerCase() : real}`;
    }

    /**
     * The environment Claude Code runs with: the cleaned environment, the connection's Variables (Settings), then its
     * config folder, expanded. Variables are the user's own choice, so they may set what cleaning removed.
     * @param c the connection
     */
    env(c?: Connection): Record<string, string> {
        const env = cleanEnv(process.env);
        if (c) Object.assign(env, this.variables(c));
        if (c?.homePath?.trim()) env.CLAUDE_CONFIG_DIR = resolveUserPath(c.homePath);
        return env;
    }

    /**
     * What a probe depends on (enabled, binary, config folder, Variables), hashed: a cached status whose connection
     * changed since is stale.
     * @param c the connection
     */
    private fingerprint(c: Connection): string {
        const parts = JSON.stringify([c.enabled, this.binary(c), this.configDir(c), this.ctx.settings.environment(c)]);
        return createHash('sha256').update(parts).digest('hex');
    }

    /**
     * A connection's latest plan-limit notice (a limit whose reset time has passed no longer blocks).
     * @param id the connection id (absent = the default connection)
     */
    limitFor(id?: string): UsageLimit | null {
        const key = id ?? this.connection()?.id ?? '';
        const l = this.limits.get(key);
        if (l?.resetsAt && Date.parse(l.resetsAt) < Date.now()) {
            this.limits.delete(key);
            return null;
        }
        return l || null;
    }

    /**
     * Records a connection's plan-limit notice (null clears it) and tells the UI.
     * @param id the connection id (absent with null = clear every connection's)
     * @param l the notice
     */
    setLimit(id: string | undefined, l: UsageLimit | null): void {
        if (!id) {
            if (l) return;
            this.limits.clear();
        } else if (l) this.limits.set(id, l);
        else this.limits.delete(id);
        this.ctx.bus.emit({ type: 'claude' });
    }

    /** A status with the connection's current limit notice. */
    private withLimit(s: ClaudeStatus, id: string): ClaudeStatus {
        return { ...s, limit: this.limitFor(id) };
    }

    /**
     * A connection's status (its probe cached five minutes, per connection).
     * @param id the connection id (absent = the default connection)
     * @param force run the probe now (Refresh)
     */
    async status(id?: string, force = false): Promise<ClaudeStatus> {
        const c = this.connection(id);
        if (!c) return this.peek(id);
        const fingerprint = this.fingerprint(c);
        const hit = this.cached.get(c.id);
        const fresh =
            hit?.fingerprint === fingerprint &&
            !!hit.status.checkedAt &&
            Date.now() - Date.parse(hit.status.checkedAt) < PROBE_TTL_MS;
        if (hit && fresh && !force) return this.withLimit(hit.status, c.id);
        let running = this.probing.get(c.id);
        if (!running) {
            running = this.probe(c).finally(() => this.probing.delete(c.id));
            this.probing.set(c.id, running);
        }
        const s = await running;
        this.cached.set(c.id, { status: s, fingerprint });
        this.ctx.bus.emit({ type: 'claude' });
        return this.withLimit(s, c.id);
    }

    /**
     * Every Claude connection's status, probed side by side (each with its own environment).
     * @param force run every probe now (Refresh)
     * @returns statuses by connection id
     */
    async statusAll(force = false): Promise<Record<string, ClaudeStatus>> {
        const all = this.connections();
        const out: Record<string, ClaudeStatus> = {};
        const results = await Promise.all(all.map((c) => this.status(c.id, force)));
        all.forEach((c, i) => (out[c.id] = results[i]!));
        return out;
    }

    /**
     * A connection's status without probing (Settings' first paint): its cached probe while the connection's
     * settings are unchanged, else "unknown" (the UI then asks for a probe).
     * @param id the connection id (absent = the default connection)
     */
    peek(id?: string): ClaudeStatus {
        const c = this.connection(id);
        const key = c?.id ?? id ?? '';
        const hit = c ? this.cached.get(c.id) : undefined;
        if (c && hit && hit.fingerprint === this.fingerprint(c)) return this.withLimit(hit.status, key);
        const base: ClaudeStatus = {
            connectionId: c?.id,
            configDir: this.configDir(c),
            status: 'unknown',
            headline: 'Checking provider status',
            message: 'Claude provider status has not been checked in this session yet.',
            version: '',
            sdkVersion: '',
            models: CLAUDE_MODELS,
            limit: this.limitFor(key),
        };
        return c && !c.enabled ? disabled(base) : base;
    }

    /** Every Claude connection's status without probing, by connection id. */
    peekAll(): Record<string, ClaudeStatus> {
        const out: Record<string, ClaudeStatus> = {};
        for (const c of this.connections()) out[c.id] = this.peek(c.id);
        return out;
    }

    /**
     * Runs one connection's capabilities probe, with that connection's binary, Variables and config folder.
     * @param c the connection
     */
    private async probe(c: Connection): Promise<ClaudeStatus> {
        const v = bundledVersions();
        const binary = this.binary(c);
        const base: ClaudeStatus = {
            connectionId: c.id,
            configDir: this.configDir(c),
            status: 'unknown',
            headline: '',
            message: '',
            version: v.claude,
            sdkVersion: v.sdk,
            models: CLAUDE_MODELS,
            checkedAt: new Date().toISOString(),
            limit: null,
        };
        if (!c.enabled) return disabled(base);
        if (binary) {
            base.version = await binaryVersion(binary);
            if (!base.version)
                return {
                    ...base,
                    status: 'error',
                    headline: 'Not found',
                    message: c.binaryPath
                        ? `Claude Code didn't run from ${c.binaryPath}. Fix the binary path${this.ctx.host?.claudeBinary ? '' : ', or clear it to use the bundled one'}.`
                        : `Claude Code (\`${binary}\`) wasn't found. Install Claude Code, or set the path to it in this connection's settings.`,
                };
        }
        if (base.version && compareVersions(base.version, CLAUDE_MIN_VERSION) < 0)
            base.advisory = `Unsupported version: Forge needs Claude Code ${CLAUDE_MIN_VERSION} or newer`;
        else if (base.version && compareVersions(base.version, CLAUDE_RECOMMENDED_VERSION) < 0)
            base.advisory = `Limited support: update Claude Code to ${CLAUDE_RECOMMENDED_VERSION} or newer`;
        let init: SDKControlInitializeResponse;
        try {
            init = await this.initResult(c, binary);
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
                message: c.homePath?.trim()
                    ? `Claude Code is not signed in for ${base.configDir}. Run \`claude auth login\` with CLAUDE_CONFIG_DIR set to that folder, then Refresh.`
                    : 'Claude Code is not signed in. Run `claude auth login` in a terminal, then Refresh.',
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

    /**
     * The SDK's initialization result, from a query that never sends a prompt.
     * @param c the connection
     * @param binary its expanded binary path ('' = bundled)
     */
    private async initResult(c: Connection, binary: string): Promise<SDKControlInitializeResponse> {
        const env = {
            ...this.env(c),
            ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
            CLAUDE_CODE_AUTO_CONNECT_IDE: '0',
            CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: '1',
        };
        if (this.probeOverride) return this.probeOverride({ connection: c, env, binary });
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
                ...(binary ? { pathToClaudeCodeExecutable: binary } : {}),
                env,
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
    park(id: string, chatId: string, signal?: AbortSignal): Promise<ParkedAnswer> {
        return new Promise((resolve) => {
            const done = (a: ParkedAnswer) => {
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
    answer(chatId: string, id: string, a: ParkedAnswer): boolean {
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
