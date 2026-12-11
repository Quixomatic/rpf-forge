/**
 * The voice catalog generator: turns the pinned `@handy-computer/models`
 * catalog into the catalog Forge bakes in (src/server/speech/voice-catalog.json), choosing which
 * models are offered. scripts/sync-voice-catalog.ts writes or checks it.
 */
import {
    accuracyGrade,
    BENCHMARK_DICTATION_SECONDS,
    canonicalLanguage,
    compareEngineVersions,
    languageIdentity,
    modelFile,
    type CatalogData,
} from '@handy-computer/models';

/** The speech runtime the catalog was reviewed against: the `transcribe-cpp` the desktop app ships. */
export const ENGINE_VERSION = '0.4.1';

/** Speech-to-text architectures transcribe.cpp 0.4.1 registers (its src/transcribe-arch.cpp). */
const ASR_FAMILIES = new Set([
    'parakeet',
    'cohere_asr',
    'canary',
    'qwen3_asr',
    'moss',
    'voxtral',
    'voxtral_realtime',
    'canary_qwen',
    'whisper',
    'moonshine',
    'moonshine_streaming',
    'sensevoice',
    'funasr_nano',
    'gigaam',
    'granite_speech',
    'granite_speech_nar',
    'granite5_ctc',
    'medasr',
]);

