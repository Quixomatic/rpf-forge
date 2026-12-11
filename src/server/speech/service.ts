import {
    effectiveSpeechLanguage,
    SPEECH_MAX_BYTES,
    SPEECH_MAX_SECONDS,
    SPEECH_STREAM_MAX_CHUNK_BYTES,
    type SpeechAcceleration,
    type SpeechModelInfo,
    type SpeechModelUnloadTimeout,
    type SpeechStatus,
    type SpeechStreamText,
    type SpeechTranscriptionOptions,
} from '#src/shared/speech.ts';
import { makeSpeechTextCorrector, normalizeSpeechCustomWords } from './custom-words.ts';
import { removeSpeechFillerWords } from './filler-words.ts';
import { DEFAULT_SPEECH_MODEL_ID, getSpeechModel, SPEECH_MODELS, type SpeechModel } from './model.ts';
import {
    listNativeSpeechGpuDevices,
    loadNativeSpeechModel,
    type LoadedSpeechModel,
    type NativeSpeechOptions,
    type NativeSpeechWorkerOptions,
    SpeechWorkerError,
} from './native.ts';
import { nativeSpeechLanguage } from './native-language.ts';
import { engineFailureMessage, vcRuntimeVersion, type SpeechUnavailable } from './platform.ts';
import type { VoiceSettings } from './settings.ts';
import { SILERO_VAD } from './silero.ts';
import { SpeechModelStore } from './store.ts';

/** Base class of the speech errors (their `code` is what tRPC and the socket report). */
export class SpeechError extends Error {
    readonly code: string;
    /**
     * @param code the kind
     * @param message the message
     */
    constructor(code: string, message: string) {
        super(message);
        this.name = 'SpeechError';
        this.code = code;
    }
}

/** Another speech operation (a download, a recording, a model load) is running: one at a time. */
export class SpeechBusyError extends SpeechError {
    /** @param operation what was refused */
    constructor(operation: string) {
        super('busy', `Voice input is busy (${operation} refused).`);
    }
}

/** Audio that isn't 16 kHz mono Float32 PCM within the limits. */
export class SpeechInvalidAudioError extends SpeechError {
    /** @param message what is wrong */
    constructor(message: string) {
        super('invalid-audio', message);
    }
}

/** Not a catalog model, or not installed. */
export class SpeechModelNotFoundError extends SpeechError {
    /** @param modelId the model asked for */
    constructor(modelId: string) {
        super('model-not-found', `Speech model not installed: ${modelId}`);
    }
}

/** Voice input doesn't run in this Forge (the platform, or no speech engine). */
export class SpeechUnsupportedPlatformError extends SpeechError {
    /** @param reason why */
    constructor(reason: string) {
        super('unsupported', reason);
    }
}

/** A download was cancelled. */
export class SpeechDownloadCancelledError extends SpeechError {
    /** @param modelId the model */
    constructor(modelId: string) {
        super('cancelled', `Download cancelled: ${modelId}`);
    }
}

/** Voice input is off (Settings › Voice): the engine doesn't run. */
export class SpeechDisabledError extends SpeechError {
    constructor() {
        super('disabled', 'Voice input is off. Turn it on in Settings › Voice.');
    }
}

/** A failure of the engine or the store, with the cause kept. */
export class SpeechOperationError extends SpeechError {
    /**
     * @param operation what failed
     * @param cause the underlying error
     */
    constructor(operation: string, cause: unknown) {
        super('failed', `Voice ${operation} failed: ${(cause as Error)?.message ?? String(cause)}`);
        this.cause = cause;
    }
}

/** The engine's process died or couldn't load the engine: the message is for the person, the cause went to the log. */
export class SpeechEngineError extends SpeechError {
    /**
     * @param message what to do about it
     * @param cause the raw failure
     */
    constructor(message: string, cause: unknown) {
        super('engine', message);
        this.cause = cause;
    }
}

/** At most 5 minutes of 16 kHz mono Float32 PCM. */
export const MAX_SPEECH_BYTES = SPEECH_MAX_BYTES;

/**
 * Checks and copies received audio: a non-empty multiple of 4 bytes, at most 5 minutes, every sample finite in [-1, 1].
 * WebSocket frames can be pooled buffers larger than the frame, so the view is copied.
 * @param pcmBytes the bytes
 * @returns the samples
 * @throws SpeechInvalidAudioError
 */
export function decodeSpeechPcm(pcmBytes: Uint8Array): Float32Array {
    if (pcmBytes.byteLength === 0 || pcmBytes.byteLength > MAX_SPEECH_BYTES || pcmBytes.byteLength % 4 !== 0)
        throw new SpeechInvalidAudioError('audio must contain at most five minutes of 16 kHz mono Float32 PCM');
    const pcm = new Float32Array(Uint8Array.from(pcmBytes).buffer);
    for (const sample of pcm)
        if (!Number.isFinite(sample) || sample < -1 || sample > 1)
            throw new SpeechInvalidAudioError('audio contains an invalid PCM sample');
    return pcm;
}

