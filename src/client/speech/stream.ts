import {
    SPEECH_MAX_BYTES,
    SPEECH_STREAM_MAX_CHUNK_BYTES,
    type SpeechStreamEvent,
    type SpeechStreamText,
} from '#src/shared/speech';
import { VoiceEngineError } from './controller';

/**
 * The `/ws/voice` client (protocol in src/server/speech/stream.ts): `start`, then binary 16 kHz mono Float32 frames of at most 64,000 bytes, then `finish`. Only a small window of
 * frames is sent before the server answers (it answers each frame with an `update`), so audio piles up here, not in
 * the socket, and never more than 5 minutes of it. The final text comes back as `finished`.
 */

/** Frames sent and not yet answered. */
export const VOICE_STREAM_WINDOW = 2;
/** How long the server may stay silent while it owes an answer. */
export const VOICE_STREAM_RESPONSE_MS = 120_000;

/** The parts of a WebSocket the client uses (tests pass a fake). */
export interface VoiceSocket {
    send(data: string | ArrayBufferLike | ArrayBufferView): void;
    close(): void;
    addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
    addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}

/** A live recording's stream. */
export interface VoiceStream {
    /**
     * Queues audio (dropped after finish or a failure).
     * @param pcm 16 kHz mono Float32 samples
     */
    feed(pcm: Float32Array): void;
    /** Sends what's queued, then `finish`; resolves with the final text. */
    finish(): Promise<string>;
    /** Abandons the stream (no error is reported). */
    cancel(): void;
}

/**
 * The socket's URL on this page's server.
 * @param path the path (`/ws/voice`)
 */
export function voiceSocketUrl(path: string): string {
    return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${path}`;
}

/**
 * Opens a stream.
 * @param o.url the socket URL
 * @param o.signal aborts the stream (no error reported)
 * @param o.onText each update's text
 * @param o.onError a failure before or after finish was asked for
 * @param o.createSocket makes the socket (tests)
 * @param o.responseMs the response deadline (tests)
 */
export function openVoiceStream(o: {
    url: string;
    signal: AbortSignal;
    onText: (text: SpeechStreamText) => void;
    onError: (error: Error) => void;
    createSocket?: (url: string) => VoiceSocket;
    responseMs?: number;
}): VoiceStream {
    o.signal.throwIfAborted();
    const socket: VoiceSocket = (o.createSocket ?? ((url) => new WebSocket(url) as unknown as VoiceSocket))(o.url);
    const responseMs = o.responseMs ?? VOICE_STREAM_RESPONSE_MS;
    let resolveFinal!: (text: string) => void;
    let rejectFinal!: (error: Error) => void;
    const final = new Promise<string>((resolve, reject) => {
        resolveFinal = resolve;
        rejectFinal = reject;
    });
    // A failure can come before anyone awaits the final text.
    final.catch(() => undefined);
    let queue: Uint8Array[] = [];
    let queued = 0;
    const inFlight: number[] = [];
    let inFlightBytes = 0;
    let ready = false;
    let finishing = false;
    let finishSent = false;
    let closed = false;
    let revision = -1;
    let deadline: ReturnType<typeof setTimeout> | undefined;

    /**
     * Ends the stream with an error.
     * @param error the error
     * @param notify whether to report it (not for cancel)
     */
    const fail = (error: Error, notify = true) => {
        if (closed) return;
        closed = true;
        if (deadline) clearTimeout(deadline);
        o.signal.removeEventListener('abort', cancel);
        queue = [];
        queued = 0;
        rejectFinal(error);
        socket.close();
        if (notify) o.onError(error);
    };
    /** Waits for the server's next answer, failing when it takes too long. */
    const arm = () => {
        if (deadline) clearTimeout(deadline);
        deadline = setTimeout(() => fail(new Error('Live transcription stopped responding.')), responseMs);
    };
    /** Cancels without reporting. */
    function cancel() {
        fail(new Error('Voice transcription was cancelled.'), false);
    }
    /** Sends frames while the window has room, then `finish` once everything was answered. */
    const pump = () => {
        if (!ready || closed || finishSent) return;
        while (inFlight.length < VOICE_STREAM_WINDOW && queue.length) {
            const frame = queue.shift()!;
            queued -= frame.byteLength;
            inFlight.push(frame.byteLength);
            inFlightBytes += frame.byteLength;
            socket.send(frame);
            arm();
        }
        if (finishing && !queue.length && !inFlight.length) {
            finishSent = true;
            socket.send(JSON.stringify({ type: 'finish' }));
            arm();
        }
    };

    socket.addEventListener('open', () => {
        if (!closed) socket.send(JSON.stringify({ type: 'start' }));
    });
    socket.addEventListener('message', (event) => {
        if (closed) return;
        let message: SpeechStreamEvent;
        try {
            message = JSON.parse(String(event.data)) as SpeechStreamEvent;
        } catch {
            return fail(new Error('Invalid speech stream response.'));
        }
        if (message.type === 'ready') {
            if (ready) return fail(new Error('Unexpected speech stream response.'));
            ready = true;
            if (deadline) clearTimeout(deadline);
            return pump();
        }
        if (message.type === 'update') {
            if (!inFlight.length || message.revision < revision)
                return fail(new Error('Unexpected speech stream response.'));
            revision = message.revision;
            inFlightBytes -= inFlight.shift()!;
            if (deadline) clearTimeout(deadline);
            if (message.text) o.onText(message.text);
            pump();
            if (inFlight.length) arm();
            return;
        }
        if (message.type === 'finished') {
            if (!finishSent) return fail(new Error('Unexpected speech stream response.'));
            closed = true;
            if (deadline) clearTimeout(deadline);
            o.signal.removeEventListener('abort', cancel);
            resolveFinal(message.text);
            socket.close();
            return;
        }
        if (message.type === 'error')
            return fail(message.code === 'engine' ? new VoiceEngineError(message.message) : new Error(message.message));
        fail(new Error('Unexpected speech stream response.'));
    });
    socket.addEventListener('close', () => fail(new Error('The voice connection closed. Please record again.')));
    socket.addEventListener('error', () => fail(new Error('Could not connect to live transcription.')));
    o.signal.addEventListener('abort', cancel, { once: true });
    // The server answers `ready` once the model is loaded.
    arm();

    return {
        feed: (pcm) => {
            if (closed || finishing) return;
            const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
            if (queued + inFlightBytes + bytes.byteLength > SPEECH_MAX_BYTES)
                return fail(new Error('Voice recordings are limited to five minutes.'));
            // Top up the last queued frame first, so frames stay near one second.
            let at = 0;
            while (at < bytes.byteLength) {
                const tail = queue[queue.length - 1];
                const room = tail ? SPEECH_STREAM_MAX_CHUNK_BYTES - tail.byteLength : 0;
                if (tail && room > 0) {
                    const take = Math.min(room, bytes.byteLength - at);
                    const merged = new Uint8Array(tail.byteLength + take);
                    merged.set(tail);
                    merged.set(bytes.subarray(at, at + take), tail.byteLength);
                    queue[queue.length - 1] = merged;
                    queued += take;
                    at += take;
                    continue;
                }
                const frame = bytes.slice(at, at + SPEECH_STREAM_MAX_CHUNK_BYTES);
                queue.push(frame);
                queued += frame.byteLength;
                at += frame.byteLength;
            }
            try {
                pump();
            } catch {
                fail(new Error('Could not send microphone audio.'));
            }
        },
        finish: () => {
            finishing = true;
            try {
                pump();
            } catch {
                fail(new Error('Could not finish live transcription.'));
            }
            return final;
        },
        cancel,
    };
}