/** The licenses of the models offered, as Settings shows them. Another one stops the build until it is reviewed. */
const LICENSES: Record<string, { name: string; url: string }> = {
    mit: { name: 'MIT', url: 'https://opensource.org/license/mit' },
    'apache-2.0': { name: 'Apache 2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0' },
    'cc-by-4.0': { name: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' },
    'cc-by-sa-4.0': { name: 'CC BY-SA 4.0', url: 'https://creativecommons.org/licenses/by-sa/4.0/' },
};

const NVIDIA_OPEN = {
    name: 'NVIDIA Open Model License',
    url: 'https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/',
};
const FUNASR = {
    name: 'FunASR Model License 1.1',
    url: 'https://github.com/modelscope/FunASR/blob/main/MODEL_LICENSE',
};

/** Models the source lists as "other", with the license their Hugging Face page names. */
const OTHER_LICENSES: Record<string, { name: string; url: string }> = {
    'nemotron-3.5-asr-streaming-0.6b': { name: 'OpenMDW 1.1', url: 'https://openmdw.ai/license/1-1/' },
    'nemotron-speech-streaming-en-0.6b': NVIDIA_OPEN,
    'multitalker-parakeet-streaming-0.6b-v1': NVIDIA_OPEN,
    'Fun-ASR-MLT-Nano-2512': FUNASR,
    'Fun-ASR-Nano-2512': FUNASR,
    SenseVoiceSmall: FUNASR,
};

/** Left out: MedASR's terms (Health AI Developer Foundations) restrict its use and must be accepted one by one. */
const RESTRICTED = new Set(['medasr']);

/**
 * Moonshine weights Handy labels MIT but Moonshine publishes under its Community License
 * (https://huggingface.co/moonshine-ai/moonshine-models): left out.
 */
const COMMUNITY_LICENSED_MOONSHINE = /^moonshine-(?:(?:base|tiny)-(?:ar|ja|ko|uk|vi|zh)|base-es)$/;

/** One model of the baked catalog. */
export interface VoiceCatalogModel {
    id: string;
    revision: string;
    name: string;
    description: string;
    filename: string;
    size: number;
    sha256: string;
    license: string;
    licenseUrl: string;
    languages: string[];
    benchmark: {
        accuracy: Record<string, { grade: string; errorPercent: number }>;
        secondsPer30s: { cpu: number | null; accelerated: number | null };
    };
    supportsStreaming: boolean;
    supportsLanguageDetection: boolean;
    supportsTranslation: boolean;
}

/** The baked catalog file. */
export interface VoiceCatalog {
    source: string;
    sourceVersion: string;
    engineVersion: string;
    models: VoiceCatalogModel[];
}

/**
 * Builds the catalog: speech-to-text models only, no non-commercial licenses, architectures the engine loads, one
 * root-level GGUF per model, every pin (revision, SHA-256, size) well formed.
 * @param data the source catalog (`catalog.data` of @handy-computer/models)
 * @param sourceVersion the source package's version
 * @param engineVersion the speech runtime's version
 * @returns the catalog
 * @throws on a schema or engine this generator wasn't reviewed for, or malformed or duplicate metadata
 */
export function generateVoiceCatalog(data: CatalogData, sourceVersion: string, engineVersion: string): VoiceCatalog {
    if (data.schema !== 2) throw new Error('Unsupported voice catalog schema.');
    if (engineVersion !== ENGINE_VERSION) throw new Error('Review voice catalog loader support for this engine.');
    const ids = new Set<string>();
    const filenames = new Set<string>();
    const models = data.models.flatMap((model): VoiceCatalogModel[] => {
        if (
            model.role !== 'asr' ||
            /(?:^|[^a-z0-9])nc(?:$|[^a-z0-9])/i.test(model.license) ||
            COMMUNITY_LICENSED_MOONSHINE.test(model.id) ||
            RESTRICTED.has(model.id) ||
            !ASR_FAMILIES.has(model.family) ||
            compareEngineVersions(model.minEngine ?? data.transcribeCpp, engineVersion) > 0
        )
            return [];
        const file = modelFile(model);
        // The store and the worker take one root-level GGUF per model.
        if (!/^[^/\\:]+\.gguf$/.test(file.filename) || file.filename.startsWith('.')) return [];
        if (
            !/^\w[\w.-]*\/\w[\w.-]*$/.test(model.repository) ||
            !/^[a-f0-9]{40}$/.test(model.revision) ||
            !/^[a-f0-9]{64}$/.test(file.sha256) ||
            !Number.isSafeInteger(file.size) ||
            file.size <= 0 ||
            model.languages.length === 0
        )
            throw new Error(`Invalid voice catalog metadata: ${model.id}`);
        if (ids.has(model.repository) || filenames.has(file.filename))
            throw new Error(`Duplicate voice catalog model or filename: ${model.id}`);
        const license = LICENSES[model.license] ?? OTHER_LICENSES[model.id];
        if (!license) throw new Error(`Review the license of ${model.id} (${model.license}).`);
        ids.add(model.repository);
        filenames.add(file.filename);
        const languages = [...new Set(model.languages.map(canonicalLanguage))];
        const result = data.results[model.id];
        const accelerated = result?.performance.accelerated;
        const cpu = result?.performance.cpu;
        const accuracy: VoiceCatalogModel['benchmark']['accuracy'] = {};
        for (const language of languages) {
            const cell = result?.accuracy[languageIdentity(language)];
            if (cell) accuracy[language] = { grade: accuracyGrade(cell.error).label, errorPercent: cell.error };
        }
        return [
            {
                id: model.repository,
                revision: model.revision,
                name: model.name,
                description: model.description || `${model.name} speech-to-text.`,
                filename: file.filename,
                size: file.size,
                sha256: file.sha256,
                license: license.name,
                licenseUrl: license.url,
                // Base languages; the engine's prompt dictionary takes their short aliases.
                languages,
                benchmark: {
                    accuracy,
                    secondsPer30s: {
                        cpu: cpu ? BENCHMARK_DICTATION_SECONDS / cpu : null,
                        accelerated: accelerated ? BENCHMARK_DICTATION_SECONDS / accelerated : null,
                    },
                },
                supportsStreaming: model.capabilities.streaming,
                supportsLanguageDetection: model.capabilities.languageDetection,
                supportsTranslation: model.capabilities.translate,
            },
        ];
    });
    return { source: '@handy-computer/models', sourceVersion, engineVersion, models };
}

/**
 * The catalog file's text: one model per line, so a changed pin reads as one changed line.
 * @param catalog the catalog
 */
export function catalogText(catalog: VoiceCatalog): string {
    const { models, ...head } = catalog;
    const lines = models.map((m) => `        ${JSON.stringify(m)}`).join(',\n');
    return `${JSON.stringify(head, null, 4).slice(0, -2)},\n    "models": [\n${lines}\n    ]\n}\n`;
}