/** A live recording: audio in, text out. */
export interface SpeechStream {
    /** Adds up to one second of audio; the text when it changed. */
    feed(pcm: Uint8Array): Promise<{ revision: number; text: SpeechStreamText | null }>;
    /** Ends the recording; the final text (corrected, filler words removed). */
    finish(): Promise<string>;
    /** Lets go early (the socket closed): resets the worker, or kills it when that hangs. */
    close(): Promise<void>;
}

/** Where the settings live (forge.json `voice`, through SettingsStore). */
export interface VoiceSettingsAccess {
    read(): VoiceSettings;
    update(fn: (v: VoiceSettings) => void): VoiceSettings;
}

/** The service's parts (tests swap the worker, the store and the clock). */
export interface SpeechServiceOptions {
    settings: VoiceSettingsAccess;
    store: SpeechModelStore;
    /** Starts workers (default: loadNativeSpeechModel). */
    loadModel?: typeof loadNativeSpeechModel;
    /** Lists GPUs (default: a discovery worker). */
    listGpus?: () => Promise<{ id: string; name: string }[]>;
    /** Worker options (the runtime's folder, the executable). */
    worker?: NativeSpeechWorkerOptions;
    /** Why voice can't run here (null: it can). */
    unavailable: SpeechUnavailable | null;
    /** The installed Visual C++ runtime's version (default: read from Windows, only after the engine failed). */
    vcRuntime?: () => string | null;
    log?: (line: string) => void;
}

/** How long an idle model stays loaded. */
const UNLOAD_MILLISECONDS: Record<Exclude<SpeechModelUnloadTimeout, 'never'>, number> = {
    immediately: 0,
    min_2: 2 * 60_000,
    min_5: 5 * 60_000,
    min_10: 10 * 60_000,
    min_15: 15 * 60_000,
    hour_1: 60 * 60_000,
};

/**
 * Waits for a promise with a deadline; on timeout aborts `controller` and rejects.
 * @param work the promise
 * @param ms the deadline
 * @param controller aborted on timeout
 * @param what for the message
 */
async function withTimeout<T>(work: Promise<T>, ms: number, controller: AbortController, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            work,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    controller.abort();
                    reject(new Error(`${what} timed out`));
                }, ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * The speech engine: one model loaded in a worker at a time, unloaded after the idle timeout;
 * downloads, selection, removal and linking; one-shot transcription and live streams. One operation at a time
 * (SpeechBusyError). Created on first use (src/server/speech/index.ts); the engine parts refuse while voice is off.
 */
export class SpeechService {
    readonly store: SpeechModelStore;
    private readonly settings: VoiceSettingsAccess;
    private readonly loadNative: typeof loadNativeSpeechModel;
    private readonly listGpus: () => Promise<{ id: string; name: string }[]>;
    private readonly worker: NativeSpeechWorkerOptions;
    private readonly unavailable: SpeechUnavailable | null;
    private readonly log: (line: string) => void;
    private readonly vcRuntime: () => string | null;

    private model: LoadedSpeechModel | undefined;
    private loadedModelId: string | undefined;
    private loadedAcceleration: string | undefined;
    /** A model `auto` put on the CPU after the GPU failed it: it stays there. */
    private autoCpuModel: string | undefined;
    private loading: Promise<LoadedSpeechModel> | undefined;
    private downloading:
        | {
              modelId: string;
              downloaded: number;
              verifying: boolean;
              promise: Promise<string>;
              controller: AbortController;
          }
        | undefined;
    private activeTranscriptions = 0;
    /** The native request in flight; unload waits for it. */
    private activeOperation: Promise<unknown> | undefined;
    private closing = false;
    /** Aborted on close: cached workers stop with the service. */
    private readonly lifetime = new AbortController();
    private unloadTimeout: SpeechModelUnloadTimeout = 'min_15';
    private unloadTimer: ReturnType<typeof setTimeout> | undefined;
    private silenceRetryAt = 0;
    private gpuCache: { at: number; ok: boolean; devices: { id: string; name: string }[] } | undefined;
    private gpuPending: Promise<{ id: string; name: string }[]> | undefined;

    /** @param o the parts */
    constructor(o: SpeechServiceOptions) {
        this.settings = o.settings;
        this.store = o.store;
        this.loadNative = o.loadModel ?? loadNativeSpeechModel;
        this.worker = o.worker ?? {};
        this.listGpus = o.listGpus ?? (() => listNativeSpeechGpuDevices(this.worker));
        this.unavailable = o.unavailable;
        this.log = o.log ?? (() => undefined);
        this.vcRuntime = o.vcRuntime ?? vcRuntimeVersion;
    }

    /**
     * A failure as the person reads it. A dead worker's exit code goes to the log, with the runtime's version.
     * @param operation what failed
     * @param e the failure
     */
    private failure(operation: string, e: unknown): SpeechError {
        if (e instanceof SpeechError) return e;
        if (!(e instanceof SpeechWorkerError)) return new SpeechOperationError(operation, e);
        const version = this.vcRuntime();
        this.log(`voice: ${operation}: ${e.message}${version ? ` (Visual C++ runtime ${version})` : ''}`);
        return new SpeechEngineError(engineFailureMessage(version), e);
    }

