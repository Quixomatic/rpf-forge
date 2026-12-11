import type { SpeechStatus } from '#src/shared/speech';
import { trpcClient, type RouterOutputs } from '@/lib/trpc';
import { createBrowserVoice } from './capture';
import { listAudioInputs, microphoneOrder, preferredMicrophoneId, rememberMicrophones } from './microphones';
import type { VoicePlatformFactory } from './session';

/**
 * Forge's voice platform: the browser capture (capture.ts) wired to the local server's `voice.*` procedures and
 * Settings › Voice. Lives in the lazy speech chunk with everything else here, so none of it loads while voice is off.
 */

/** Settings › Voice as the client reads it (forge.json `voice`). */
export type ClientVoiceSettings = RouterOutputs['voice']['settings'];

/** The settings read at the last recording's start (the capture's synchronous reads use them). */
let latest: ClientVoiceSettings | null = null;

/**
 * Reads the settings and the status, in that order (a recording's first step).
 * @returns the status
 */
async function fetchStatus(): Promise<SpeechStatus> {
    latest = await trpcClient.voice.settings.query();
    return trpcClient.voice.status.query();
}

/**
 * The device to record from: newly seen microphones join the saved order (saved back), then the first plugged-in one.
 * @returns the device id ('' for System default)
 */
async function chooseMicrophone(): Promise<string> {
    const devices = await listAudioInputs().catch(() => []);
    const order = microphoneOrder(latest?.microphones ?? []);
    const next = rememberMicrophones(order, devices);
    if (next !== order) void trpcClient.voice.updateSettings.mutate({ microphones: [...next] }).catch(() => undefined);
    return preferredMicrophoneId(next, devices);
}

/** The factory every session in the app uses (stable, so the session isn't recreated). */
export const forgeVoicePlatform: VoicePlatformFactory = (hooks) =>
    createBrowserVoice({
        ...hooks,
        getMicrophoneId: chooseMicrophone,
        getPreferences: () => ({
            language: latest?.language ?? 'auto',
            translateToEnglish: latest?.translateToEnglish ?? false,
            streaming: latest?.streaming ?? true,
        }),
        fetchStatus,
    });

/**
 * Whether this browser can record at all (media devices and AudioWorklet).
 */
export function canCaptureAudio(): boolean {
    return (
        typeof navigator !== 'undefined' &&
        !!navigator.mediaDevices?.getUserMedia &&
        typeof AudioWorkletNode !== 'undefined'
    );
}
