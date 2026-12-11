import * as React from 'react';
import { IDLE_VOICE_STATE, voiceBlocksSubmission, type VoiceState } from './controller';
import { canCaptureAudio, forgeVoicePlatform } from './runtime';
import {
    presentVoiceOwner,
    useRetainedVoiceSession,
    useVoiceActivity,
    useVoiceSnapshot,
    type VoiceSession,
    type VoiceTarget,
} from './session';
import type { SpeechStreamText } from '#src/shared/speech';

/**
 * An editor's voice input: holds the shared session, makes this editor's target from its latest props, and gives the
 * editor its own view of the session (a recording that belongs to another draft reads as idle here, and leaves no mic).
 */

/** What an editor gives. */
export interface VoiceInputOptions {
    /** The draft's owner (`composer:<project>:<chat>`). */
    ownerKey: string;
    /** The target's name in the global indicator. */
    label: string | null;
    disabled?: boolean;
    /** False while the editor is out of sight (Settings over it), so the global indicator shows its recording. */
    presented?: boolean;
    /** Brings the editor back on screen (the indicator's label). */
    open?: () => void;
    readDraft: () => { text: string; selection: { start: number; end: number } };
    commitDraft: (text: string, selection: { start: number; end: number }) => void;
}

/** An editor's view of voice input. */
export interface VoiceInput {
    session: VoiceSession | null;
    /** The mic can be offered (the browser can record, no other target's dictation runs). */
    available: boolean;
    state: VoiceState;
    preview: SpeechStreamText | null;
    level: number;
    recordingStartedAt: number | null;
    blocksSubmission: boolean;
    start: () => Promise<void>;
    stop: () => Promise<void>;
    cancel: () => void;
    /**
     * Send while dictating: finishes, then sends once the text is in; sends at once when nothing runs.
     * @param submit sends
     */
    submitAfterDictation: (submit: () => void) => void;
}

/**
 * Voice input for one editor.
 * @param o the editor's draft access and identity
 */
export function useVoiceInput(o: VoiceInputOptions): VoiceInput {
    const session = useRetainedVoiceSession(forgeVoicePlatform);
    const snapshot = useVoiceSnapshot(session);
    const owns = snapshot.target?.ownerKey === o.ownerKey;
    const activity = useVoiceActivity(session, o.ownerKey);
    const state = owns ? snapshot.state : IDLE_VOICE_STATE;
    const busyElsewhere = !owns && voiceBlocksSubmission(snapshot.state);
    const latest = React.useRef(o);
    React.useLayoutEffect(() => {
        latest.current = o;
    });
    const mounted = React.useRef(false);
    React.useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            session?.ownerChanged(latest.current.ownerKey);
        };
    }, [session]);
    // The editor tells the global indicator its draft is on screen.
    React.useEffect(
        () => (o.presented === false ? undefined : presentVoiceOwner(o.ownerKey)),
        [o.ownerKey, o.presented]
    );
    // Another draft in the same editor: a recording of the old one stops.
    const previousOwner = React.useRef(o.ownerKey);
    React.useEffect(() => {
        const previous = previousOwner.current;
        previousOwner.current = o.ownerKey;
        if (previous !== o.ownerKey) session?.ownerChanged(previous);
        else if (o.disabled && session?.ownerKey === o.ownerKey) session.cancel();
    }, [o.ownerKey, o.disabled, session]);

    const target = React.useCallback((): VoiceTarget => {
        const owner = latest.current.ownerKey;
        // The draft is reachable only while this editor shows its owner.
        const live = () => mounted.current && latest.current.ownerKey === owner;
        return {
            ownerKey: owner,
            label: latest.current.label,
            open: latest.current.open ?? null,
            readDraft: () => (live() ? latest.current.readDraft() : null),
            commitDraft: (text, selection) => {
                if (live() && !latest.current.disabled) latest.current.commitDraft(text, selection);
            },
        };
    }, []);
    // A remounted editor takes over its draft's running recording.
    React.useEffect(() => {
        if (session?.ownerKey === o.ownerKey && voiceBlocksSubmission(session.state)) session.adopt(target());
    }, [session, o.ownerKey, target]);

    const start = React.useCallback(async () => {
        if (latest.current.disabled || !session || voiceBlocksSubmission(session.state)) return;
        await session.start(target());
    }, [session, target]);

    return {
        session,
        available: !!session && !busyElsewhere && canCaptureAudio(),
        state,
        preview: state.phase === 'recording' || state.phase === 'transcribing' ? activity.preview : null,
        level: activity.level,
        recordingStartedAt: owns ? snapshot.recordingStartedAt : null,
        blocksSubmission: voiceBlocksSubmission(state),
        start,
        stop: () => (owns && session ? session.stop() : Promise.resolve()),
        cancel: () => {
            if (owns) session?.cancel();
        },
        submitAfterDictation: (submit) => {
            if (!session || !voiceBlocksSubmission(state)) return submit();
            if (state.phase === 'preparing') return;
            session.queueSubmission(latest.current.ownerKey, submit);
        },
    };
}
