import { Button } from '@/components/ui/button';
import { VOICE_RECORDING_LIMIT_SECONDS } from './controller';
import { forgeVoicePlatform } from './runtime';
import { useRetainedVoiceSession, useVoiceActivity, useVoiceOwnerPresented, useVoiceSnapshot } from './session';
import { VoiceRecordingPill } from './voice-ui';

/**
 * The global voice indicator: while the draft a dictation belongs to is off screen (Settings covers the composer), a
 * pill at the top of the window names it and lets the person finish, cancel, or go back to it.
 */
export default function GlobalVoiceIndicator() {
    const session = useRetainedVoiceSession(forgeVoicePlatform);
    const { state, target, recordingStartedAt } = useVoiceSnapshot(session);
    const presented = useVoiceOwnerPresented(target?.ownerKey ?? null);
    const { level } = useVoiceActivity(presented ? null : session, target?.ownerKey ?? null);
    if (!session || !target || state.phase === 'idle' || presented) return null;
    return (
        <div className="pointer-events-none fixed inset-x-0 top-3 z-[120] flex justify-center px-4">
            <div
                className="pointer-events-auto flex max-w-full items-center gap-1 rounded-full border bg-popover p-0.5 shadow-lg/5 [-webkit-app-region:no-drag]"
                data-voice-indicator=""
            >
                <Button
                    size="sm"
                    variant="ghost"
                    className="min-w-0 shrink rounded-full"
                    disabled={!target.open}
                    onClick={() => target.open?.()}
                >
                    <span className="truncate">{target.label ?? 'Chat draft'}</span>
                </Button>
                <VoiceRecordingPill
                    state={state}
                    level={level}
                    startedAt={recordingStartedAt}
                    limitSeconds={VOICE_RECORDING_LIMIT_SECONDS}
                    onStart={() => void session.start(target)}
                    onStop={() => void session.stop()}
                    onCancel={() => session.cancel()}
                />
            </div>
        </div>
    );
}
