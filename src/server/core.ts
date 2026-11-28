/**
 * What the Forge server needs from rpf, injected by `rpf forge` (packages/rpforge/src/commands/forge.ts).
 *
 * Why injection and not imports: the server is prebuilt into rpf's assets/forge-app/server.mjs with its own
 * third-party code (Hono, tRPC, the AI SDK) bundled in, so rpf's dependency list doesn't grow. forge-core is already
 * bundled into rpf's cli.mjs; importing it here too would ship a second copy with its own module state (token caches,
 * profile reads). The CLI hands over the few functions the server calls instead, so there is one copy of each.
 */

/** A secret-holding store: rpf's encrypted credentials file (`credentials.enc`, AES-256-GCM, key in the OS keyring). */
export interface SecretStore {
    /** The secrets kept under one entry name (an rpf profile, or `ai:<connection id>` for model keys). */
    get(entry: string): Record<string, string>;
    /** Replace one entry's secrets (an empty object removes them). */
    set(entry: string, secrets: Record<string, string>): void;
    /** Where the store lives and which key source it uses, for Settings (never a secret). */
    describe(): { file: string; keySource: string };
}

/** The workspace manifest facts Forge shows (from forge.workspace.json via forge-core's readManifest). */
export interface WorkspaceFacts {
    /** The portal slug the workspace was pulled from, if any. */
    portal?: string;
    /** The app scope (x_acme_hr), if known. */
    scope?: string;
    /** The app's name. */
    appName?: string;
    /** The update set the workspace pushes into. */
    updateSet?: string;
    /** The instance URL of the first (usually only) instance state. */
    instance?: string;
    /** Instance URLs the manifest has state for. */
    instances: string[];
}

/** A running dev server (forge-core/dev/server.ts). */
export interface DevServerHandle {
    url: string;
    enterUrl: string;
    close(): Promise<void>;
}

/** How Forge starts an `rpf mcp` child: the command and arguments (Node + rpf's cli, or bun + src/cli.ts). */
export interface McpCommand {
    command: string;
    args: string[];
}

export interface ForgeCore {
    /** rpf's version, shown in the sidebar footer. */
    version: string;
    /** The rpf home (`~/.rpforge`, or RPFORGE_HOME). */
    home: string;
    /** The encrypted credential store; null when it can't be opened (keyring missing): keys are then read-only. */
    secrets: SecretStore | null;
    /** The workspace root above `dir` (a folder with forge.workspace.json), or '' when there is none. */
    findWorkspace(dir: string): string;
    /** Manifest facts of a workspace folder (null when it has no readable manifest). */
    workspaceFacts(dir: string): WorkspaceFacts | null;
    /**
     * Starts the project's dev server in this process (forge-core/dev/server.ts) with the profile that matches the
     * workspace's instance. Rejects with `code: 'no_profile'` when none matches.
     */
    startDevServer?(
        dir: string,
        log: (line: string) => void,
        extra?: {
            frameAncestors?: string[];
            /** Writes from a read-only browser (the agent's): true lets one through, false declines, null refuses. */
            onBrowserWrite?: (w: import('./agent/write-gate.ts').BrowserWriteInfo) => Promise<boolean | null>;
        }
    ): Promise<DevServerHandle>;
    /** The machine's Chrome / Edge / Chromium executable for the agent browser (forge-core/dev/agent.ts). */
    findBrowser?(): string;
    /**
     * The workspace engine (forge-core/workspace): status, check, push (dry run, or the real run with its planHash) and
     * resolve, returning the same objects as `rpf status / check / push / resolve --json`.
     */
    workspace?: {
        status(dir: string): Promise<Record<string, any>>;
        check(dir: string): Promise<Record<string, any>>;
        push(
            dir: string,
            args: {
                dryRun: boolean;
                planHash?: string;
                force?: boolean;
                /** Real pushes: called before each chunk is written and once when all are written. */
                onProgress?: (p: { phase: 'chunk' | 'finishing'; chunk: number; of: number }) => void;
            }
        ): Promise<Record<string, any>>;
        /** `rpf diff`: base / local / instance diffs of entries (conflicts show both sides against the base). */
        diff?(dir: string, keys: string[]): Promise<Record<string, any>>;
        resolve(
            dir: string,
            keys: string[],
            action: 'take-instance' | 'take-local' | 'merge'
        ): Promise<Record<string, any>>;
    };
    /** The rpf profile a workspace folder resolves to ('' when none). */
    profileFor?(dir: string): string;
    /** Settings › Instances: rpf's profiles, credential store and sign-in (rpforge/src/commands/forge-profiles.ts). */
    profiles?: ProfilesApi;
    /** About and updates: rpf's update check and `rpf update` (forge-core/update, rpforge/src/commands/update.ts). */
    update?: UpdateApi;
    /** How to run `rpf mcp` for a project (the CLI's own entry, so the same tools and gates apply). */
    mcpCommand(): McpCommand;
    /** The bundled `react-portal` skill text (forge-core/guides), one source with the CLI skills and MCP resources. */
    agentGuide(): string;
}

