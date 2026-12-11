/**
 * One dictation's life: preparing (the transcriber
 * and the microphone), recording (up to 5 minutes), transcribing (the stream's final text, or the whole recording in
 * one request), then the text goes into the draft at the cursor, or the controller lands in `error` with a code the
 * UI labels. Submission waits while a dictation runs (voiceBlocksSubmission). The controller knows nothing about the
 * browser: the recorder and the transcriber are given (capture.ts), so it is unit tested with fakes.
 */

/** The longest recording, in seconds (5 minutes everywhere). */
export const VOICE_RECORDING_LIMIT_SECONDS = 5 * 60;

/** Where a dictation is. */
export type VoicePhase = 'idle' | 'preparing' | 'recording' | 'transcribing' | 'error';

/** Which known failure an error is, so the UI labels it without reading the text. */
export type VoiceErrorCode =
    | 'microphone-blocked'
    | 'draft-unavailable'
    | 'already-recording'
    | 'unavailable'
    | 'still-transcribing'
    | 'language-unsupported'
    | 'start-failed'
    | 'interrupted'
    | 'finish-failed'
    | 'transcription-failed'
    | 'engine-failed'
    | 'draft-changed'
    | 'no-speech'
    | 'microphone-failed'
    | 'microphone-disconnected';

/** The controller's state. `errorAction`: what the error pill offers (record again, or open Settings › Voice). */
export interface VoiceState {
    phase: VoicePhase;
    error: string | null;
    errorAction: 'retry' | 'settings' | null;
    errorCode?: VoiceErrorCode;
}

/** The resting state. */
export const IDLE_VOICE_STATE: VoiceState = { phase: 'idle', error: null, errorAction: null };

/**
 * Whether a dictation is under way (Send then waits for its text).
 * @param state the state
 */
export function voiceBlocksSubmission(state: VoiceState): boolean {
    return state.phase === 'preparing' || state.phase === 'recording' || state.phase === 'transcribing';
}

/** A draft as the dictation sees it: whose it is, its text and the selection the text goes into. */
export interface VoiceDraft {
    ownerKey: string;
    text: string;
    selection: { start: number; end: number };
}

/** The microphone side (capture.ts). */
export interface VoiceRecorder {
    /**
     * Opens the microphone and the capture graph.
     * @param signal aborts the opening
     */
    prepare(signal: AbortSignal): Promise<void>;
    /**
     * Starts capturing; the recorder reports the limit itself (its `onLimit`).
     * @param limitSeconds the limit
     */
    record(limitSeconds: number): void;
    /** Stops capturing and drains what's buffered. */
    stop(): Promise<void>;
    /** Closes the microphone without waiting (cancel, errors). */
    release(): void;
}

/** A transcription ready for one recording. */
export interface PreparedTranscription {
    /** The language the text will be in (`auto` when the model detects it), for the spacing rules. */
    locale: string;
    /** Present when audio streams while recording: its final text replaces `transcribe`. */
    streaming?: { finish(): Promise<string> };
    /**
     * Transcribes the whole recording in one request (no streaming).
     * @param signal aborts it
     */
    transcribe(signal: AbortSignal): Promise<string>;
}

/** Prepares a transcription (status check, socket). */
export interface VoiceTranscriber {
    /**
     * @param signal aborts the preparation and, later, the stream
     */
    prepare(signal: AbortSignal): Promise<PreparedTranscription>;
}

/** An error with a code from the transcriber (`unavailable` from the status check, `cancelled`). */
export class VoiceTranscriptionError extends Error {
    /**
     * @param code the code
     * @param message what the person reads
     * @param action what the error pill offers
     */
    constructor(
        readonly code: 'unavailable' | 'preparation-failed' | 'transcription-failed' | 'cancelled',
        message: string,
        readonly action: 'retry' | 'settings' | null = 'retry'
    ) {
        super(message);
    }
}

/** The speech engine died or couldn't load. Its message says what to do, so it is shown in full. */
export class VoiceEngineError extends Error {}

