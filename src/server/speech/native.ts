import { spawn, type ChildProcess } from 'node:child_process';
import type { SpeechStreamText } from '#src/shared/speech.ts';
import { createSpeechAudio } from './audio.ts';

/**
 * The speech engine's worker process: transcribe-cpp runs in a child of this binary started as
 * Node (`ELECTRON_RUN_AS_NODE=1`, an IPC channel with advanced serialization), never in the server itself, so the
 * native runtime only loads while voice is on and an inference crash takes down only the worker. The child's code is
 * inlined below (`-e`): no separate worker file ships, and no other executable runs.
 *
 * The runtime itself isn't a dependency of this package: it lives in the desktop app, which passes its folder (the one
 * whose `node_modules` holds `transcribe-cpp`) in the environment (index.ts RUNTIME_ENV).
 *
 * Messages: `load`, `begin`, `feed`, `finish`, `reset`, `transcribe`; one at a time. Stopping sends SIGKILL, because
 * native teardown during inference crashes; the next request loads the model again.
 */

/**
 * The worker died, or couldn't load the engine's libraries (its exit code or the loader's error is the message): for
 * the log. The service turns it into what the person reads.
 */
export class SpeechWorkerError extends Error {
    /** @param message the raw failure */
    constructor(message: string) {
        super(message);
        this.name = 'SpeechWorkerError';
    }
}

/** The IPC reply tag. */
const REPLY = 'forge-speech-reply';

