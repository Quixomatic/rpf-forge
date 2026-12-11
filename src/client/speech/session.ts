import * as React from 'react';
import type { SpeechStreamText } from '#src/shared/speech';
import {
    IDLE_VOICE_STATE,
    VoiceController,
    voiceBlocksSubmission,
    type VoiceErrorCode,
    type VoiceRecorder,
    type VoiceState,
    type VoiceTranscriber,
} from './controller';

/**
 * The shared dictation session. There is one microphone and one destination (Forge's local server), so every composer
 * shares one session. A recording belongs to the draft that started it, not to whichever composer is on screen: it
 * stops when its composer shows another draft or goes away. Every holder retains the session; the last one to let go
 * disposes it.
 */

/** Where a recording's text goes. */
export interface VoiceTarget {
    /** Whose draft: `composer:<project>:<chat>`. */
    ownerKey: string;
    /** Names the target in the global indicator. */
    label: string | null;
    /** Brings the target back on screen (the indicator's label button). */
    open: (() => void) | null;
    /** The draft now, or null when it is gone. */
    readDraft: () => { text: string; selection: { start: number; end: number } } | null;
    /**
     * Puts the final text in.
     * @param text the whole new text
     * @param selection the cursor after it
     */
    commitDraft: (text: string, selection: { start: number; end: number }) => void;
}

/** What every view of the session shows. */
export interface VoiceSnapshot {
    state: VoiceState;
    target: VoiceTarget | null;
    /** When the current recording started (every view shows the same elapsed time). */
    recordingStartedAt: number | null;
}

/** What changes many times a second: the level and the live text. */
export interface VoiceActivity {
    level: number;
    preview: SpeechStreamText | null;
}

/** The callbacks a platform reports through. */
export interface VoicePlatformHooks {
    onLevel: (level: number) => void;
    onLimit: () => void;
    onText: (text: SpeechStreamText) => void;
    onError: (message: string, code: VoiceErrorCode) => void;
}

/** Makes the recorder and transcriber (capture.ts in the app, fakes in tests). */
export type VoicePlatformFactory = (hooks: VoicePlatformHooks) => {
    recorder: VoiceRecorder;
    transcriber: VoiceTranscriber;
};

const SILENT: VoiceActivity = { level: 0, preview: null };
const IDLE_SNAPSHOT: VoiceSnapshot = {
    state: IDLE_VOICE_STATE,
    target: null,
    recordingStartedAt: null,
};

/** The shared session. */
export class VoiceSession {
    private readonly controller: VoiceController;
    private target: VoiceTarget | null = null;
    private pending: { ownerKey: string; submit: () => void; committed: boolean } | null = null;
    private snapshot: VoiceSnapshot = IDLE_SNAPSHOT;
    private activity: VoiceActivity = SILENT;
    private readonly listeners = new Set<() => void>();
    private readonly activityListeners = new Set<() => void>();
    private disposed = false;

    /**
     * @param createPlatform makes the recorder and transcriber
     */
    constructor(createPlatform: VoicePlatformFactory) {
        const platform = createPlatform({
            onLevel: (level) => this.publishActivity({ ...this.activity, level }),
            onLimit: () => {
                if (this.controller.current.phase === 'recording') void this.controller.stop();
            },
            onText: (text) => {
                if (!this.disposed) this.publishActivity({ ...this.activity, preview: text });
            },
            onError: (message, code) => {
                if (!this.disposed) this.controller.interrupt(message, code);
            },
        });
        this.controller = new VoiceController({
            recorder: platform.recorder,
            getTranscriber: () => platform.transcriber,
            readDraft: () => {
                const draft = this.target?.readDraft();
                return this.target && draft ? { ownerKey: this.target.ownerKey, ...draft } : null;
            },
            commitDraft: (text, selection) => {
                this.target?.commitDraft(text, selection);
                if (this.pending && this.pending.ownerKey === this.target?.ownerKey) this.pending.committed = true;
            },
            onStateChange: (state) => {
                if (this.disposed) return;
                const recordingStartedAt =
                    state.phase === 'recording' ? (this.snapshot.recordingStartedAt ?? Date.now()) : null;
                this.publish({ ...this.snapshot, state, recordingStartedAt });
                if (state.phase !== 'recording' && state.phase !== 'transcribing') this.publishActivity(SILENT);
                if (state.phase === 'error') this.pending = null;
                if (state.phase === 'idle' && this.pending) {
                    const pending = this.pending;
                    this.pending = null;
                    if (pending.committed) pending.submit();
                }
            },
        });
    }

