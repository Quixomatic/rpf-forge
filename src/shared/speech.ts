import { z } from 'zod';
import recommendationPolicy from './speech-recommendation-policy.json' with { type: 'json' };

/**
 * Voice input's wire shapes and the helpers the server and the client share. The server side lives in
 * src/server/speech/ (stream.ts there describes the `/ws/voice` protocol).
 */

/** The live transcription socket's path on the local server. */
export const SPEECH_STREAM_PATH = '/ws/voice';
/** Audio is 16 kHz mono Float32 PCM. */
export const SPEECH_SAMPLE_RATE = 16_000;
/** The longest recording, in seconds (5 minutes everywhere). */
export const SPEECH_MAX_SECONDS = 5 * 60;
/** One binary frame of the socket: at most one second of audio. */
export const SPEECH_STREAM_MAX_CHUNK_BYTES = SPEECH_SAMPLE_RATE * 4;
/** The most audio one recording may hold (and a client may queue): 5 minutes. */
export const SPEECH_MAX_BYTES = SPEECH_SAMPLE_RATE * 4 * SPEECH_MAX_SECONDS;
/** The largest `start` command, in bytes. */
export const SPEECH_MAX_OPTIONS_BYTES = 128_000;

/** One spelling: 1 to 50 characters. */
const SpeechWord = z.string().min(1).max(50);

/** Custom words: up to 100 terms with up to 8 aliases each, every spelling unique. */
export const SpeechCustomWords = z
    .array(z.object({ term: SpeechWord, aliases: z.array(SpeechWord).max(8) }))
    .max(100)
    .refine(
        (entries) => {
            const keys = entries
                .flatMap(({ term, aliases }) => [term, ...aliases])
                .map((spelling) => spelling.trim().normalize('NFC').toLocaleLowerCase());
            return keys.every(Boolean) && new Set(keys).size === keys.length;
        },
        { message: 'Dictionary terms and aliases must be unique and nonempty.' }
    );
export type SpeechCustomWords = z.infer<typeof SpeechCustomWords>;

/** Where the model runs: `auto` (GPU when there is one, else the CPU), `cpu`, or one GPU (`gpu:<device id>`). */
export const SpeechAcceleration = z.union([
    z.literal('auto'),
    z.literal('cpu'),
    z
        .string()
        .regex(/^gpu:.+/)
        .max(500),
]);
export type SpeechAcceleration = z.infer<typeof SpeechAcceleration>;

/** How long an idle model stays loaded. */
export const SpeechModelUnloadTimeout = z.enum([
    'never',
    'immediately',
    'min_2',
    'min_5',
    'min_10',
    'min_15',
    'hour_1',
]);
export type SpeechModelUnloadTimeout = z.infer<typeof SpeechModelUnloadTimeout>;

/** A language code (`auto`, `en`, `de`…). */
export const SpeechLanguage = z.string().min(2).max(16);

/** The recognition preferences of one recording. */
export const SpeechTranscriptionOptions = z.object({
    speechLanguage: SpeechLanguage,
    speechTranslateToEnglish: z.boolean(),
    speechCustomWords: SpeechCustomWords,
    speechRemoveFillerWords: z.boolean(),
    speechSilenceFiltering: z.boolean().default(true),
});
export type SpeechTranscriptionOptions = z.infer<typeof SpeechTranscriptionOptions>;

/** The defaults. */
export const DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS: SpeechTranscriptionOptions = {
    speechLanguage: 'auto',
    speechTranslateToEnglish: false,
    speechCustomWords: [],
    speechRemoveFillerWords: true,
    speechSilenceFiltering: true,
};

/** The socket's text commands. `start` may leave options out: the server fills them from the Voice settings. */
export const SpeechStreamCommand = z.discriminatedUnion('type', [
    z.object({
        type: z.literal('start'),
        options: SpeechTranscriptionOptions.partial().optional(),
    }),
    z.object({ type: z.literal('finish') }),
]);
export type SpeechStreamCommand = z.infer<typeof SpeechStreamCommand>;

/** The live text: committed text no longer changes; tentative text may. */
export interface SpeechStreamText {
    committed: string;
    tentative: string;
}

/** The one-shot route's path (`POST`, body from encodeSpeechPcmRequest; answers `{ text }`). */
export const SPEECH_TRANSCRIBE_PATH = '/api/voice/transcribe';

/** The one-shot request's options: any subset of the recording options. */
export const SpeechTranscribeRequestOptions = SpeechTranscriptionOptions.partial();
export type SpeechTranscribeRequestOptions = z.infer<typeof SpeechTranscribeRequestOptions>;

/**
 * The one-shot request body: a four-byte little-endian JSON length, the options as UTF-8 JSON, then the PCM.
 * @param pcm 16 kHz mono Float32 PCM bytes
 * @param options the options
 * @throws when the options are too large
 */