/** What Settings › About and updates knows about rpf's own version. */
export interface UpdateState {
    current: string;
    /** The newest version on the registry (null: unknown or the check failed). */
    latest: string | null;
    /** When the registry was last asked (ISO), '' when never. */
    checkedAt: string;
    newer: boolean;
    /** How rpf was installed (npm, pnpm, bun, yarn or unknown for a source checkout). */
    installer: string;
    /** The exact command `rpf update` runs ('' when the installer is unknown). */
    command: string;
    /** Why checks are off (RPF_NO_UPDATE_CHECK, the config switch), '' when on. */
    disabled: string;
}

/** rpf's update check and updater, injected so the server uses the CLI's own code and cache. */
export interface UpdateApi {
    /** The cached state (no network). */
    state(): UpdateState;
    /** Asks the registry now (Check for updates) and returns the new state. */
    check(): Promise<UpdateState>;
    /** Runs the update command, streaming its output lines; resolves with its exit code. */
    run(onLine: (line: string) => void): Promise<{ code: number }>;
}

/** A profile as Settings shows it: never a secret, only which secret fields are stored. */
export interface PublicProfile {
    name: string;
    default: boolean;
    instance: string;
    kind: string;
    user?: string;
    clientId?: string;
    scope?: string;
    redirectUri?: string;
    apiKeyHeader?: string;
    cert?: string;
    key?: string;
    ca?: string;
    /** Secret fields kept in the store (null: the store can't be read). */
    secrets: string[] | null;
    /** OAuth token state ('-' for kinds without tokens). */
    token: string;
    signIn: string;
    verifiedAt?: string;
    verifiedAs?: string;
}

/** The credential store's health (keyring, decryption), for the Instances banner. */
export interface StoreState {
    state: 'ok' | 'empty' | 'unavailable' | 'unreadable';
    file: string;
    keySource: string;
    message?: string;
}

/** What Settings sends to add or edit a profile; secrets are write-only (omitted = kept, '' = removed). */
export interface ProfileInput {
    name: string;
    instance: string;
    kind: string;
    user?: string;
    clientId?: string;
    scope?: string;
    redirectUri?: string;
    apiKeyHeader?: string;
    cert?: string;
    key?: string;
    ca?: string;
    secrets?: Record<string, string>;
    makeDefault?: boolean;
    verify?: boolean;
    replaces?: string;
}

/** rpf's profile functions, as `rpf auth` uses them (one copy of forge-core in the process). */
export interface ProfilesApi {
    kinds: string[];
    kindSecrets: Record<string, { required: string[]; optional: string[] }>;
    list(): { default: string; store: StoreState; profiles: PublicProfile[] };
    save(o: ProfileInput): Promise<{ profile: string; forge: Record<string, any> | null }>;
    setDefault(name: string): void;
    remove(name: string): Promise<{ revoked: boolean }>;
    verify(name: string): Promise<Record<string, any>>;
    logout(name: string): Promise<{ signedOut: boolean }>;
    loginStart(name: string, opts?: { openBrowser?: boolean }): Promise<{ id: string; url: string }>;
    loginWait(id: string): Promise<Record<string, any>>;
    loginPaste(id: string, value: string): void;
    loginCancel(id: string): void;
}
