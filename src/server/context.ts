import type { ForgeCore } from './core.ts';
import type { DevManager } from './dev.ts';
import type { BrowserManager } from './agent/browser.ts';
import type { McpManager } from './agent/mcp.ts';
import type { WriteGate } from './agent/write-gate.ts';
import type { PtyManager } from './pty.ts';
import type { Ledger } from './ledger.ts';
import type { FileWatchers } from './diffs.ts';
import type { PushManager } from './push.ts';
import type { SyncManager } from './sync.ts';
import type { EventBus } from './events.ts';
import type { SettingsStore } from './settings.ts';
import type { Store } from './store.ts';
import type { ClaudeProvider } from './claude/provider.ts';
import type { CreateManager } from './create.ts';
import type { Updater } from './updater.ts';
import type { ForgeHost } from './host.ts';

/** Everything a request handler needs: one instance per `rpf forge` run. */
export interface ForgeContext {
    core: ForgeCore;
    store: Store;
    settings: SettingsStore;
    bus: EventBus;
    /** Running chats: chat id → the run's abort controller (Stop). */
    runs: Map<string, AbortController>;
    /** HMAC secret for tool approval requests (persisted in the rpf home, owner-only; never leaves the server). */
    approvalSecret: string;
    /** FORGE_DEV_MOCK=1: the replay model connection is offered. */
    devMock: boolean;
    /** The projects' dev servers. */
    dev: DevManager;
    /** The projects' agent browsers (headless, with a live view). */
    browsers: BrowserManager;
    /** The projects' `rpf mcp` children. */
    mcp: McpManager;
    /** Parked writes from the agent's browser awaiting the user's answer. */
    writes: WriteGate;
    /** Terminal sessions (the user's shells, mirrors of the agent's commands). */
    ptys: PtyManager;
    /** The edit ledger (undo, diffs). */
    ledger: Ledger;
    /** File watchers per open project. */
    watch: FileWatchers;
    /** Status, check, plans and pushes. */
    push: PushManager;
    /** Behind the instance: the check and the re-pull. */
    sync: SyncManager;
    /** Sign-ins started from Settings › Instances that are still waiting (id → profile and URL). */
    logins: Map<string, { id: string; profile: string; url: string }>;
    /** The Claude provider (Agent SDK): status probe, turns, parked approvals. */
    claude: ClaudeProvider;
    /** The new-project wizard's runs (create + pull, pull, retry). */
    create: CreateManager;
    /** The in-app updater (the sidebar's update button, Settings › About): its schedule, install and restart. */
    updater: Updater;
    /** The built client folder; its parent holds THIRD_PARTY_NOTICES.txt (Settings › Open-source licenses). */
    appDir: string;
    /** Forge's own origin (http://127.0.0.1:<port>), known once listening; dev servers allow it to frame them. */
    origin(): string;
    /** Where Forge runs: a browser tab (`rpf forge`) or the desktop app (host.ts). */
    host: ForgeHost;
}