export function encodeSpeechPcmRequest(pcm: Uint8Array, options: SpeechTranscribeRequestOptions): Uint8Array {
    const metadata = new TextEncoder().encode(JSON.stringify(options));
    if (metadata.byteLength > SPEECH_MAX_OPTIONS_BYTES) throw new Error('Speech options are too large.');
    const body = new Uint8Array(4 + metadata.byteLength + pcm.byteLength);
    new DataView(body.buffer).setUint32(0, metadata.byteLength, true);
    body.set(metadata, 4);
    body.set(pcm, 4 + metadata.byteLength);
    return body;
}

/**
 * Reads a one-shot request body.
 * @param body the bytes
 * @returns the PCM bytes and the options
 * @throws on a missing or malformed header
 */
export function decodeSpeechPcmRequest(body: Uint8Array): { pcm: Uint8Array; options: SpeechTranscribeRequestOptions } {
    if (body.byteLength < 4) throw new Error('Missing speech options.');
    const length = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true);
    if (length > SPEECH_MAX_OPTIONS_BYTES || 4 + length >= body.byteLength)
        throw new Error('Invalid speech options length.');
    const options = SpeechTranscribeRequestOptions.parse(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body.subarray(4, 4 + length)))
    );
    return { pcm: body.subarray(4 + length), options };
}

/** What the socket sends back. */
export type SpeechStreamEvent =
    | { type: 'ready' }
    | { type: 'update'; revision: number; text: SpeechStreamText | null }
    | { type: 'finished'; text: string }
    /** `engine`: the speech engine died or couldn't load, and the message says what to do (shown in full). */
    | { type: 'error'; message: string; code?: 'engine' };

/** A catalog model's benchmark (word error per language, seconds per 30 s of audio on each tier). */
export interface SpeechBenchmark {
    accuracy: Record<string, { grade: string; errorPercent: number }>;
    secondsPer30s: { cpu?: number | null; accelerated: number | null };
}

/** Which benchmark column applies on this machine. */
export type SpeechBenchmarkTier = 'cpu' | 'accelerated';

/** A model as the settings and setup see it. */
export interface SpeechModelInfo {
    id: string;
    name: string;
    description: string;
    size: number;
    languages: string[];
    benchmark?: SpeechBenchmark;
    /** The model's license as people write it ("CC BY 4.0") and where its text is. */
    license: string;
    licenseUrl: string;
    supportsStreaming: boolean;
    supportsLanguageDetection: boolean;
    supportsTranslation: boolean;
    /** Installed and the selected model. */
    active: boolean;
    state: 'downloadable' | 'downloading' | 'verifying' | 'installed';
    /** Bytes so far, while downloading. */
    downloaded?: number;
    /** The outside file this model is used from (a link). */
    linkedFrom?: string;
}

/** Voice input's state for Settings and setup. */
export type SpeechStatus =
    | {
          enabled: boolean;
          supported: false;
          /** Why, as a sentence for Settings. */
          reason: string;
          /** The desktop app would have it: this Forge was started by the npm command, without the speech engine. */
          needsDesktopApp: boolean;
      }
    | {
          /** Settings › Voice › Voice input (on this computer). */
          enabled: boolean;
          supported: true;
          state: 'missing-model' | 'ready' | 'transcribing';
          modelId: string;
          model: string;
          size: number;
          supportsStreaming: boolean;
          supportsBufferedStreaming: boolean;
          supportsModelLinking: boolean;
          supportsTranslation: boolean;
          languages: string[];
          supportsLanguageDetection: boolean;
          /** The silence model (Silero) is installed and verified. */
          silenceModelReady: boolean;
          acceleration: SpeechAcceleration;
          benchmarkTier: SpeechBenchmarkTier;
          modelUnloadTimeout: SpeechModelUnloadTimeout;
          /** GPUs the engine found (only listed while voice is on: listing them loads the runtime). */
          gpuDevices: { id: string; name: string }[];
      };

/** The model setup roles. */
export type SpeechRecommendationRole = 'recommended' | 'faster' | 'accurate';

/** What the recommendation needs of a model. */
interface RecommendationModel {
    readonly id: string;
    readonly languages: readonly string[];
    readonly benchmark?: {
        readonly accuracy: Readonly<Record<string, { readonly errorPercent: number }>>;
        readonly secondsPer30s: { readonly cpu?: number | null; readonly accelerated: number | null };
    };
}

/**
 * The benchmark picks for a set of languages on a tier: the recommended model, a faster one and a more accurate one.
 * Models without complete measurements get no badge.
 * @param models the catalog
 * @param languages the languages wanted (every one must be supported)
 * @param tier the benchmark column (none: no picks)
 * @returns model id → role
 */
