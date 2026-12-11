import {
    SPEECH_STREAM_PATH,
    SPEECH_TRANSCRIBE_PATH,
    effectiveSpeechLanguage,
    encodeSpeechPcmRequest,
    type SpeechStatus,
    type SpeechStreamText,
} from '#src/shared/speech';
import { csrfToken } from '@/lib/utils';
import {
    VoiceEngineError,
    VoiceTranscriptionError,
    type PreparedTranscription,
    type VoiceErrorCode,
    type VoiceRecorder,
    type VoiceTranscriber,
} from './controller';
import { requestMicrophone } from './microphones';
import { openVoiceStream, voiceSocketUrl } from './stream';
import workletUrl from './pcm-worklet.ts?worker&url';

/**
 * The browser side of a recording: the microphone
 * through the capture worklet (pcm-worklet.ts) into either the live `/ws/voice` stream or, for models without a live
 * path, a buffer sent whole to `POST /api/voice/transcribe` when the recording ends. Everything stays on this machine:
 * the server is Forge's own local server.
 */

/** What a capture needs from its session. */
export interface BrowserVoiceInput {
    /** The device to record from ('' for System default). */
    getMicrophoneId: () => Promise<string>;
    /** The recording preferences of Settings › Voice that the client decides on. */
    getPreferences: () => { language: string; translateToEnglish: boolean; streaming: boolean };
    /** Voice input's status (the server's `voice.status`). */
    fetchStatus: () => Promise<SpeechStatus>;
    /**
     * The meter, 0…1, about 20 times a second.
     * @param level the level
     */
    onLevel: (level: number) => void;
    /** The 5-minute limit was reached. */
    onLimit: () => void;
    /**
     * Live text while streaming.
     * @param text committed and tentative text
     */
    onText: (text: SpeechStreamText) => void;
    /**
     * A failure while recording (the microphone, the stream).
     * @param message what the person reads
     * @param code its code
     */
    onError: (message: string, code: VoiceErrorCode) => void;
}

/**
 * Float32 blocks → one Float32Array.
 * @param blocks the blocks
 */
function joinBlocks(blocks: readonly Float32Array[]): Float32Array {
    const out = new Float32Array(blocks.reduce((n, b) => n + b.length, 0));
    let at = 0;
    for (const b of blocks) {
        out.set(b, at);
        at += b.length;
    }
    return out;
}

/**
 * Sends a whole recording to the one-shot route.
 * @param pcm 16 kHz mono Float32 samples
 * @param signal aborts the request
 * @returns the text
 */
async function transcribeOnce(pcm: Float32Array, signal: AbortSignal): Promise<string> {
    const body = encodeSpeechPcmRequest(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), {});
    const r = await fetch(SPEECH_TRANSCRIBE_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-forge-token': csrfToken() },
        body: body as BodyInit,
        signal,
    });
    const json = (await r.json().catch(() => ({}))) as { text?: string; message?: string; code?: string };
    if (json.code === 'engine' && json.message) throw new VoiceEngineError(json.message);
    if (!r.ok || typeof json.text !== 'string') throw new Error(json.message || 'Could not transcribe this recording.');
    return json.text;
}

/**
 * The recorder and transcriber of one session.
 * @param input the session's callbacks
 * @returns what VoiceController takes
 */