    /** Whether voice input can run in this Forge. */
    get available(): boolean {
        return !this.unavailable;
    }

    /** Whether a download, a recording or a model load holds the slot. */
    private operationBusy(): boolean {
        return Boolean(this.activeOperation || this.downloading);
    }

    /** Stops the unload timer. */
    private clearUnloadTimer(): void {
        if (this.unloadTimer) clearTimeout(this.unloadTimer);
        this.unloadTimer = undefined;
    }

    /**
     * Arms the unload timer for the loaded model (the setting's delay, at least `minimumDelayMs`).
     * @param minimumDelayMs the least delay
     */
    private scheduleUnload(minimumDelayMs = 0): void {
        this.clearUnloadTimer();
        if (!this.model || this.closing || this.unloadTimeout === 'never') return;
        this.unloadTimer = setTimeout(
            () => {
                this.unloadTimer = undefined;
                if (this.closing) return;
                if (this.operationBusy() || this.activeTranscriptions || this.loading) {
                    this.scheduleUnload(1000);
                    return;
                }
                void this.disposeModel().catch(() => undefined);
            },
            Math.max(minimumDelayMs, UNLOAD_MILLISECONDS[this.unloadTimeout])
        );
        this.unloadTimer.unref?.();
    }

    /**
     * Forgets a model if it is the loaded one.
     * @param target the model
     */
    private forgetModel(target: LoadedSpeechModel): void {
        if (this.model !== target) return;
        this.model = undefined;
        this.loadedModelId = undefined;
        this.loadedAcceleration = undefined;
    }

    /** Unloads the model (kills its worker). */
    private async disposeModel(): Promise<void> {
        const target = this.model;
        if (!target) return;
        this.forgetModel(target);
        await target.dispose();
    }

    /**
     * Kills a model's worker without waiting.
     * @param target the model
     */
    private dropModel(target: LoadedSpeechModel): void {
        this.forgetModel(target);
        void Promise.resolve()
            .then(() => target.dispose())
            .catch(() => undefined);
    }

    /**
     * Whether a failure may be retried on the CPU: only `auto` placement that landed on a GPU.
     * @param acceleration the setting
     * @param loaded the model that failed
     */
    private canRetryOnCpu(acceleration: SpeechAcceleration, loaded: LoadedSpeechModel): boolean {
        return acceleration === 'auto' && loaded.backend.toLowerCase() !== 'cpu';
    }

    /** Stops everything: the timer, every worker. */
    async close(): Promise<void> {
        this.closing = true;
        this.clearUnloadTimer();
        this.downloading?.controller.abort();
        this.lifetime.abort();
        await this.disposeModel().catch(() => undefined);
    }

    /** Unloads the model (voice turned off); files stay. */
    async unload(): Promise<void> {
        this.clearUnloadTimer();
        await this.loading?.catch(() => undefined);
        await this.disposeModel().catch(() => undefined);
    }

    /** The settings, noting a changed unload timeout and forgetting a stale CPU fallback. */
    private readSettings(): VoiceSettings {
        const s = this.settings.read();
        if (s.modelId !== this.autoCpuModel || s.acceleration !== 'auto') this.autoCpuModel = undefined;
        if (this.unloadTimeout !== s.unloadTimeout) {
            this.unloadTimeout = s.unloadTimeout;
            this.scheduleUnload();
        }
        return s;
    }

    /**
     * The selected model (the default when the setting names none of the catalog's).
     * @param s the settings
     */
    private selectedModel(s: VoiceSettings): SpeechModel {
        return getSpeechModel(s.modelId) ?? getSpeechModel(DEFAULT_SPEECH_MODEL_ID)!;
    }

    /** @throws SpeechUnsupportedPlatformError on a platform without the runtime */
    private requireSupported(): void {
        if (this.unavailable) throw new SpeechUnsupportedPlatformError(this.unavailable.reason);
    }

    /**
     * @param s the settings
     * @throws SpeechDisabledError while voice is off (the engine never starts then)
     */
    private requireEnabled(s: VoiceSettings): void {
        this.requireSupported();
        if (!s.enabled) throw new SpeechDisabledError();
    }

    /**
     * The GPUs (cached once found; a failure is retried after a minute). Starts a short discovery worker: the setup
     * wizard asks for it on the way to turning voice on, status only while voice is on.
     */
    async gpuDevices(): Promise<{ id: string; name: string }[]> {
        this.requireSupported();
        const cached = this.gpuCache;
        if (cached && (cached.ok || Date.now() - cached.at < 60_000)) return cached.devices;
        this.gpuPending ??= this.listGpus()
            .then((devices) => {
                this.gpuCache = { at: Date.now(), ok: true, devices };
                return devices;
            })
            .catch((e) => {
                this.log(`voice: GPU discovery failed (${(e as Error).message})`);
                this.gpuCache = { at: Date.now(), ok: false, devices: [] };
                return [];
            })
            .finally(() => {
                this.gpuPending = undefined;
            });
        return this.gpuPending;
    }