    /** The controller's state. */
    get state(): VoiceState {
        return this.controller.current;
    }

    /** The target recording now (or last), if any. */
    get ownerKey(): string | null {
        return this.target?.ownerKey ?? null;
    }

    readonly subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => void this.listeners.delete(listener);
    };

    readonly getSnapshot = (): VoiceSnapshot => this.snapshot;

    readonly subscribeActivity = (listener: () => void): (() => void) => {
        this.activityListeners.add(listener);
        return () => void this.activityListeners.delete(listener);
    };

    readonly getActivity = (): VoiceActivity => this.activity;

    /**
     * Starts recording into a target; does nothing while another target's dictation runs (one microphone).
     * @param target the target
     */
    start(target: VoiceTarget): Promise<void> {
        if (this.disposed) return Promise.resolve();
        if (voiceBlocksSubmission(this.controller.current) && this.target?.ownerKey !== target.ownerKey)
            return Promise.resolve();
        this.pending = null;
        this.target = target;
        this.publishActivity(SILENT);
        this.publish({ ...this.snapshot, target });
        return this.controller.start();
    }

    /**
     * A newly mounted editor of the recording's target takes it over (so its commit and queued Send see it).
     * @param target the target
     */
    adopt(target: VoiceTarget): void {
        if (this.disposed || this.target?.ownerKey !== target.ownerKey) return;
        this.target = target;
        this.publish({ ...this.snapshot, target });
    }

    /**
     * Send while dictating: finishes the recording and sends once its text is in the draft.
     * @param ownerKey the draft's owner
     * @param submit sends
     * @returns false when there is no dictation of that draft to wait for
     */
    queueSubmission(ownerKey: string, submit: () => void): boolean {
        if (
            this.disposed ||
            this.target?.ownerKey !== ownerKey ||
            !voiceBlocksSubmission(this.controller.current) ||
            this.pending
        )
            return false;
        this.pending = { ownerKey, submit, committed: false };
        if (this.controller.current.phase === 'recording') void this.controller.stop();
        return true;
    }

    /** Finishes the recording. */
    stop(): Promise<void> {
        return this.controller.stop();
    }

    /** Cancels (or dismisses an error). */
    cancel(): void {
        this.pending = null;
        this.controller.cancel();
    }

    /**
     * The editor of `ownerKey` shows another draft or went away: its recording stops.
     * @param ownerKey the owner it showed
     */
    ownerChanged(ownerKey: string): void {
        if (this.target?.ownerKey !== ownerKey) return;
        this.pending = null;
        if (this.controller.current.phase !== 'idle') this.controller.cancel();
    }

    /** Lets go of everything. */
    dispose(): void {
        this.disposed = true;
        this.pending = null;
        this.controller.dispose();
        this.listeners.clear();
        this.activityListeners.clear();
    }

    /**
     * Publishes a snapshot.
     * @param snapshot the snapshot
     */
    private publish(snapshot: VoiceSnapshot): void {
        this.snapshot = snapshot;
        for (const listener of [...this.listeners]) listener();
    }

    /**
     * Publishes activity (skipped when nothing changed).
     * @param activity the activity
     */
    private publishActivity(activity: VoiceActivity): void {
        if (activity.level === this.activity.level && activity.preview === this.activity.preview) return;
        this.activity = activity;
        for (const listener of [...this.activityListeners]) listener();
    }
}