// The worker's main code. `loadSpeechModule` comes from LOADER below.
const ENTRY = `
const createSpeechAudio = ${createSpeechAudio.toString()};
const REPLY = ${JSON.stringify(REPLY)};
let speech, model, vadModel, vad, session, stream, audio, options;
let nativeStreaming, useVad, scored, revision, texts, heardAudio;
const warnVad = () => console.warn('Silero silence filtering unavailable; keeping the raw recording and using bounded chunks.');
const resetAsr = () => {
    if (stream) stream.reset();
    if (session) session.dispose();
    stream = session = undefined;
};
const newAudio = (filterSilence) => createSpeechAudio({
    frameSamples: 512, filterSilence, nativeStreaming,
    longForm: model.supports('long_form'), maxAudioMs: model.capabilities.maxAudioMs,
});
const openAsr = async () => {
    if (nativeStreaming) {
        session = model.createSession();
        stream = await session.stream(options);
    }
};
const begin = async (message, live) => {
    resetAsr();
    options = message.options;
    nativeStreaming = live && model.capabilities.supportsStreaming;
    texts = [];
    scored = revision = 0;
    heardAudio = false;
    // Silero runs when silence filtering is on, and always for models that can neither stream nor take long audio.
    useVad = Boolean(message.vadPath) && (message.filterSilence || (!nativeStreaming && !model.supports('long_form')));
    if (useVad) {
        try {
            if (!vadModel) {
                vadModel = await speech.TranscribeModel.load(message.vadPath, { backend: 'cpu' });
                if (vadModel.vadInfo.sampleRate !== 16000 || vadModel.vadInfo.frameSamples !== 512)
                    throw new Error('Unsupported Silero model frames.');
                vad = vadModel.createVadSession({ nThreads: 1 });
            }
            await vad.streamReset();
        } catch {
            vad?.dispose();
            vadModel?.dispose();
            vad = vadModel = undefined;
            useVad = false;
            warnVad();
        }
    }
    audio = newAudio(useVad && message.filterSilence);
    await openAsr();
};
const transcribe = async (pcm) => {
    try {
        texts.push((await model.transcribe(pcm, options)).text);
    } catch (error) {
        const name = error?.constructor?.name;
        if ((name !== 'OutputTruncated' && name !== 'InputTooLong') || pcm.length <= 4000) throw error;
        // Too long for the model: halves, until a piece fits.
        const middle = Math.floor(pcm.length / 2);
        await transcribe(pcm.subarray(0, middle));
        await transcribe(pcm.subarray(middle));
    }
};
const decode = async (final) => {
    let preview = null;
    for (const pcm of audio.take(final)) {
        if (!pcm.length) continue;
        heardAudio = true;
        if (nativeStreaming) {
            const update = await stream.feed(pcm);
            if (update.committedChanged || update.tentativeChanged) {
                const text = stream.text;
                preview = { committed: text.committed, tentative: text.tentative };
            }
        } else {
            await transcribe(pcm);
            preview = { committed: texts.join(' ').trim(), tentative: '' };
        }
    }
    return preview;
};
const feed = async (pcm, final = false) => {
    if (pcm) audio.append(pcm);
    try {
        if (useVad) {
            if (pcm) {
                const result = await vad.streamFeed(pcm);
                audio.score(result.firstFrame, result.probs);
                if (result.firstFrame + result.probs.length !== Math.floor(audio.samples() / 512))
                    throw new Error('Incomplete Silero frames.');
            }
            if (final) {
                const result = await vad.streamFlush();
                audio.score(result.firstFrame, result.probs);
                if (result.firstFrame + result.probs.length !== Math.ceil(audio.samples() / 512))
                    throw new Error('Incomplete Silero tail.');
            }
        } else {
            const count = final ? Math.ceil(audio.samples() / 512) : Math.floor(audio.samples() / 512);
            audio.score(scored, new Array(count - scored).fill(1));
            scored = count;
        }
    } catch {
        // Silero failed mid-recording: start over on the raw audio (including what it held back). Model errors
        // aren't caught here.
        const raw = audio.audio();
        useVad = false;
        warnVad();
        resetAsr();
        texts = [];
        heardAudio = false;
        audio = newAudio(false);
        audio.append(raw);
        scored = final ? Math.ceil(raw.length / 512) : Math.floor(raw.length / 512);
        audio.score(0, new Array(scored).fill(1));
        await openAsr();
    }
    return await decode(final);
};
process.on('message', async (message) => {
    try {
        if (message.kind === 'load') {
            speech = await loadSpeechModule();
            const gpu = message.acceleration.startsWith('gpu:');
            const device = gpu
                ? speech.getAvailableBackends().find((item) =>
                      (item.deviceType === 'gpu' || item.deviceType === 'igpu') &&
                      JSON.stringify([item.kind, item.deviceId ?? item.name]) === message.acceleration.slice(4))
                : undefined;
            if (gpu && !device) throw new Error('The selected speech GPU is unavailable.');
            model = await speech.TranscribeModel.load(message.path, device ? { device } : { backend: message.acceleration });
            process.send({ type: REPLY, ok: true, backend: model.backend,
                languages: model.capabilities.languages,
                supportsStreaming: model.capabilities.supportsStreaming,
                supportsLongForm: model.supports('long_form'),
                supportsTranslation: model.capabilities.supportsTranslate,
                supportsVocabulary: model.supports('vocabulary') });
        } else if (message.kind === 'begin') {
            await begin(message, true);
            process.send({ type: REPLY, ok: true });
        } else if (message.kind === 'feed') {
            const preview = await feed(message.pcm);
            process.send({ type: REPLY, ok: true, revision: ++revision, preview });
        } else if (message.kind === 'finish') {
            await feed(undefined, true);
            if (nativeStreaming && heardAudio) await stream.finalize();
            const text = nativeStreaming ? (heardAudio ? stream.text.full : '') : texts.join(' ').trim();
            resetAsr();
            audio = undefined;
            process.send({ type: REPLY, ok: true, text });
        } else if (message.kind === 'reset') {
            resetAsr();
            if (vad) await vad.streamReset();
            audio = undefined;
            process.send({ type: REPLY, ok: true });
        } else if (message.kind === 'transcribe') {
            await begin(message, false);
            await feed(message.pcm, true);
            const text = texts.join(' ').trim();
            audio = undefined;
            process.send({ type: REPLY, ok: true, text });
        }
    } catch (error) {
        // The libraries load with the first model: a failure before they are ready is the engine's, not the model's.
        const engine = message.kind === 'load' && speech?.backendState?.() !== 'ready';
        process.send({ type: REPLY, ok: false, engine, error: error instanceof Error ? error.stack ?? error.message : String(error) });
    }
});
// Exit teardown under in-flight native inference crashes: end without it when the server lets go.
process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));
`;