    /**
     * Silero, for a recording (15 s at most; after a failure, not retried for 10 minutes) or an installation (2
     * minutes). Without it, recordings keep the raw audio in bounded chunks.
     * @param purpose why
     * @returns its path, or undefined
     */
    private async acquireSilenceModel(purpose: 'installation' | 'recording'): Promise<string | undefined> {
        if (purpose === 'recording' && Date.now() < this.silenceRetryAt) return undefined;
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, this.lifetime.signal]);
        const path = await withTimeout(
            this.store.download(SILERO_VAD, {}, signal),
            purpose === 'recording' ? 15_000 : 120_000,
            controller,
            'Silero download'
        ).catch(() => undefined);
        if (path !== undefined) {
            this.silenceRetryAt = 0;
            return path;
        }
        this.silenceRetryAt = Date.now() + 10 * 60_000;
        this.log('voice: Silero unavailable; using raw audio with bounded chunks.');
        return undefined;
    }

    /**
     * Loads a model (or reuses the loaded one), replacing whatever else is loaded.
     * @param modelPath the verified file
     * @param definition the model
     * @param signal aborts the load
     * @param requestedAcceleration the setting (`auto` stays on the CPU for a model the GPU failed)
     */
    private async loadModel(
        modelPath: string,
        definition: SpeechModel,
        signal: AbortSignal = this.lifetime.signal,
        requestedAcceleration: string = 'auto'
    ): Promise<LoadedSpeechModel> {
        const acceleration =
            requestedAcceleration === 'auto' && this.autoCpuModel === definition.id ? 'cpu' : requestedAcceleration;
        if (this.model && this.loadedModelId === definition.id && this.loadedAcceleration === acceleration) {
            this.scheduleUnload();
            return this.model;
        }
        if (this.loading) return this.loading;
        await this.disposeModel();
        signal.throwIfAborted();
        const pending = this.loadNative(modelPath, signal, acceleration, this.worker).then(async (loaded) => {
            if (this.closing || signal.aborted) {
                await loaded.dispose();
                signal.throwIfAborted();
                throw new SpeechBusyError('model preparation');
            }
            this.model = loaded;
            this.loadedModelId = definition.id;
            this.loadedAcceleration = acceleration;
            this.scheduleUnload();
            return loaded;
        });
        /** Clears the loading slot if it is still this load. */
        const release = () => {
            if (this.loading === pending) this.loading = undefined;
        };
        this.loading = pending;
        signal.addEventListener('abort', release, { once: true });
        try {
            return await pending;
        } finally {
            signal.removeEventListener('abort', release);
            release();
        }
    }

    /**
     * Runs an operation in the one slot. The slot is released when it settles, and the unload timer re-armed (a
     * prepared model gets at least a recording's length before it unloads).
     * @param operation its name
     * @param run the work
     * @throws SpeechBusyError when the slot is taken
     */
    private async exclusive<A>(operation: string, run: () => Promise<A>): Promise<A> {
        if (this.closing || this.operationBusy()) throw new SpeechBusyError(operation);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        this.activeOperation = gate;
        try {
            return await run();
        } finally {
            if (this.activeOperation === gate) this.activeOperation = undefined;
            this.scheduleUnload(operation === 'model preparation' ? SPEECH_MAX_SECONDS * 1000 : 0);
            release();
        }
    }

    /**
     * The selected model's verified file.
     * @param definition the model
     * @throws SpeechModelNotFoundError when it isn't installed and verified
     */
    private async installedModelPath(definition: SpeechModel): Promise<string> {
        const modelPath = await this.store.installedPath(definition);
        if (modelPath === undefined) throw new SpeechModelNotFoundError(definition.id);
        return modelPath;
    }

    /**
     * Voice input's state for Settings and setup. Lists GPUs only while voice is on (or once the wizard asked).
     */
    async status(): Promise<SpeechStatus> {
        const s = this.readSettings();
        if (this.unavailable) return { enabled: false, supported: false, ...this.unavailable };
        const definition = this.selectedModel(s);
        const ready = await this.store.isReady(definition);
        const gpuDevices = s.enabled ? await this.gpuDevices() : (this.gpuCache?.devices ?? []);
        const autoUsesCpu =
            gpuDevices.length === 0 ||
            this.autoCpuModel === definition.id ||
            (this.loadedModelId === definition.id &&
                this.loadedAcceleration === 'auto' &&
                this.model?.backend.toLowerCase() === 'cpu');
        return {
            enabled: s.enabled,
            supported: true,
            state: this.activeTranscriptions > 0 ? 'transcribing' : ready ? 'ready' : 'missing-model',
            modelId: definition.id,
            model: definition.name,
            size: definition.size,
            supportsStreaming: definition.supportsStreaming,
            supportsBufferedStreaming: true,
            supportsModelLinking: true,
            supportsTranslation: definition.supportsTranslation,
            languages: [...definition.languages],
            supportsLanguageDetection: definition.supportsLanguageDetection,
            silenceModelReady: await this.store.isReady(SILERO_VAD),
            acceleration: s.acceleration,
            benchmarkTier:
                s.acceleration === 'cpu' || (s.acceleration === 'auto' && autoUsesCpu) ? 'cpu' : 'accelerated',
            modelUnloadTimeout: s.unloadTimeout,
            gpuDevices,
        };
    }

    /**
     * The catalog with each model's state (installed, downloading with bytes so far, verifying), for the model browser.
     * @param includeBenchmarks add the benchmark figures
     */
    async models(includeBenchmarks = false): Promise<{ models: SpeechModelInfo[] }> {
        const selected = this.selectedModel(this.readSettings());
        const models = await Promise.all(
            SPEECH_MODELS.map(async (definition): Promise<SpeechModelInfo> => {
                const [ready, linkedFrom] = await Promise.all([
                    this.store.isReady(definition),
                    this.store.linkedFrom(definition),
                ]);
                const operation = this.downloading?.modelId === definition.id ? this.downloading : undefined;
                return {
                    id: definition.id,
                    name: definition.name,
                    description: definition.description,
                    size: definition.size,
                    languages: [...definition.languages],
                    ...(includeBenchmarks ? { benchmark: definition.benchmark } : {}),
                    license: definition.license,
                    licenseUrl: definition.licenseUrl,
                    supportsStreaming: definition.supportsStreaming,
                    supportsLanguageDetection: definition.supportsLanguageDetection,
                    supportsTranslation: definition.supportsTranslation,
                    active: ready && selected.id === definition.id,
                    state: operation
                        ? operation.verifying
                            ? 'verifying'
                            : 'downloading'
                        : ready
                          ? 'installed'
                          : 'downloadable',
                    ...(operation ? { downloaded: operation.downloaded } : {}),
                    ...(ready && linkedFrom ? { linkedFrom } : {}),
                };
            })
        );
        return { models };
    }

    /**
     * Downloads a model and Silero (together). A second call for the same model joins the first; another model while
     * one downloads is refused. Works while voice is off: setup downloads the pack before the switch turns on.
     * @param modelId the model
     * @returns the catalog afterwards, and whether the download was cancelled
     */
    async downloadModel(modelId: string): Promise<{ models: SpeechModelInfo[]; cancelled: boolean }> {
        this.requireSupported();
        const definition = getSpeechModel(modelId);
        if (!definition) throw new SpeechModelNotFoundError(modelId);
        let cancelled = false;
        try {
            await this.download(definition);
        } catch (e) {
            if (!(e instanceof SpeechDownloadCancelledError)) throw e;
            cancelled = true;
        }
        return { ...(await this.models()), cancelled };
    }

    /**
     * The shared download of a model.
     * @param definition the model
     */
    private download(definition: SpeechModel): Promise<string> {
        if (this.closing || this.activeOperation || (this.downloading && this.downloading.modelId !== definition.id))
            return Promise.reject(new SpeechBusyError('model download'));
        if (this.downloading) return this.downloading.promise;
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, this.lifetime.signal]);
        const transfer = {
            modelId: definition.id,
            downloaded: 0,
            verifying: false,
            controller,
            promise: undefined as unknown as Promise<string>,
        };
        transfer.promise = Promise.all([
            this.store.download(
                definition,
                {
                    onProgress: (downloaded) => {
                        transfer.downloaded = downloaded;
                        transfer.verifying = false;
                    },
                    onVerificationStart: () => {
                        transfer.verifying = true;
                    },
                },
                signal
            ),
            this.acquireSilenceModel('installation'),
        ])
            .then(([path]) => path)
            .catch((e) => {
                if (controller.signal.aborted) throw new SpeechDownloadCancelledError(definition.id);
                throw e instanceof SpeechError ? e : new SpeechOperationError('model download', e);
            })
            .finally(() => {
                if (this.downloading !== transfer) return;
                this.downloading = undefined;
                this.scheduleUnload();
            });
        this.downloading = transfer;
        return transfer.promise;
    }

    /**
     * Cancels a model's download (the partial file is removed).
     * @param modelId the model
     */
    async cancelDownload(modelId: string): Promise<{ models: SpeechModelInfo[] }> {
        const transfer = this.downloading;
        if (transfer?.modelId === modelId) {
            transfer.controller.abort();
            await transfer.promise.catch(() => undefined);
        }
        return this.models();
    }

    /**
     * Makes an installed model the selected one (the loaded model unloads).
     * @param modelId the model
     */
    async selectModel(modelId: string): Promise<{ models: SpeechModelInfo[] }> {
        await this.exclusive('model selection', async () => {
            const definition = getSpeechModel(modelId);
            if (!definition || !(await this.store.isReady(definition))) throw new SpeechModelNotFoundError(modelId);
            await this.disposeModel();
            this.settings.update((v) => {
                v.modelId = modelId;
            });
        });
        return this.models();
    }

    /**
     * Removes a model's file (a linked original stays). Removing the selected model selects another installed one.
     * @param modelId the model
     */
    async removeModel(modelId: string): Promise<{ models: SpeechModelInfo[] }> {
        await this.exclusive('model removal', async () => {
            const s = this.readSettings();
            const definition = getSpeechModel(modelId);
            if (!definition) throw new SpeechModelNotFoundError(modelId);
            await this.loading?.catch(() => undefined);
            if (this.loadedModelId === modelId) await this.disposeModel();
            await this.store.remove(definition);
            if (this.selectedModel(s).id !== modelId) return;
            for (const candidate of SPEECH_MODELS)
                if (candidate.id !== modelId && (await this.store.isReady(candidate))) {
                    this.settings.update((v) => {
                        v.modelId = candidate.id;
                    });
                    return;
                }
        });
        return this.models();
    }

    /**
     * Removes the whole voice pack: every installed model and Silero (Settings › Voice › Remove voice pack). Linked
     * originals stay.
     */
    async removePack(): Promise<void> {
        const transfer = this.downloading;
        if (transfer) {
            transfer.controller.abort();
            await transfer.promise.catch(() => undefined);
        }
        await this.exclusive('voice pack removal', async () => {
            await this.loading?.catch(() => undefined);
            await this.disposeModel();
            for (const model of SPEECH_MODELS) await this.store.remove(model);
            await this.store.remove(SILERO_VAD);
        });
    }

    /**
     * Uses catalog files already on this machine (a file, or a folder searched for them) as links. When the selected
     * model isn't installed, the first one linked is selected.
     * @param source the path
     * @throws SpeechModelNotFoundError when nothing there is a catalog file
     */
    async linkModels(source: string): Promise<{ models: SpeechModelInfo[] }> {
        this.requireSupported();
        const s = this.readSettings();
        const linked = await this.exclusive('model linking', () => this.store.link(SPEECH_MODELS, source));
        const first = linked[0];
        if (first === undefined) throw new SpeechModelNotFoundError(source);
        if (!(await this.store.isReady(this.selectedModel(s))))
            this.settings.update((v) => {
                v.modelId = first;
            });
        return this.models();
    }

    /**
     * Whether the pack is installed and verified: the selected model (hashed if not yet) and Silero. Enabling needs it.
     * @returns the problem, or null when ready
     */
    async packProblem(): Promise<string | null> {
        this.requireSupported();
        const definition = this.selectedModel(this.readSettings());
        if (!(await this.store.installedPath(definition))) return `${definition.name} isn't downloaded yet.`;
        if (!(await this.store.installedPath(SILERO_VAD))) return `The silence model isn't downloaded yet.`;
        return null;
    }

    /** Loads the selected model ahead of a recording (2 minutes at most). */
    async prepareModel(): Promise<void> {
        const s = this.readSettings();
        this.requireEnabled(s);
        await this.exclusive('model preparation', async () => {
            const definition = this.selectedModel(s);
            const modelPath = await this.installedModelPath(definition);
            const controller = new AbortController();
            await withTimeout(
                this.loadModel(
                    modelPath,
                    definition,
                    AbortSignal.any([controller.signal, this.lifetime.signal]),
                    s.acceleration
                ),
                120_000,
                controller,
                'Model preparation'
            ).catch((e) => {
                throw this.failure('model preparation', e);
            });
        });
    }

    /**
     * Whether a recording needs Silero: silence filtering is on, or the model can neither stream nor take long audio.
     * @param loaded the model
     * @param options the recording's options
     * @param nativeStreaming the model streams this recording
     */
    private async silenceModelPath(
        loaded: LoadedSpeechModel,
        options: SpeechTranscriptionOptions,
        nativeStreaming: boolean
    ): Promise<string | undefined> {
        if (!options.speechSilenceFiltering && (nativeStreaming || loaded.supportsLongForm)) return undefined;
        return this.acquireSilenceModel('recording');
    }

    /**
     * The final text: filler words removed when asked, trimmed.
     * @param text the corrected text
     * @param options the recording's options
     * @param language the text's language, when known
     */
    private finalizeTranscript(
        text: string,
        options: SpeechTranscriptionOptions,
        language: string | undefined
    ): string {
        return (options.speechRemoveFillerWords ? removeSpeechFillerWords(text, language) : text).trim();
    }

    /**
     * Transcribes a whole recording at once (at most 5 minutes). `auto` placement that fails on a GPU retries on the
     * CPU, and the model stays there.
     * @param pcmBytes 16 kHz mono Float32 PCM
     * @param options the recording's options
     * @returns the final text
     */
    async transcribe(pcmBytes: Uint8Array, options: SpeechTranscriptionOptions): Promise<string> {
        const s = this.readSettings();
        this.requireEnabled(s);
        return this.exclusive('transcription', async () => {
            const pcm = decodeSpeechPcm(pcmBytes);
            this.activeTranscriptions += 1;
            try {
                const definition = this.selectedModel(s);
                const language = effectiveSpeechLanguage(definition, options.speechLanguage);
                const translateToEnglish =
                    options.speechTranslateToEnglish && definition.supportsTranslation && language !== 'en';
                const modelPath = await this.installedModelPath(definition);
                /**
                 * Loads the recording's model.
                 * @param acceleration where it runs
                 */
                const load = (acceleration: string) =>
                    this.loadModel(modelPath, definition, this.lifetime.signal, acceleration).catch((e) => {
                        throw this.failure('model preparation', e);
                    });
                const loaded = await load(s.acceleration);
                const vadPath = await this.silenceModelPath(loaded, options, false);
                const dictionary = normalizeSpeechCustomWords(options.speechCustomWords);
                const customWords = dictionary.map(({ term }) => term);
                /**
                 * The words a model takes as vocabulary: the capability covers plain transcription, not translation.
                 * @param inference the model
                 */
                const vocabularyFor = (inference: LoadedSpeechModel) =>
                    inference.supportsVocabulary && !translateToEnglish ? customWords : [];
                /**
                 * One inference; a failure kills the worker (the next request reloads).
                 * @param inference the model
                 */
                const transcribeWith = async (inference: LoadedSpeechModel) => {
                    const hint = nativeSpeechLanguage(inference.languages, language);
                    const native: NativeSpeechOptions = {
                        timestamps: 'none',
                        ...(hint ? { language: hint } : {}),
                        ...(translateToEnglish ? { task: 'translate' as const, targetLanguage: 'en' as const } : {}),
                        ...(vocabularyFor(inference).length > 0 ? { vocabulary: customWords } : {}),
                    };
                    try {
                        return await inference.transcribe(pcm, native, options.speechSilenceFiltering, vadPath);
                    } catch (e) {
                        this.dropModel(inference);
                        throw this.failure('inference', e);
                    }
                };
                let inference = loaded;
                let result: { text: string };
                try {
                    result = await transcribeWith(loaded);
                } catch (error) {
                    if (!this.canRetryOnCpu(s.acceleration, loaded)) throw error;
                    const cpu = await load('cpu');
                    this.autoCpuModel = definition.id;
                    inference = cpu;
                    result = await transcribeWith(cpu);
                }
                const correct = makeSpeechTextCorrector(
                    vocabularyFor(inference).length > 0 ? [] : customWords,
                    dictionary
                );
                return this.finalizeTranscript(
                    correct(result.text),
                    options,
                    translateToEnglish ? 'en' : language === 'auto' ? undefined : language
                );
            } finally {
                this.activeTranscriptions -= 1;
            }
        });
    }

    /**
     * Opens a live recording (the `/ws/voice` socket's): loads the model, begins the stream, and holds the slot until
     * it finishes or closes. Audio already fed is kept, so a GPU failure under `auto` can replay it on the CPU.
     * @param options the recording's options
     * @returns the stream
     */
    async startStream(options: SpeechTranscriptionOptions): Promise<SpeechStream> {
        const operation = 'streaming transcription';
        const s0 = this.settings.read();
        this.requireEnabled(s0);
        if (this.closing || this.operationBusy()) throw new SpeechBusyError(operation);
        let releaseSlot!: () => void;
        const released = new Promise<void>((resolve) => (releaseSlot = resolve));
        this.activeOperation = released;
        this.activeTranscriptions += 1;
        let slotHeld = true;
        /** Gives the slot back (once). */
        const releaseOnce = () => {
            if (!slotHeld) return;
            slotHeld = false;
            this.activeTranscriptions -= 1;
            if (this.activeOperation === released) this.activeOperation = undefined;
            this.scheduleUnload();
            releaseSlot();
        };
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, this.lifetime.signal]);
        let finished = false;
        let closed = false;
        let started = false;
        let loaded: LoadedSpeechModel | undefined;
        /** Lets go early: reset the worker (2.5 s), or kill it. */
        const close = async () => {
            if (closed) return;
            closed = true;
            try {
                if (!finished) {
                    /** Kills the worker. */
                    const dispose = async () => {
                        const pending = this.loading;
                        controller.abort();
                        await pending?.catch(() => undefined);
                        if (loaded) {
                            this.forgetModel(loaded);
                            await loaded.dispose();
                        }
                    };
                    if (loaded && started) {
                        const current = loaded;
                        await withTimeout(current.reset(), 2500, new AbortController(), 'Stream reset').catch(() =>
                            dispose()
                        );
                    } else await dispose();
                }
            } finally {
                releaseOnce();
            }
        };
        try {
            const s = this.readSettings();
            const definition = this.selectedModel(s);
            const language = effectiveSpeechLanguage(definition, options.speechLanguage);
            const dictionary = normalizeSpeechCustomWords(options.speechCustomWords);
            const customWords = dictionary.map(({ term }) => term);
            let correct = makeSpeechTextCorrector(customWords, dictionary);
            const modelPath = await this.installedModelPath(definition);
            let streamModel = await this.loadModel(modelPath, definition, signal, s.acceleration);
            loaded = streamModel;
            const vadPath = await this.silenceModelPath(streamModel, options, streamModel.supportsStreaming);
            let translateToEnglish = false;
            /** Begins the recording on the current model. */
            const beginStream = async () => {
                translateToEnglish =
                    options.speechTranslateToEnglish &&
                    !streamModel.supportsStreaming &&
                    streamModel.supportsTranslation &&
                    language !== 'en';
                const vocabulary =
                    streamModel.supportsVocabulary && !translateToEnglish && customWords.length
                        ? customWords
                        : undefined;
                const hint = nativeSpeechLanguage(streamModel.languages, language);
                await streamModel.begin(
                    {
                        timestamps: 'none',
                        ...(hint ? { language: hint } : {}),
                        ...(translateToEnglish ? { task: 'translate', targetLanguage: 'en' } : {}),
                        ...(vocabulary ? { vocabulary } : {}),
                    },
                    options.speechSilenceFiltering,
                    vadPath
                );
                correct = makeSpeechTextCorrector(vocabulary ? [] : customWords, dictionary);
                started = true;
            };
            const received: Float32Array[] = [];
            let retriedOnCpu = false;
            /**
             * Restarts on the CPU after a GPU failure under `auto`, replaying the audio so far.
             * @param cause the failure (rethrown when no retry applies)
             */
            const recoverOnCpu = async (cause: unknown) => {
                started = false;
                if (closed || signal.aborted || retriedOnCpu) throw cause;
                if (!this.canRetryOnCpu(s.acceleration, streamModel)) throw cause;
                retriedOnCpu = true;
                this.log(`voice: continuing on the CPU after ${(cause as Error)?.message ?? cause}`);
                this.forgetModel(streamModel);
                await streamModel.dispose();
                if (closed || signal.aborted) throw cause;
                streamModel = await this.loadModel(modelPath, definition, signal, 'cpu');
                this.autoCpuModel = definition.id;
                loaded = streamModel;
                await beginStream();
                let update: { revision: number; text: SpeechStreamText | null } | undefined;
                for (const chunk of received) {
                    if (closed || signal.aborted) throw new Error('Speech stream is closed.');
                    update = await streamModel.feed(chunk);
                }
                return update;
            };
            try {
                await beginStream();
            } catch (cause) {
                await recoverOnCpu(cause);
            }
            let byteLength = 0;
            let busy = false;
            // Revisions stay increasing across a CPU restart, whose worker counts from 1 again.
            let revisionBase = 0;
            let lastNativeRevision = 0;
            /**
             * Runs one request of the stream (one at a time, only while it is open).
             * @param work the request
             */
            const run = async <A>(work: () => Promise<A>): Promise<A> => {
                if (busy || finished || closed || !started || signal.aborted)
                    throw new SpeechError('not-ready', 'Speech stream is not ready.');
                busy = true;
                try {
                    return await work();
                } catch (e) {
                    throw this.failure(operation, e);
                } finally {
                    busy = false;
                }
            };
            /** The final text's language for filler words (English when translated; unknown under `auto`). */
            const finalLanguage = () => (translateToEnglish ? 'en' : language === 'auto' ? undefined : language);
            return {
                feed: (bytes) =>
                    run(async () => {
                        if (
                            bytes.byteLength > SPEECH_STREAM_MAX_CHUNK_BYTES ||
                            byteLength + bytes.byteLength > MAX_SPEECH_BYTES
                        )
                            throw new SpeechInvalidAudioError('Speech stream audio limit exceeded.');
                        const pcm = decodeSpeechPcm(bytes);
                        byteLength += bytes.byteLength;
                        received.push(pcm);
                        let update: { revision: number; text: SpeechStreamText | null } | undefined;
                        try {
                            update = await streamModel.feed(pcm);
                        } catch (cause) {
                            update = await recoverOnCpu(cause);
                            revisionBase += lastNativeRevision;
                            lastNativeRevision = 0;
                        }
                        if (update) lastNativeRevision = update.revision;
                        return {
                            revision: revisionBase + (update?.revision ?? lastNativeRevision),
                            text: update?.text
                                ? {
                                      committed: correct(update.text.committed),
                                      tentative: correct(update.text.tentative),
                                  }
                                : null,
                        };
                    }),
                finish: () =>
                    run(async () => {
                        let text: string;
                        try {
                            text = await streamModel.finish().catch(async (cause: unknown) => {
                                await recoverOnCpu(cause);
                                if (closed || signal.aborted) throw cause;
                                return streamModel.finish();
                            });
                        } catch (cause) {
                            started = false;
                            throw cause;
                        }
                        finished = true;
                        releaseOnce();
                        return this.finalizeTranscript(correct(text), options, finalLanguage());
                    }),
                close,
            };
        } catch (e) {
            await close().catch(() => undefined);
            throw this.failure(operation, e);
        }
    }

    /**
     * Saves the acceleration setting.
     * @param acceleration `auto`, `cpu` or `gpu:<id>`
     */
    async updateAcceleration(acceleration: SpeechAcceleration): Promise<SpeechStatus> {
        this.settings.update((v) => {
            v.acceleration = acceleration;
        });
        return this.status();
    }

    /**
     * Saves the unload timeout (re-arms the timer).
     * @param timeout the choice
     */
    async updateModelUnloadTimeout(timeout: SpeechModelUnloadTimeout): Promise<SpeechStatus> {
        this.settings.update((v) => {
            v.unloadTimeout = timeout;
        });
        return this.status();
    }
}