/* ---------------- The registry: one session, retained by its holders ---------------- */

let shared: { session: VoiceSession; holders: number } | null = null;
const registryListeners = new Set<() => void>();

/**
 * Holds the shared session (creating it on first hold).
 * @param createPlatform makes the session's recorder and transcriber
 * @returns lets go (the last holder disposes the session)
 */
export function retainVoiceSession(createPlatform: VoicePlatformFactory): () => void {
    if (!shared) shared = { session: new VoiceSession(createPlatform), holders: 0 };
    const held = shared;
    held.holders += 1;
    for (const listener of [...registryListeners]) listener();
    let released = false;
    return () => {
        if (released) return;
        released = true;
        held.holders -= 1;
        if (held.holders > 0 || shared !== held) return;
        shared = null;
        held.session.dispose();
        for (const listener of [...registryListeners]) listener();
    };
}

/** The shared session, if anyone holds it. */
export function currentVoiceSession(): VoiceSession | null {
    return shared?.session ?? null;
}

/**
 * Subscribes to the session coming and going.
 * @param listener called on each change
 */
function subscribeRegistry(listener: () => void): () => void {
    registryListeners.add(listener);
    return () => void registryListeners.delete(listener);
}

/**
 * Holds the shared session while mounted.
 * @param createPlatform makes the recorder and transcriber
 * @returns the session (null until held)
 */
export function useRetainedVoiceSession(createPlatform: VoicePlatformFactory): VoiceSession | null {
    React.useEffect(() => retainVoiceSession(createPlatform), [createPlatform]);
    return React.useSyncExternalStore(subscribeRegistry, currentVoiceSession);
}

const noSubscription = () => () => undefined;

/**
 * The session's snapshot.
 * @param session the session
 */
export function useVoiceSnapshot(session: VoiceSession | null): VoiceSnapshot {
    return React.useSyncExternalStore(session?.subscribe ?? noSubscription, () =>
        session ? session.getSnapshot() : IDLE_SNAPSHOT
    );
}

/**
 * The level and live text, read only by the view that owns the recording (it changes many times a second).
 * @param session the session
 * @param ownerKey the view's owner (null: don't read)
 */
export function useVoiceActivity(session: VoiceSession | null, ownerKey: string | null): VoiceActivity {
    const owns = React.useSyncExternalStore(
        session?.subscribe ?? noSubscription,
        () => !!session && ownerKey !== null && session.ownerKey === ownerKey
    );
    return React.useSyncExternalStore(owns && session ? session.subscribeActivity : noSubscription, () =>
        owns && session ? session.getActivity() : SILENT
    );
}

/* ---------------- Which owners are on screen (the global indicator shows the others) ---------------- */

const presented = new Map<string, number>();
const presentationListeners = new Set<() => void>();

/**
 * Marks an owner as on screen.
 * @param ownerKey the owner
 * @returns unmarks it
 */
export function presentVoiceOwner(ownerKey: string): () => void {
    presented.set(ownerKey, (presented.get(ownerKey) ?? 0) + 1);
    for (const listener of [...presentationListeners]) listener();
    return () => {
        const n = (presented.get(ownerKey) ?? 1) - 1;
        if (n > 0) presented.set(ownerKey, n);
        else presented.delete(ownerKey);
        for (const listener of [...presentationListeners]) listener();
    };
}

/**
 * Whether an owner is on screen.
 * @param ownerKey the owner
 */
export function useVoiceOwnerPresented(ownerKey: string | null): boolean {
    return React.useSyncExternalStore(
        (listener) => {
            presentationListeners.add(listener);
            return () => void presentationListeners.delete(listener);
        },
        () => ownerKey !== null && presented.has(ownerKey)
    );
}