/** What the controller is given. */
export interface VoiceControllerDeps {
    recorder: VoiceRecorder;
    /** The transcriber, or null when voice input can't run here. */
    getTranscriber: () => VoiceTranscriber | null;
    /** The draft now, or null when it is gone. */
    readDraft: () => VoiceDraft | null;
    /**
     * Puts the new text into the draft.
     * @param text the whole new text
     * @param selection the cursor after the inserted words
     */
    commitDraft: (text: string, selection: { start: number; end: number }) => void;
    /**
     * Each state change.
     * @param state the state
     */
    onStateChange: (state: VoiceState) => void;
}

/** Languages written without spaces between words: no spaces are added around the inserted text. */
const NO_WORD_SPACES = new Set(['ja', 'zh', 'cmn', 'yue', 'th', 'lo', 'km', 'my']);

/**
 * Where a position in the old text lands in the new text under one alignment of the change: the shared start and end
 * are found (the start first, or the end first), and a position inside the changed middle moves to the end of the
 * change.
 * @param before the text when recording started
 * @param after the text now
 * @param position the position in `before`
 * @param endFirst match the shared end before the shared start
 */
function alignPosition(before: string, after: string, position: number, endFirst: boolean): number {
    const shortest = Math.min(before.length, after.length);
    let head = 0;
    let tail = 0;
    const same = (i: number) => before[before.length - 1 - i] === after[after.length - 1 - i];
    if (endFirst) while (tail < shortest && same(tail)) tail += 1;
    while (head < shortest - tail && before[head] === after[head]) head += 1;
    if (!endFirst) while (tail < shortest - head && same(tail)) tail += 1;
    if (position < head) return position;
    if (position >= before.length - tail) return position + after.length - before.length;
    return after.length - tail;
}

/**
 * Where a position in the old text lands in the new text, when the person edited the draft while recording. Repeated
 * text makes the edit's place ambiguous, so both alignments are tried and the later position wins: the transcript
 * always goes after what they added, never before it.
 * @param before the text when recording started
 * @param after the text now
 * @param position the position in `before`
 */
export function mapDraftPosition(before: string, after: string, position: number): number {
    return Math.max(alignPosition(before, after, position, false), alignPosition(before, after, position, true));
}

/**
 * Where the transcript goes and the draft it makes: into the selection the
 * draft had when recording started, or, when the person edited the draft meanwhile, right after where that
 * selection moved to (their edit is never replaced). Spaces are added where the words would otherwise run into their
 * neighbors.
 * @param captured the draft when recording started
 * @param current the draft now (null: gone)
 * @param transcript the final text
 * @param locale the text's language (`auto` when unknown)
 * @returns the new draft, `stale` when the draft is another one now, `empty` when nothing was said
 */
