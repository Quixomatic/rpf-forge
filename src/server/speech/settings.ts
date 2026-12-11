import { z } from 'zod';
import {
    SpeechAcceleration,
    SpeechCustomWords,
    SpeechLanguage,
    SpeechModelUnloadTimeout,
    type SpeechTranscriptionOptions,
} from '#src/shared/speech.ts';
import { DEFAULT_SPEECH_MODEL_ID } from './model.ts';

/**
 * Settings › Voice (forge.json `voice`): the switch, the engine's settings (model, acceleration, unload) and the
 * recording's (language, translation, silence filtering, streaming, filler words, custom words, microphones).
 */
export const VoiceSettings = z.object({
    /** Voice input (on this computer). Off: no mic, and the speech service never starts. */
    enabled: z.boolean().default(false),
    modelId: z.string().min(1).max(160).default(DEFAULT_SPEECH_MODEL_ID),
    acceleration: SpeechAcceleration.default('auto'),
    unloadTimeout: SpeechModelUnloadTimeout.default('min_15'),
    language: SpeechLanguage.default('auto'),
    translateToEnglish: z.boolean().default(false),
    silenceFiltering: z.boolean().default(true),
    /** Live text while recording (models that don't stream preview by chunks). */
    streaming: z.boolean().default(true),
    removeFillerWords: z.boolean().default(true),
    /** The personal dictionary. */
    customWords: SpeechCustomWords.default([]),
    /**
     * The microphone order: a recording uses the first one plugged in; System default
     * is always listed. Empty: System default only.
     */
    microphones: z
        .array(
            z.discriminatedUnion('kind', [
                z.object({ kind: z.literal('default') }),
                z.object({ kind: z.literal('device'), deviceId: z.string().max(500), label: z.string().max(200) }),
            ])
        )
        .max(32)
        .default([]),
    /**
     * The dictation shortcut: `auto` (a tap toggles, holding past 300 ms records while
     * held), `hold` (records while held) or `toggle` (press to start, press again to finish).
     */
    shortcutMode: z.enum(['auto', 'hold', 'toggle']).default('auto'),
});
export type VoiceSettings = z.infer<typeof VoiceSettings>;

/** The defaults (voice off). */
export const DEFAULT_VOICE_SETTINGS: VoiceSettings = VoiceSettings.parse({});

/** The settings Settings › Voice may change (the switch has its own procedures: enable checks the pack). */
export const VoiceSettingsPatch = VoiceSettings.omit({ enabled: true, modelId: true }).partial();
export type VoiceSettingsPatch = z.infer<typeof VoiceSettingsPatch>;

/**
 * A recording's options from the settings, with what the client sent on top.
 * @param s the Voice settings
 * @param given options the client sent (any subset)
 */
export function transcriptionOptions(
    s: VoiceSettings,
    given: Partial<SpeechTranscriptionOptions> = {}
): SpeechTranscriptionOptions {
    return {
        speechLanguage: given.speechLanguage ?? s.language,
        speechTranslateToEnglish: given.speechTranslateToEnglish ?? s.translateToEnglish,
        speechCustomWords: given.speechCustomWords ?? s.customWords,
        speechRemoveFillerWords: given.speechRemoveFillerWords ?? s.removeFillerWords,
        speechSilenceFiltering: given.speechSilenceFiltering ?? s.silenceFiltering,
    };
}