export function createBrowserVoice(input: BrowserVoiceInput): {
    recorder: VoiceRecorder;
    transcriber: VoiceTranscriber;
} {
    let media: MediaStream | undefined;
    let context: AudioContext | undefined;
    let node: AudioWorkletNode | undefined;
    let blocks: Float32Array[] = [];
    let feed: ((pcm: Float32Array) => void) | undefined;
    /** The recording the current transcription will read when it isn't streamed. */
    let box: { audio: Float32Array | null } = { audio: null };
    let stopped: { resolve: () => void; reject: (e: Error) => void } | undefined;
    let signal: AbortSignal | undefined;

    /** Closes the microphone and the audio graph. */
    const close = () => {
        node?.disconnect();
        node?.port.close();
        node = undefined;
        for (const track of media?.getTracks() ?? []) track.stop();
        media = undefined;
        void context?.close().catch(() => undefined);
        context = undefined;
        stopped?.resolve();
        stopped = undefined;
        blocks = [];
        feed = undefined;
        input.onLevel(0);
    };

    const recorder: VoiceRecorder = {
        prepare: async (abort) => {
            signal = abort;
            blocks = [];
            const deviceId = await input.getMicrophoneId();
            abort.throwIfAborted();
            const stream = await requestMicrophone(deviceId, abort);
            if (abort.aborted) {
                for (const track of stream.getTracks()) track.stop();
                abort.throwIfAborted();
            }
            media = stream;
            try {
                const ctx = new AudioContext();
                context = ctx;
                await ctx.audioWorklet.addModule(workletUrl);
                abort.throwIfAborted();
                const worklet = new AudioWorkletNode(ctx, 'forge-pcm-capture', { channelCount: 1 });
                node = worklet;
                worklet.port.onmessage = ({ data }: MessageEvent<Float32Array | number | 'stopped' | 'limit'>) => {
                    if (abort.aborted) return;
                    if (data === 'stopped') return void stopped?.resolve();
                    if (data === 'limit') return input.onLimit();
                    if (typeof data === 'number') return input.onLevel(data);
                    if (feed) feed(data);
                    else blocks.push(data);
                };
                worklet.onprocessorerror = () => {
                    stopped?.reject(new Error('Microphone processing failed.'));
                    input.onError('Microphone processing failed.', 'microphone-failed');
                };
                for (const track of stream.getTracks())
                    track.addEventListener(
                        'ended',
                        () => input.onError('The microphone disconnected.', 'microphone-disconnected'),
                        { once: true }
                    );
                ctx.createMediaStreamSource(stream).connect(worklet);
                // The worklet outputs silence; connecting it keeps the graph running without playing the mic back.
                worklet.connect(ctx.destination);
                await ctx.resume();
                abort.throwIfAborted();
            } catch (e) {
                close();
                throw e;
            }
        },
        record: () => {
            node?.port.postMessage('start');
        },
        stop: async () => {
            if (!node) return;
            if (signal?.aborted) return close();
            const drained = new Promise<void>((resolve, reject) => {
                stopped = { resolve, reject };
            });
            const timer = setTimeout(() => stopped?.reject(new Error('Microphone capture did not stop.')), 5_000);
            node.port.postMessage('stop');
            try {
                await drained;
                if (!feed) box.audio = joinBlocks(blocks);
            } finally {
                clearTimeout(timer);
                close();
            }
        },
        release: close,
    };

    const transcriber: VoiceTranscriber = {
        prepare: async (abort): Promise<PreparedTranscription> => {
            const status = await input.fetchStatus();
            abort.throwIfAborted();
            if (!status.enabled)
                throw new VoiceTranscriptionError(
                    'unavailable',
                    'Voice input is off. Turn it on in Settings › Voice.',
                    'settings'
                );
            if (!status.supported) throw new VoiceTranscriptionError('unavailable', status.reason, null);
            if (status.state === 'missing-model')
                throw new VoiceTranscriptionError(
                    'unavailable',
                    'The speech model isn’t installed. Download it in Settings › Voice.',
                    'settings'
                );
            const prefs = input.getPreferences();
            const language = effectiveSpeechLanguage(status, prefs.language);
            const oneShotLocale = status.supportsTranslation && prefs.translateToEnglish ? 'en' : language;
            const own = { audio: null as Float32Array | null };
            box = own;
            const transcribe = (s: AbortSignal) => {
                if (!own.audio?.length) return Promise.resolve('');
                return transcribeOnce(own.audio, s);
            };
            // A model that streams natively streams when Streaming is on; the rest preview by chunks.
            const live = status.supportsStreaming ? prefs.streaming : status.supportsBufferedStreaming;
            if (!live) return { locale: oneShotLocale, transcribe };
            const stream = openVoiceStream({
                url: voiceSocketUrl(SPEECH_STREAM_PATH),
                signal: abort,
                onText: input.onText,
                onError: (e) =>
                    input.onError(e.message, e instanceof VoiceEngineError ? 'engine-failed' : 'interrupted'),
            });
            feed = stream.feed;
            return {
                locale: status.supportsStreaming ? language : oneShotLocale,
                transcribe,
                streaming: { finish: () => stream.finish() },
            };
        },
    };

    return { recorder, transcriber };
}