export function resolveTranscriptCommit(
    captured: VoiceDraft,
    current: VoiceDraft | null,
    transcript: string,
    locale: string
): { kind: 'commit'; text: string; selection: { start: number; end: number } } | { kind: 'stale' } | { kind: 'empty' } {
    if (!current || current.ownerKey !== captured.ownerKey) return { kind: 'stale' };
    const words = transcript.trim();
    if (!words) return { kind: 'empty' };
    const text = current.text;
    const unchanged = text === captured.text;
    const end = unchanged ? captured.selection.end : mapDraftPosition(captured.text, text, captured.selection.end);
    const start = unchanged ? captured.selection.start : end;
    let insert = words;
    const language = locale.split(/[-_]/)[0]!.toLowerCase();
    if (start === end && !NO_WORD_SPACES.has(language)) {
        const left = text.slice(0, start);
        const right = text.slice(end);
        const leftWord = /[\p{L}\p{N}.,!?;:)\]}'"]$/u.test(left);
        const rightWord = /^[\p{L}\p{N}([{'"]/u.test(right);
        if (leftWord && /^[\p{L}\p{N}]/u.test(insert)) insert = ` ${insert}`;
        if (rightWord && /[\p{L}\p{N}.,!?;:]$/u.test(insert)) insert = `${insert} `;
    }
    const next = text.slice(0, start) + insert + text.slice(end);
    const cursor = start + insert.length;
    return { kind: 'commit', text: next, selection: { start: cursor, end: cursor } };
}

/** The one microphone: a second controller can't record while one holds it. */
let micHolder: object | null = null;
/** One transcription request at a time (the server runs one operation at a time too). */
let transcribing: Promise<unknown> | null = null;

/**
 * Runs a transcription step, refusing a second one while one runs.
 * @param step the step
 */
async function oneAtATime<T>(step: () => Promise<T>): Promise<T> {
    if (transcribing) throw new Error('voice-busy');
    const p = step();
    transcribing = p;
    try {
        return await p;
    } finally {
        if (transcribing === p) transcribing = null;
    }
}

/** Resets the module's locks (tests). */
export function resetVoiceLocksForTests(): void {
    micHolder = null;
    transcribing = null;
}

/**
 * Whether an error is the browser's "permission denied".
 * @param e the error
 */
function deniedMicrophone(e: unknown): boolean {
    return (e as { name?: string })?.name === 'NotAllowedError';
}

/** A dictation controller (one per session). */
export class VoiceController {
    private state: VoiceState = IDLE_VOICE_STATE;
    /** Bumped by every cancel: late completions of an older attempt see they are stale. */
    private attempt = 0;
    private holding = false;
    private abort: AbortController | null = null;
    private transcription: PreparedTranscription | null = null;
    private captured: VoiceDraft | null = null;
    private finishing = false;
    private recorderOpen = false;
    /** A recording whose one-shot transcription failed: Retry transcribes it again without recording. */
    private retry: { ownerKey: string; transcription: PreparedTranscription } | null = null;

    /**
     * @param deps the recorder, transcriber, draft access and state listener
     */
    constructor(private readonly deps: VoiceControllerDeps) {}

    /** The current state. */
    get current(): VoiceState {
        return this.state;
    }

    /** Starts a dictation into the draft readDraft returns (from idle or error). */
    async start(): Promise<void> {
        if (this.state.phase !== 'idle' && this.state.phase !== 'error') return;
        const draft = this.deps.readDraft();
        if (!draft) return this.fail('This draft is no longer available.', 'retry', 'draft-unavailable');
        const attempt = ++this.attempt;
        // Dismissing an error left by an earlier attempt: its resources go first.
        this.release();
        this.set({ phase: 'preparing', error: null, errorAction: null });
        try {
            if (micHolder && micHolder !== this)
                return this.fail('Another voice recording is already active.', 'retry', 'already-recording');
            micHolder = this;
            this.holding = true;
            const abort = new AbortController();
            this.abort = abort;
            if (this.retry && this.retry.ownerKey !== draft.ownerKey) this.retry = null;
            if (this.retry) {
                this.transcription = this.retry.transcription;
                this.captured = draft;
                this.retry = null;
                await this.finish(true);
                return;
            }
            const transcriber = this.deps.getTranscriber();
            if (!transcriber) return this.fail('Voice transcription is not available.', null, 'unavailable');
            try {
                this.transcription = await oneAtATime(() => transcriber.prepare(abort.signal));
            } catch (e) {
                if (attempt === this.attempt) this.failPreparation(e);
                return;
            }
            if (attempt !== this.attempt) return;
            this.recorderOpen = true;
            await this.deps.recorder.prepare(abort.signal);
            if (attempt !== this.attempt) return;
            const captured = this.deps.readDraft();
            if (!captured || captured.ownerKey !== draft.ownerKey)
                return this.fail('This draft is no longer available.', 'retry', 'draft-unavailable');
            this.captured = captured;
            this.deps.recorder.record(VOICE_RECORDING_LIMIT_SECONDS);
            this.set({ phase: 'recording', error: null, errorAction: null });
        } catch (e) {
            if (attempt === this.attempt)
                this.fail(
                    deniedMicrophone(e)
                        ? 'Microphone access is required for voice input. Allow access in your system settings and try again.'
                        : 'Could not start voice recording.',
                    'retry',
                    deniedMicrophone(e) ? 'microphone-blocked' : 'start-failed'
                );
        } finally {
            // A failed start lets go of the microphone (a cancelled one already did, in cancel()).
            if (attempt === this.attempt && this.state.phase === 'error' && !this.finishing) this.release();
        }
    }

    /** Finishes the recording: its text goes into the draft. */
    stop(): Promise<void> {
        if (this.state.phase !== 'recording') return Promise.resolve();
        return this.finish(false);
    }

    /** Cancels whatever runs (or dismisses an error); nothing goes into the draft. */
    cancel(): void {
        if (this.state.phase === 'idle') return;
        if (this.state.phase === 'error') this.retry = null;
        this.attempt += 1;
        this.abort?.abort();
        this.set(IDLE_VOICE_STATE);
        this.release();
    }

    /**
     * Ends a recording that can't go on (the microphone failed or disconnected, the stream broke).
     * @param message what the person reads
     * @param code its code
     */
    interrupt(message = 'Voice recording was interrupted.', code: VoiceErrorCode = 'interrupted'): void {
        if (this.state.phase !== 'recording' && this.state.phase !== 'preparing') return;
        this.attempt += 1;
        this.abort?.abort();
        this.fail(message, 'retry', code);
        this.release();
    }

    /** Lets go of everything (the session is disposed). */
    dispose(): void {
        this.retry = null;
        this.cancel();
    }

    /**
     * Stops capturing and turns the recording into text in the draft.
     * @param stopped the recorder is already stopped (a retry: nothing was recorded this time)
     */
    private async finish(stopped: boolean): Promise<void> {
        if (this.finishing) return;
        this.finishing = true;
        const attempt = this.attempt;
        this.set({ phase: 'transcribing', error: null, errorAction: null });
        try {
            if (!stopped) await this.deps.recorder.stop();
            if (attempt !== this.attempt) return;
            const transcription = this.transcription;
            const captured = this.captured;
            const signal = this.abort?.signal;
            if (!transcription || !captured || !signal)
                return this.fail('Could not finish voice recording.', 'retry', 'finish-failed');
            let text: string;
            try {
                text = await oneAtATime(() =>
                    transcription.streaming ? transcription.streaming.finish() : transcription.transcribe(signal)
                );
            } catch (e) {
                if (attempt !== this.attempt) return;
                if (!transcription.streaming) this.retry = { ownerKey: captured.ownerKey, transcription };
                return this.fail(
                    e instanceof Error && e.message === 'voice-busy'
                        ? 'Voice transcription is still finishing. Try again shortly.'
                        : e instanceof Error && e.message
                          ? e.message
                          : 'Could not transcribe this recording.',
                    'retry',
                    e instanceof VoiceEngineError
                        ? 'engine-failed'
                        : e instanceof Error && e.message === 'voice-busy'
                          ? 'still-transcribing'
                          : 'transcription-failed'
                );
            }
            if (attempt !== this.attempt) return;
            const result = resolveTranscriptCommit(captured, this.deps.readDraft(), text, transcription.locale);
            if (result.kind === 'stale')
                return this.fail(
                    'The draft changed while voice input was running. The transcript was not added.',
                    'retry',
                    'draft-changed'
                );
            if (result.kind === 'empty') return this.fail('No speech was detected.', 'retry', 'no-speech');
            this.deps.commitDraft(result.text, result.selection);
            this.set(IDLE_VOICE_STATE);
        } catch {
            if (attempt === this.attempt) this.fail('Could not finish voice recording.', 'retry', 'finish-failed');
        } finally {
            this.finishing = false;
            this.release();
        }
    }

    /**
     * Maps a preparation failure to its error.
     * @param e the failure
     */
    private failPreparation(e: unknown): void {
        if (e instanceof Error && e.message === 'voice-busy')
            return this.fail(
                'Voice transcription is still finishing. Try again shortly.',
                'retry',
                'still-transcribing'
            );
        if (e instanceof VoiceTranscriptionError)
            return this.fail(e.message, e.action, e.code === 'unavailable' ? 'unavailable' : 'start-failed');
        this.fail('Could not prepare voice transcription.', 'retry', 'start-failed');
    }

    /** Closes the microphone, the stream and the lock (the retry recording stays). */
    private release(): void {
        this.abort?.abort();
        this.abort = null;
        if (this.recorderOpen) {
            this.recorderOpen = false;
            this.deps.recorder.release();
        }
        this.transcription = null;
        this.captured = null;
        if (this.holding) {
            this.holding = false;
            if (micHolder === this) micHolder = null;
        }
    }

    /**
     * Enters the error state.
     * @param error the message
     * @param errorAction what the pill offers
     * @param errorCode its code
     */
    private fail(error: string, errorAction: VoiceState['errorAction'], errorCode: VoiceErrorCode): void {
        this.set({ phase: 'error', error, errorAction, errorCode });
    }

    /**
     * Publishes a state.
     * @param state the state
     */
    private set(state: VoiceState): void {
        this.state = state;
        this.deps.onStateChange(state);
    }
}
