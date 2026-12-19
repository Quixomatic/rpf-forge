/**
 * What the Forge server needs from rpf, injected by `rpf forge` (packages/rpforge/src/commands/forge.ts).
 *
 * Why injection and not imports: the server is prebuilt into rpf's assets/forge-app/server.mjs with its own
 * third-party code (Hono, tRPC, the AI SDK) bundled in, so rpf's dependency list doesn't grow. forge-core is already
 * bundled into rpf's cli.mjs; importing it here too would ship a second copy with its own module state (token caches,
 * profile reads). The CLI hands over the few functions the server calls instead, so there is one copy of each.
 */

import type { ReleaseNotes } from '@quixomatic/rpf-core/update/release-notes.ts';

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
    /** The app's sys_id (`global` for plain Global): what the wizard matches, since global apps share a scope. */
    appId?: string;
    /** The app's display label ("HR Portal · Global app", "Global (no application)"). */
    appLabel?: string;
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
            /** Startup progress (rpf-core dev/phase.ts): the Preview's loader says what the boot waits for. */
            onPhase?: (p: import('@quixomatic/rpf-core/dev/phase.ts').DevPhase) => void;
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
        /**
         * `rpf status --quick` (.plans/forge-repull.md): is the workspace behind its instance? One metadata read:
         * behind / ahead counts, the changed records (who, when, localEdit) and collisions.
         */
        behind?(dir: string): Promise<Record<string, any>>;
        /**
         * The re-pull of an existing workspace (`rpf pull`); `check: true` is its dry run (`rpf pull --check`), `git: true`
         * fast-forwards the workspace's git branch from its upstream instead (`rpf pull --git`).
         */
        pull?(dir: string, args: { check?: boolean; git?: boolean }): Promise<Record<string, any>>;
        /** The workspace's git branch against its upstream after a fetch (rpf-core git-sync.ts; no instance call). */
        git?(dir: string): Promise<Record<string, any>>;
    };
    /** The rpf profile a workspace folder resolves to ('' when none). */
    profileFor?(dir: string): string;
    /**
     * Whether the workspace's instance is production, by the instance's own verdict (React Portal's `dev/status`).
     * Resolves null when it can't say (no profile, an older React Portal, offline). The approval policy never lets a
     * production write run without a card, and treats null as production.
     */
    instanceProduction?(dir: string): Promise<boolean | null>;
    /** Settings › Instances: rpf's profiles, credential store and sign-in (rpforge/src/commands/forge-profiles.ts). */
    profiles?: ProfilesApi;
    /** About and updates: rpf's update check and `rpf update` (forge-core/update, rpforge/src/commands/update.ts). */
    update?: UpdateApi;
    /** The new-project wizard (rpforge/src/commands/forge-create.ts): rpf init's and rpf pull's steps. */
    create?: CreateApi;
    /** How to run `rpf mcp` for a project (the CLI's own entry, so the same tools and gates apply). */
    mcpCommand(): McpCommand;
    /** The bundled `react-portal` skill text (forge-core/guides), one source with the CLI skills and MCP resources. */
    agentGuide(): string;
    /**
     * rpf's orientation for a project folder (forge-core orient with surface 'forge', the same function as `rpf orient`
     * and the MCP's `orientation`): the system prompt's layer 2. Never rejects for an unreachable instance (the text
     * says so); resolves '' when orientation isn't available, and the prompt falls back to the short guide.
     */
    orientation?(dir: string): Promise<string>;
    /** rpf's bundled skills folder (the composer's `$` menu); undefined when this install has none. */
    skillsDir?(): string | undefined;
    /**
     * What the plan checks need beyond the file (forge-core plans-check planContext, the same as `rpf plan check`):
     * the pattern ids find_pattern knows (null when the instance's patterns can't be read) and the reference ids in
     * references/index.json. Never rejects for an unreachable instance.
     */
    planContext?(dir: string): Promise<{ patternIds: string[] | null; referenceIds: string[] }>;
    /**
     * Captures a page into references/ with rpf's capture browser (forge-core refs/capture.ts, the same function as
     * `rpf refs capture` and the MCP's ref_capture). `instance: true` uses the workspace profile's UI session.
     * Resolves the saved reference entry; rejects with a readable message (and a `code`).
     */
    captureReference?(
        dir: string,
        input: {
            url: string;
            widths?: number[];
            modes?: ('light' | 'dark')[];
            instance?: boolean;
            id?: string;
            title?: string;
        }
    ): Promise<Record<string, any>>;
    /**
     * ref_compare for the Compare tab (forge-core compare/compare.ts, the same function as `rpf refs compare` and the
     * MCP's ref_compare): the reference against a route of the project's dev page, in a page of the agent browser
     * Forge runs (`attach`). Resolves the saved result (`.forge/compare/<id>/result.json`); rejects with a readable
     * message and a `code` (not_found, bad_region, no dev server…).
     */
    compareReference?(
        dir: string,
        input: {
            ref: string;
            route?: string;
            width?: number;
            mode?: 'light' | 'dark';
            kind?: 'all' | 'source' | 'styles' | 'pixels';
            region?: string;
            file?: string;
        },
        o: { attach?: string }
    ): Promise<Record<string, any>>;
    /** The reuse report of a workspace (forge-core reuse.ts, the same as `rpf reuse` and the MCP's reuse_report). */
    reuseReport?(dir: string): Promise<Record<string, any>>;
    /**
     * A preview annotation's screenshot (forge-core annotations/shot.ts, the same as the MCP's annotation_read): the
     * picked spot of a saved annotation, rendered again in a page of the agent browser Forge runs (`attach`) and
     * cropped; `shot.png` and the model's `shot.webp` are saved beside it. Resolves null when nothing picked is on
     * screen; rejects when the dev server isn't running.
     */
    annotationShot?(
        dir: string,
        id: string,
        o: { attach?: string }
    ): Promise<{
        annotation: Record<string, any>;
        image: { data: string; mimeType: string; width: number; height: number };
        path: string;
    } | null>;
}

