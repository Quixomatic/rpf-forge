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
    /** The rpf profile a workspace folder resolves to ('' when none). */
    profileFor?(dir: string): string;
    /** How to run `rpf mcp` for a project (the CLI's own entry, so the same tools and gates apply). */
    mcpCommand(): McpCommand;
    /** The bundled `react-portal` skill text (forge-core/guides), one source with the CLI skills and MCP resources. */
    agentGuide(): string;
}
