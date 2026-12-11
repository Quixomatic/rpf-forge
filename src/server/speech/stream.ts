import type { RawData, WebSocket } from 'ws';
import {
    SPEECH_MAX_OPTIONS_BYTES,
    SPEECH_STREAM_MAX_CHUNK_BYTES,
    SpeechStreamCommand,
    type SpeechStreamEvent,
} from '#src/shared/speech.ts';
import { SpeechEngineError, type SpeechStream } from './service.ts';

/** A recording client sends audio continuously: 15 s of silence on the socket (nothing unanswered) means it's gone. */
export const SPEECH_SOCKET_IDLE_MS = 15_000;
/** No socket stays open longer than this. */
export const SPEECH_SOCKET_MAX_MS = 10 * 60_000;

/** What the socket needs: a way to start a stream from the `start` command. */
export interface SpeechSocketHandler {
    /**
     * Opens the recording.
     * @param command the `start` command (options the client sent)
     */
    startStream(command: Extract<SpeechStreamCommand, { type: 'start' }>): Promise<SpeechStream>;
    log?: (line: string) => void;
}

/** Timing overrides (tests). */
export interface SpeechSocketTiming {
    idleMs?: number;
    maxMs?: number;
}

/**
 * Runs one `/ws/voice` socket: one socket, one recording. The client sends `start` (JSON), binary PCM
 * frames of at most 64,000 bytes, then `finish`; the server answers `ready`, an `update` per frame, then `finished`
 * with the final text, or `error` (and closes with 1008). Frames are handled and answered in arrival order.
 * @param socket the accepted socket
 * @param handler starts the stream
 * @param timing idle and hard limits
 * @returns resolves when the socket is closed and the stream released
 */
export function runSpeechSocket(
    socket: WebSocket,
    handler: SpeechSocketHandler,
    timing: SpeechSocketTiming = {}
): Promise<void> {
    const idleMs = timing.idleMs ?? SPEECH_SOCKET_IDLE_MS;
    const maxMs = timing.maxMs ?? SPEECH_SOCKET_MAX_MS;
    let stream: SpeechStream | undefined;
    let starting = false;
    let ended = false;
    let unanswered = 0;
    let chain: Promise<void> = Promise.resolve();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    /**
     * Sends an event if the socket is still open.
     * @param event the event
     */
    const send = (event: SpeechStreamEvent) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
    };
    /**
     * Ends the socket with an error event.
     * @param message what the client shows
     * @param code set for an engine failure
     */
    const fail = (message: string, code?: 'engine') => {
        if (ended) return;
        ended = true;
        send({ type: 'error', message, ...(code ? { code } : {}) });
        socket.close(1008, 'Speech stream ended');
    };
    /** Re-arms the idle check: silence only counts while every frame has been answered. */
    const armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
            if (unanswered === 0) socket.terminate();
            else armIdle();
        }, idleMs);
    };
    const hardTimer = setTimeout(() => socket.terminate(), maxMs);
    /**
     * Handles one frame.
     * @param data the frame
     * @param isBinary whether it is audio
     */
    const receive = async (data: RawData, isBinary: boolean) => {
        if (ended) return;
        const bytes = Array.isArray(data)
            ? Buffer.concat(data)
            : data instanceof ArrayBuffer
              ? Buffer.from(data)
              : (data as Buffer);
        try {
            if (!isBinary) {
                if (bytes.byteLength > SPEECH_MAX_OPTIONS_BYTES) return fail('Invalid speech stream command.');
                const parsed = SpeechStreamCommand.safeParse(safeJson(bytes.toString('utf8')));
                if (!parsed.success) return fail('Invalid speech stream command.');
                const command = parsed.data;
                if (command.type === 'start') {
                    if (stream || starting) return fail('Speech stream already started.');
                    starting = true;
                    stream = await handler.startStream(command);
                    // The client left while the model loaded.
                    if (ended) return void (await stream.close());
                    send({ type: 'ready' });
                    return;
                }
                if (!stream) return fail('Start speech transcription before finishing.');
                const text = await stream.finish();
                ended = true;
                send({ type: 'finished', text });
                socket.close(1000);
                return;
            }
            if (bytes.byteLength > SPEECH_STREAM_MAX_CHUNK_BYTES) return fail('Speech audio chunk is too large.');
            if (!stream) return fail('Start speech transcription before sending audio.');
            const update = await stream.feed(bytes);
            send({ type: 'update', ...update });
        } catch (e) {
            handler.log?.(`voice: live transcription failed (${(e as Error)?.message ?? e})`);
            // An engine failure says what to do about it; the rest is for the log.
            if (e instanceof SpeechEngineError) fail(e.message, 'engine');
            else fail('Live transcription failed. Please try recording again.');
        }
    };
    socket.on('message', (data, isBinary) => {
        unanswered += 1;
        armIdle();
        chain = chain.then(() =>
            receive(data, isBinary).finally(() => {
                unanswered -= 1;
                armIdle();
            })
        );
    });
    armIdle();
    return new Promise<void>((resolve) => {
        socket.once('close', () => {
            ended = true;
            clearTimeout(hardTimer);
            if (idleTimer) clearTimeout(idleTimer);
            // Wait for the frame in progress, then let go of the stream (a no-op after finish).
            void chain
                .then(() => stream?.close())
                .catch(() => undefined)
                .finally(resolve);
        });
    });
}

/**
 * JSON.parse that returns undefined instead of throwing.
 * @param text the text
 */
function safeJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}
