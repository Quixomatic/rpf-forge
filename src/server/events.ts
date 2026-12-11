import { EventEmitter } from 'node:events';
import type { UpdaterState } from './core.ts';
import type { SubagentRecord } from './store.ts';

/**
 * The live event bus behind the one tRPC SSE subscription (design §1b): run state, approvals, chat list changes,
 * dev server state. Every event carries a monotonically increasing id so a reconnecting client can say where it
 * left off (tRPC's `lastEventId`); the last 500 are kept for replay.
 */

export type ForgeEvent =
    | { type: 'run'; projectId: string; chatId: string; state: 'running' | 'idle' | 'error'; error?: string }
    | { type: 'chats'; projectId: string }
    | { type: 'projects' }
    | { type: 'settings' }
    /** The updater: its new state on every change. */
    | { type: 'update'; state?: UpdaterState }
    | { type: 'create'; id: string; line?: string; state: string }
    /** Profiles changed; `login` reports how a sign-in started from Settings ended. */
    | { type: 'profiles'; login?: { id: string; ok: boolean; user?: string; error?: string } }
    /** The Claude provider's status changed (probe finished, plan limit reported). */
    | { type: 'claude' }
    | { type: 'terminals'; projectId: string }
    | { type: 'files'; projectId: string }
    /** The project's references changed (added, captured, described, removed). */
    | { type: 'refs'; projectId: string }
    | { type: 'push'; projectId: string; state: 'planned' | 'pushing' | 'done' }
    /** The project's behind check or pull changed state (sync.ts). */
    | { type: 'sync'; projectId: string }
    /** The agent browser. `openedBy`: the chat whose agent opens a page in it now. */
    | { type: 'agent'; projectId: string; running: boolean; headless?: boolean; openedBy?: string }
    /** A sub-agent's status record changed (the reference app's subagent.updated): `chatId` is the parent. */
    | { type: 'subagent'; projectId: string; chatId: string; subagent: SubagentRecord }
    | {
          type: 'browserWrite';
          projectId: string;
          chatId: string;
          id: string;
          state: 'pending' | 'approved' | 'declined';
      }
    | {
          type: 'dev';
          projectId: string;
          state: 'starting' | 'running' | 'stopped' | 'failed';
          url?: string;
          error?: string;
          /** Only the startup phase moved on (the Preview's loader): nothing else about the project changed. */
          phase?: boolean;
      };

export interface Stamped {
    id: number;
    at: string;
    event: ForgeEvent;
}

export class EventBus {
    private seq = 0;
    private backlog: Stamped[] = [];
    private emitter = new EventEmitter();

    constructor() {
        // One listener per open tab; don't warn at the default of 10.
        this.emitter.setMaxListeners(200);
    }

    /** Publishes an event to every subscriber. */
    emit(event: ForgeEvent): void {
        const s: Stamped = { id: ++this.seq, at: new Date().toISOString(), event };
        this.backlog.push(s);
        if (this.backlog.length > 500) this.backlog.shift();
        this.emitter.emit('event', s);
    }

    /**
     * Calls `fn` for every event published from now on (server-side reactions, e.g. a push plan going stale when files
     * change). Returns the unsubscribe function.
     */
    on(fn: (event: ForgeEvent) => void): () => void {
        const h = (s: Stamped) => fn(s.event);
        this.emitter.on('event', h);
        return () => this.emitter.off('event', h);
    }

    /**
     * Events as an async iterable, starting after `lastId` (replayed from the backlog), until `signal` aborts.
     * @param lastId the last event id the client saw (0 for none)
     * @param signal the subscription's abort signal
     */
    async *stream(lastId: number, signal?: AbortSignal): AsyncGenerator<Stamped> {
        const queue: Stamped[] = this.backlog.filter((s) => s.id > lastId);
        let wake: (() => void) | null = null;
        const on = (s: Stamped) => {
            queue.push(s);
            wake?.();
        };
        this.emitter.on('event', on);
        const abort = () => wake?.();
        signal?.addEventListener('abort', abort);
        try {
            while (!signal?.aborted) {
                while (queue.length) yield queue.shift()!;
                await new Promise<void>((r) => (wake = r));
                wake = null;
            }
        } finally {
            this.emitter.off('event', on);
            signal?.removeEventListener('abort', abort);
        }
    }
}