// transcribe-cpp exports only an import entry; its disk entry is loaded with require so Electron's archive support
// reaches it and its native dependencies. In Electron, koffi opens the library outside the archive-aware file system,
// so TRANSCRIBE_LIBRARY points at the unpacked copy (<archive>.asar.unpacked).
const LOADER = `
const { createRequire } = await import('node:module');
const { dirname, join } = await import('node:path');
const loadSpeechModule = async () => {
    const packagePath = join(process.argv[1], 'node_modules', 'transcribe-cpp', 'package.json');
    const speech = createRequire(packagePath)(join(dirname(packagePath), 'dist', 'index.js'));
    if (process.versions.electron && !process.env.TRANSCRIBE_LIBRARY) {
        const directory = speech.artifactDir();
        const unpacked = directory.replace(/\\.asar([\\\\/])/g, '.asar.unpacked$1');
        if (unpacked !== directory)
            process.env.TRANSCRIBE_LIBRARY = join(unpacked, process.platform === 'win32' ? 'transcribe.dll'
                : process.platform === 'darwin' ? 'libtranscribe.dylib' : 'libtranscribe.so');
    }
    return speech;
};
`;

// The short discovery run: the GPUs the engine can place a model on.
const DISCOVERY = `
const { getAvailableBackends } = await loadSpeechModule();
process.send(getAvailableBackends()
    .filter((device) => device.deviceType === 'gpu' || device.deviceType === 'igpu')
    .map((device) => ({ id: JSON.stringify([device.kind, device.deviceId ?? device.name]), name: device.description || device.name })));
`;

/** The executable the worker runs on: this binary (Electron as Node, or Node); Bun can't host it, so Node then. */
export function speechWorkerExecutable(): string {
    return process.versions.bun ? 'node' : process.execPath;
}

/**
 * The worker's command-line arguments: an ES module evaluated from the command line, then the runtime's folder.
 * @param mode `discover` (list GPUs) or `model` (the engine)
 * @param runtime the folder whose `node_modules` holds `transcribe-cpp`
 * @throws without a runtime (the service refuses before it gets here)
 */
export function speechWorkerArgs(mode: 'discover' | 'model', runtime: string | undefined): string[] {
    if (!runtime) throw new Error('This Forge has no speech engine.');
    return ['--input-type=module', '-e', LOADER + (mode === 'discover' ? DISCOVERY : ENTRY), runtime];
}

/**
 * Lists the GPUs the engine can use (a short worker run, 10 s at most).
 * @param o the runtime's folder and the worker's executable
 * @returns `{ id, name }` per GPU (`gpu:<id>` is the acceleration setting)
 */
export async function listNativeSpeechGpuDevices(
    o: Pick<NativeSpeechWorkerOptions, 'runtime' | 'executable'>
): Promise<{ id: string; name: string }[]> {
    const child = spawn(o.executable ?? speechWorkerExecutable(), speechWorkerArgs('discover', o.runtime), {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        windowsHide: true,
    });
    return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error('Speech device discovery timed out.'));
        }, 10_000);
        child.on('message', (devices: unknown) => {
            if (
                Array.isArray(devices) &&
                devices.every(
                    (d: unknown) =>
                        typeof d === 'object' &&
                        d !== null &&
                        typeof (d as { id?: unknown }).id === 'string' &&
                        typeof (d as { name?: unknown }).name === 'string'
                )
            ) {
                clearTimeout(timer);
                resolve(devices);
                child.kill();
            }
        });
        child.once('error', (error) => {
            clearTimeout(timer);
            child.kill();
            reject(error);
        });
        child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`Speech device discovery exited (${code}).`));
        });
    });
}

/** The engine options of one recording (transcribe-cpp's). */
export interface NativeSpeechOptions {
    readonly timestamps: 'none';
    readonly task?: 'translate';
    readonly targetLanguage?: 'en';
    readonly language?: string;
    readonly vocabulary?: readonly string[];
}

