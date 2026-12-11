import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from './trpc';

/**
 * Voice input's door in the main bundle: whether Settings › Voice › Voice input (on this
 * computer) is on, and the lazy pieces that only load once it is (src/client/speech/). While voice is off the composer
 * has no mic and none of the speech code is fetched. Settings › Voice is its own lazy chunk:
 * it loads when the section opens (setup runs from there, before voice is on).
 */

/**
 * Whether voice input is on (forge.json `voice.enabled`; the live `settings` event refreshes it).
 * @returns true once it is on
 */
export function useVoiceOn(): boolean {
    const trpc = useTRPC();
    const q = useQuery({ ...trpc.voice.settings.queryOptions(), staleTime: 30_000 });
    return !!q.data?.enabled;
}

/** The composer's mic, pill, live text and dictation shortcut. */
export const ComposerVoice = React.lazy(() => import('@/speech/composer-voice'));
/** The pill shown while the dictated draft is off screen. */
export const GlobalVoiceIndicator = React.lazy(() => import('@/speech/global-indicator'));
/** Settings › Voice. */
export const VoiceSettings = React.lazy(() => import('@/speech/voice-settings'));