/** The local extras the wizard offers (rpf init's "Also write"). */
export interface CreateExtras {
    prettierrc: boolean;
    gitignore: boolean;
    readme: boolean;
    skills: boolean;
    git: boolean;
}

/**
 * The new-project wizard's instance side (design §3.2), the same functions `rpf init` and `rpf pull` use. Errors carry
 * a `code` (no_profile, forge_mcp_disabled, forbidden, incompatible, helper_missing, no_apps, bad_answers,
 * folder_not_empty, …). Only `create` writes to the instance, and only the approved plan.
 */
export interface CreateApi {
    preflight(profile: string): Promise<Record<string, any>>;
    updateSets(profile: string, appId: string): Promise<any[]>;
    portals(profile: string): Promise<any[]>;
    portal(profile: string, ref: string): Promise<Record<string, any>>;
    themes(profile: string): Promise<any[]>;
    layouts(profile: string): Promise<any[]>;
    slugAvailable(profile: string, slug: string): Promise<Record<string, any>>;
    /** A brand color's theme tokens and the contrast pairs below target (local). */
    brandTheme(theme: Record<string, any>): Promise<{ tokens?: Record<string, any>; contrast: string[] }>;
    /** Whether a folder is empty or new, and whether its parent is inside a git repository. */
    defaults(folder: string): { empty: boolean; inRepo: boolean };
    slugFromName(name: string): string;
    /** The dry run: plan, hash, counts, the update set plan, local steps. Writes nothing. */
    plan(
        profile: string,
        answers: Record<string, any>,
        o: { folder: string; extras: CreateExtras }
    ): Promise<Record<string, any>>;
    /** Runs the approved plan, then pulls; a failed pull comes back as `pullError` (the draft exists). */
    create(
        profile: string,
        answers: Record<string, any>,
        o: { folder: string; extras: CreateExtras; planHash: string; requestId?: string },
        step: (line: string) => void
    ): Promise<Record<string, any>>;
    /** Pulls an existing portal into an empty folder (the Pull start; Retry pull). */
    pull(
        profile: string,
        o: { portal: string; folder: string; updateSet: string; extras: CreateExtras; retry?: boolean },
        step: (line: string) => void
    ): Promise<Record<string, any>>;
    /** The active components of an application (the Component start's picker): uniqueId, name, kind. */
    components(profile: string, appId: string): Promise<any[]>;
    /**
     * The Component start: a component workspace in an empty folder, with the
     * picked components pulled and an optional new one scaffolded; `updateSet` is a set's sys_id or `{ create }`.
     */
    componentWorkspace(
        profile: string,
        o: {
            app: string;
            components: string[];
            newComponent?: { id: string; kind: string } | null;
            folder: string;
            updateSet: string | { create: string };
            extras: CreateExtras;
            /** The workspace's component namespace (required for global applications and plain Global). */
            namespace?: string;
        },
        step: (line: string) => void
    ): Promise<Record<string, any>>;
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

/**
 * How the last out-of-process update ended, as the helper recorded it (forge-core/src/update/update-job.ts); the
 * relaunched Forge shows it to the page once.
 */
export interface UpdateOutcome {
    id: string;
    /** `done` once the helper finished; anything else means it is still running. */
    phase: string;
    ok: boolean;
    from: string;
    target: string;
    /** Why it failed ('' on success). */
    error: string;
    /** npm's log of the run, when it named one. */
    npmLog: string;
    /** Other rpf processes from the install that still ran at install time. */
    others: string[];
    /** The installer's last output lines. */
    tail: string[];
    /** The helper's log file. */
    logFile: string;
    finishedAt: string;
}

/** rpf's update check and updater, injected so the server uses the CLI's own code and cache. */
export interface UpdateApi {
    /** The cached state (no network). */
    state(): UpdateState;
    /**
     * Asks the registry and returns the new state. With `maxAgeMs`, a cache answer younger than that is used instead,
     * so Forge's periodic checks and the CLI's daily notice share one registry call.
     * @throws when the registry can't be reached (the attempt is still cached)
     */
    check(o?: { maxAgeMs?: number }): Promise<UpdateState>;
    /**
     * Before the update: releases what this process holds in the install folder (esbuild's service) and returns
     * notes for the server log (other rpf processes still running from it).
     */
    prepare?(): Promise<string[]>;
    /**
     * The update itself, after the reference app's quitAndInstall: writes the update job, starts the detached helper
     * and makes Forge exit shortly after (so this call's answer still goes out). The helper installs once Forge is
     * gone and starts it again on the same port. Absent when this process can't update itself (set by `rpf forge`).
     * @returns the job's id, the version it installs and the helper's log file
     * @throws before anything stops when the job can't be started (no newer version known, helper missing, an update
     *   already running)
     */
    quitAndInstall?(): Promise<{ id: string; target: string; log: string }>;
    /** The last update's outcome (null when none, or when it is old). */
    lastResult?(): UpdateOutcome | null;
    /** Forgets the last update's outcome (the page showed it). */
    clearResult?(id: string): void;
    /**
     * What changed in an offered version and the versions before it, from the packages' public CHANGELOGs. Slow or
     * offline, it answers with no notes; it never throws.
     */
    releaseNotes?(version: string): Promise<ReleaseNotes[]>;
}

/** Where the in-app updater is (the sidebar's update button and Settings › About). */
export type UpdaterStatus = 'disabled' | 'idle' | 'checking' | 'up-to-date' | 'available' | 'updating' | 'error';

/** The updater's state, pushed to every tab as an `update` event whenever it changes. */
export interface UpdaterState extends UpdateState {
    status: UpdaterStatus;
    /** False when checks are off (an opt-out, or rpf runs from a source checkout). */
    enabled: boolean;
    /** Why the last step failed, or why updates are unavailable ('' when neither). */
    message: string;
    /** Which step failed, when one did. */
    errorContext: 'check' | 'install' | null;
    /** The installer's last output lines, after a failed update. */
    log: string[];
    /** The last update's outcome, until the page has shown it (dismissUpdate). */
    lastUpdate: UpdateOutcome | null;
    /** The offered version's notes and those of the versions before it; [] until they arrive, or when offline. */
    releaseNotes: ReleaseNotes[];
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
    /**
     * Whether an instance has the browser sign-in's client (React Portal's built-in one unless a client id is
     * given), asked before saving. Optional: an older rpf without it skips the check.
     */
    checkOAuthClient?(o: { instance: string; clientId?: string; redirectUri?: string }): Promise<{
        state: 'ok' | 'missing_client' | 'bad_redirect' | 'unknown';
        builtIn: boolean;
        message: string;
    }>;
}