/** A worker reply. */
interface Reply {
    readonly type: typeof REPLY;
    readonly ok: boolean;
    readonly text?: string;
    readonly error?: string;
    /** The failure is the engine's libraries not loading. */
    readonly engine?: boolean;
    readonly supportsStreaming?: boolean;
    readonly supportsLongForm?: boolean;
    readonly supportsTranslation?: boolean;
    readonly supportsVocabulary?: boolean;
    readonly backend?: string;
    readonly languages?: unknown;
    readonly revision?: number;
    readonly preview?: SpeechStreamText | null;
}

/** A loaded model in its worker. */
export interface LoadedSpeechModel {
    /** The backend it landed on (`cpu`, `vulkan`, `metal`…). */
    readonly backend: string;
    readonly languages: string[];
    readonly supportsStreaming: boolean;
    readonly supportsLongForm: boolean;
    readonly supportsTranslation: boolean;
    readonly supportsVocabulary: boolean;
    /** Starts a recording. */
    begin(options: NativeSpeechOptions, filterSilence: boolean, vadPath?: string): Promise<void>;
    /** Feeds audio; the text when it changed (null otherwise). */
    feed(pcm: Float32Array): Promise<{ revision: number; text: SpeechStreamText | null }>;
    /** Ends the recording; the final text. */
    finish(): Promise<string>;
    /** Drops the recording (waits up to 1 s for a request in flight). */
    reset(): Promise<void>;
    /** Transcribes a whole recording at once. */
    transcribe(
        pcm: Float32Array,
        options: NativeSpeechOptions,
        filterSilence: boolean,
        vadPath?: string
    ): Promise<{ text: string }>;
    /** Kills the worker. */
    dispose(): Promise<void>;
}

/** How to start a worker (tests swap the spawn for a fake worker). */
export interface NativeSpeechWorkerOptions {
    /** The folder whose `node_modules` holds the speech engine (the desktop app's). */
    runtime?: string;
    /** The executable (default: speechWorkerExecutable()). */
    executable?: string;
    /** Starts the child (default: node's spawn of the inlined worker). */
    spawnWorker?: (acceleration: string) => ChildProcess;
}

/**
 * Loads a model in a worker. `auto` retries on the CPU when GPU setup fails.
 * @param path the model file
 * @param signal kills the worker when aborted
 * @param acceleration `auto`, `cpu` or `gpu:<id>`
 * @param o worker options
 */
export async function loadNativeSpeechModel(
    path: string,
    signal: AbortSignal,
    acceleration = 'auto',
    o: NativeSpeechWorkerOptions = {}
): Promise<LoadedSpeechModel> {
    try {
        return await loadNativeSpeechModelOnce(path, signal, acceleration, o);
    } catch (error) {
        if (acceleration !== 'auto' || signal.aborted) throw error;
        return await loadNativeSpeechModelOnce(path, signal, 'cpu', o);
    }
}

/**
 * A promise with its settle functions.
 * @returns the promise, resolve and reject
 */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: Error) => void } {
    let resolve!: (v: T) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<T>((a, b) => {
        resolve = a;
        reject = b;
    });
    return { promise, resolve, reject };
}

/**
 * Starts one worker and loads the model in it.
 * @param path the model file
 * @param signal kills the worker when aborted
 * @param acceleration `auto`, `cpu` or `gpu:<id>`
 * @param o worker options
 */
