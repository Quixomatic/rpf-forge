import type { ForgeCore } from './core.ts';
import type { EventBus } from './events.ts';
import type { SettingsStore } from './settings.ts';
import type { Store } from './store.ts';

/** Everything a request handler needs: one instance per `rpf forge` run. */
export interface ForgeContext {
    core: ForgeCore;
    store: Store;
    settings: SettingsStore;
    bus: EventBus;
    /** Running chats: chat id → the run's abort controller (Stop). */
    runs: Map<string, AbortController>;
    /** HMAC secret for tool approval requests (per run, never leaves the server). */
    approvalSecret: string;
    /** FORGE_DEV_MOCK=1: the replay model connection is offered. */
    devMock: boolean;
}