export function recommendSpeechModels(
    models: readonly RecommendationModel[],
    languages: readonly string[],
    tier: SpeechBenchmarkTier | undefined
): Map<string, SpeechRecommendationRole> {
    const wanted = [...new Set(languages)];
    const roles = new Map<string, SpeechRecommendationRole>();
    if (wanted.length === 0 || tier === undefined) return roles;
    const policy = recommendationPolicy;
    type Scored = { id: string; error: number; worst: number; wait: number; cost: number };
    const scored = models.flatMap((model): Scored[] => {
        if (!wanted.every((language) => model.languages.includes(language))) return [];
        const errors = wanted.map((language) => model.benchmark?.accuracy[language]?.errorPercent);
        const wait = model.benchmark?.secondsPer30s[tier];
        if (
            wait == null ||
            !Number.isFinite(wait) ||
            wait < 0 ||
            errors.some((error) => error === undefined || !Number.isFinite(error) || error < 0)
        )
            return [];
        const measured = errors as number[];
        // The geometric mean: one bad language weighs more than an average would show.
        const error = Math.exp(measured.reduce((sum, value) => sum + Math.log(value), 0) / measured.length);
        return [
            {
                id: model.id,
                error,
                worst: Math.max(...measured),
                wait,
                cost: error + policy.waitWeight * Math.max(0, wait - policy.freeWaitSeconds),
            },
        ];
    });
    if (scored.length === 0) return roles;
    const useful = scored.filter((model) => model.worst < policy.maxLanguageErrorPercent);
    const pool = useful.length ? useful : scored;
    /**
     * The item with the lowest score.
     * @param items the candidates
     * @param score lower is better
     */
    const lowest = (items: Scored[], score: (item: Scored) => number) =>
        items.reduce<Scored | undefined>(
            (best, item) => (best === undefined || score(item) < score(best) ? item : best),
            undefined
        );
    const withinBudget = pool.filter((model) => model.wait <= policy.overallMaxWaitSeconds);
    const best = (
        useful.length
            ? lowest(withinBudget.length ? withinBudget : pool, (model) => model.cost)
            : lowest(pool, (model) => model.worst + model.error / 1000)
    )!;
    const quicker = pool.filter((model) => model.wait < best.wait);
    const fast = useful.length
        ? (lowest(
              quicker.filter((model) => model.wait <= policy.fastMaxWaitSeconds),
              (model) => model.error
          ) ?? lowest(quicker, (model) => model.wait + model.error / 1000))
        : undefined;
    const accurate = useful.length
        ? lowest(
              pool.filter((model) => model.error < best.error && model.wait <= policy.accurateMaxWaitSeconds),
              (model) => model.error
          )
        : undefined;
    for (const [model, role] of [
        [best, 'recommended'],
        [fast, 'faster'],
        [accurate, 'accurate'],
    ] as const)
        if (model && !roles.has(model.id)) roles.set(model.id, role);
    return roles;
}

/**
 * The language a model will produce for the language asked for.
 * @param model its languages and whether it detects the language itself
 * @param intent the language asked for (`auto` or a code)
 */
export function effectiveSpeechLanguage(
    model: { readonly languages: readonly string[]; readonly supportsLanguageDetection: boolean },
    intent: string
): string {
    if (model.languages.length === 1) return model.languages[0]!;
    if (intent !== 'auto' && model.languages.includes(intent)) return intent;
    if (model.supportsLanguageDetection) return 'auto';
    return model.languages.find((language) => language === 'en') ?? model.languages[0] ?? 'auto';
}

/**
 * A download's percent, held at 99 until the file is in place (the last bytes arrive before they're written).
 * @param downloaded bytes so far
 * @param size the file's size
 */
export function speechModelDownloadPercent(downloaded: number, size: number): number {
    return Math.min(99, Math.floor((downloaded * 100) / size));
}

/**
 * The model first-run setup offers: the selected one, else the benchmark pick for the person's language on their
 * tier, else any model that really transcribes that language. Without a language (auto, no preferences), only the
 * selected model, without a recommendation.
 * @param models the catalog
 * @param input the selected model, the language asked for, the person's preferred languages, the tier
 * @returns the model, the language it was picked for and whether it is the benchmark pick; undefined when none fits
 */
export function chooseSetupSpeechModel<
    Model extends RecommendationModel & { readonly supportsLanguageDetection: boolean },
>(
    models: readonly Model[],
    input: {
        readonly selectedModelId: string;
        readonly intent: string;
        readonly preferred: readonly string[];
        readonly benchmarkTier: SpeechBenchmarkTier | undefined;
    }
): { model: Model; language: string | null; recommended: boolean } | undefined {
    if (input.intent === 'auto' && input.preferred.length === 0) {
        const model = models.find(({ id }) => id === input.selectedModelId);
        return model && { model, language: null, recommended: false };
    }
    for (const language of input.intent === 'auto' ? input.preferred : [input.intent]) {
        const capable = models.filter((model) => {
            const effective = effectiveSpeechLanguage(model, input.intent);
            return effective === language || (effective === 'auto' && model.languages.includes(language));
        });
        const recommendedId = recommendSpeechModels(capable, [language], input.benchmarkTier).keys().next().value;
        const model =
            capable.find(({ id }) => id === input.selectedModelId) ??
            capable.find(({ id }) => id === recommendedId) ??
            capable[0];
        if (model) return { model, language, recommended: model.id === recommendedId };
    }
    return undefined;
}