async function loadNativeSpeechModelOnce(
    path: string,
    signal: AbortSignal,
    acceleration: string,
    o: NativeSpeechWorkerOptions
): Promise<LoadedSpeechModel> {
    signal.throwIfAborted();
    const child = o.spawnWorker
        ? o.spawnWorker(acceleration)
        : spawn(o.executable ?? speechWorkerExecutable(), speechWorkerArgs('model', o.runtime), {
              stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
              serialization: 'advanced',
              env: {
                  ...process.env,
                  ELECTRON_RUN_AS_NODE: '1',
                  // Registering backends can initialize GPU drivers even when the model goes on the CPU.
                  ...(acceleration === 'cpu' ? { TRANSCRIBE_BACKENDS: 'cpu' } : {}),
              },
              windowsHide: true,
          });
    /** Why the worker takes no more requests (the first reason stays). */
    let ended: Error | undefined;
    let pending: ReturnType<typeof deferred<Reply>> | undefined;
    const exited = deferred<void>();
    /**
     * Fails the request in flight and refuses further ones.
     * @param error why
     */
    const fail = (error: Error) => {
        ended ??= error;
        pending?.reject(ended);
        pending = undefined;
    };
    child.on('error', (error) => {
        fail(new SpeechWorkerError(`Speech process failed to start: ${error.message}`));
        exited.resolve();
    });
    child.on('exit', (code, exitSignal) => {
        fail(new SpeechWorkerError(`Speech process exited (${exitSignal ?? code}).`));
        signal.removeEventListener('abort', stop);
        exited.resolve();
    });
    child.on('message', (message: unknown) => {
        if (typeof message !== 'object' || message === null || (message as { type?: unknown }).type !== REPLY) return;
        const reply = message as Reply;
        const request = pending;
        pending = undefined;
        if (reply.ok) request?.resolve(reply);
        else {
            const text = reply.error ?? 'Native speech failed.';
            request?.reject(reply.engine ? new SpeechWorkerError(text) : new Error(text));
        }
    });
    /** Kills the worker. Never native dispose while inference may run: the OS cleans up the process. */
    function stop() {
        fail(new Error('Speech process stopped.'));
        child.kill('SIGKILL');
    }
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    /**
     * Sends one request and waits for its reply.
     * @param message the request
     */
    const send = (message: object): Promise<Reply> => {
        if (ended) return Promise.reject(ended);
        if (pending) return Promise.reject(new Error('Speech process is busy.'));
        const request = deferred<Reply>();
        pending = request;
        child.send(message, (error) => {
            // The channel is gone, so the worker is too: on Windows the write can fail before the exit is reported.
            if (error) fail(new SpeechWorkerError(`Speech process took no request: ${error.message}`));
        });
        return request.promise;
    };
    /** Kills the worker and waits for it to exit. */
    const dispose = async () => {
        stop();
        await exited.promise;
    };
    let loaded: Reply;
    try {
        loaded = await send({ kind: 'load', path, acceleration });
    } catch (error) {
        await dispose();
        throw error;
    }
    return {
        backend: loaded.backend ?? 'unknown',
        languages: Array.isArray(loaded.languages)
            ? loaded.languages.filter((entry): entry is string => typeof entry === 'string')
            : [],
        supportsStreaming: loaded.supportsStreaming === true,
        supportsLongForm: loaded.supportsLongForm === true,
        supportsTranslation: loaded.supportsTranslation === true,
        supportsVocabulary: loaded.supportsVocabulary === true,
        begin: async (options, filterSilence, vadPath) => {
            await send({ kind: 'begin', options, filterSilence, vadPath });
        },
        feed: async (pcm) => {
            const reply = await send({ kind: 'feed', pcm });
            if (typeof reply.revision !== 'number' || reply.preview === undefined)
                throw new Error('Invalid speech stream response.');
            return { revision: reply.revision, text: reply.preview };
        },
        finish: async () => {
            const reply = await send({ kind: 'finish' });
            if (typeof reply.text !== 'string') throw new Error('Invalid speech stream response.');
            return reply.text;
        },
        reset: async () => {
            const inFlight = pending?.promise;
            if (inFlight) {
                let timeout: ReturnType<typeof setTimeout> | undefined;
                try {
                    await Promise.race([
                        inFlight.catch(() => undefined),
                        new Promise<never>((_, reject) => {
                            timeout = setTimeout(() => reject(new Error('Speech stream reset timed out.')), 1_000);
                        }),
                    ]);
                } finally {
                    clearTimeout(timeout);
                }
            }
            await send({ kind: 'reset' });
        },
        transcribe: async (pcm, options, filterSilence, vadPath) => {
            const result = await send({ kind: 'transcribe', pcm, options, filterSilence, vadPath });
            if (typeof result.text !== 'string') throw new Error('Invalid speech process response.');
            return { text: result.text };
        },
        dispose,
    };
}
