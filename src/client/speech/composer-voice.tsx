import * as React from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';
import { useOpenSettings } from '@/lib/settings-nav';
import { KEY_COMMANDS, keyFor, keyLabel, type KeyOverrides } from '@/lib/keybindings';
import type { PromptEditorHandle } from '@/components/chat/prompt-editor';
import { VOICE_RECORDING_LIMIT_SECONDS } from './controller';
import { useDictationShortcut, type DictationShortcutMode } from './shortcut';
import { useVoiceInput } from './use-voice-input';
import {
    VoiceErrorNote,
    VoiceMicButton,
    VoicePreview,
    VoiceRecordingPill,
    type VoiceDownloadProgress,
} from './voice-ui';

/**
 * The composer's voice input: the mic
 * beside Send (only while voice is on: this file is in the lazy speech chunk), the recording capsule in its place
 * while dictating, the live text above the footer, and the dictation shortcut. The final text goes into the draft at
 * the cursor. While a dictation runs the composer freezes and Send (or Enter) finishes it, then sends.
 */

/** What the composer reaches through while voice is on. */
export interface ComposerVoiceBridge {
    /**
     * Send while dictating: finishes, then sends once the text is in.
     * @param submit sends
     */
    submitAfterDictation: (submit: () => void) => void;
}

/** The dictation command's id in Settings › Keybindings. */
export const DICTATION_COMMAND = 'composer.dictation';

/**
 * The composer's voice input.
 * @param props.projectId the project
 * @param props.chatId the chat (the draft's owner with the project)
 * @param props.label the draft's name in the global indicator
 * @param props.editor the prompt editor
 * @param props.readText the draft's text now
 * @param props.presented false while Settings covers the composer
 * @param props.disabled no dictation now
 * @param props.controlsHost where the mic and the capsule render (the composer's footer, or its approval row)
 * @param props.previewHost where the live text renders (above the footer)
 * @param props.bridge receives the Send hook
 * @param props.onActiveChange a dictation started or ended (the composer freezes while one runs)
 * @param props.onPillChange the capsule shows or hides (the composer makes room for it)
 * @param props.onSubmitKey Enter while the composer is frozen
 */
export default function ComposerVoice({
    projectId,
    chatId,
    label,
    editor,
    readText,
    presented,
    disabled,
    controlsHost,
    previewHost,
    bridge,
    onActiveChange,
    onPillChange,
    onSubmitKey,
}: {
    projectId?: string;
    chatId?: string;
    label: string | null;
    editor: React.RefObject<PromptEditorHandle | null>;
    readText: () => string;
    presented: boolean;
    disabled?: boolean;
    controlsHost: HTMLElement | null;
    previewHost: HTMLElement | null;
    bridge: React.RefObject<ComposerVoiceBridge | null>;
    onActiveChange: (active: boolean) => void;
    onPillChange: (shown: boolean) => void;
    onSubmitKey: () => void;
}) {
    const trpc = useTRPC();
    const openSettings = useOpenSettings();
    const settings = useQuery(trpc.settings.get.queryOptions());
    const voiceSettings = useQuery({ ...trpc.voice.settings.queryOptions(), staleTime: 30_000 });
    const voice = useVoiceInput({
        ownerKey: `composer:${projectId ?? '-'}:${chatId ?? 'new'}`,
        label,
        disabled,
        presented,
        // The draft is only ever hidden by Settings over it: going back closes Settings.
        open: () => openSettings(null),
        readDraft: () => {
            const text = readText();
            const at = Math.min(editor.current?.caret() ?? text.length, text.length);
            return { text, selection: { start: at, end: at } };
        },
        commitDraft: (text, selection) => editor.current?.setText(text, selection.end),
    });
    const overrides = ((settings.data as { keybindings?: KeyOverrides } | undefined)?.keybindings ||
        []) as KeyOverrides;
    const command = KEY_COMMANDS.find((c) => c.id === DICTATION_COMMAND);
    const shortcut = command ? keyFor(command, overrides) : '';
    useDictationShortcut({
        voice,
        key: shortcut,
        mode: (voiceSettings.data?.shortcutMode ?? 'auto') as DictationShortcutMode,
        disabled,
    });
    const active = voice.blocksSubmission;
    const pill = voice.state.phase !== 'idle';
    React.useEffect(() => onActiveChange(active), [active, onActiveChange]);
    React.useEffect(() => onPillChange(pill), [pill, onPillChange]);
    React.useEffect(
        () => () => {
            onActiveChange(false);
            onPillChange(false);
        },
        [onActiveChange, onPillChange]
    );
    // The composer's Send goes through here while voice is on.
    const submitAfter = voice.submitAfterDictation;
    React.useLayoutEffect(() => {
        bridge.current = { submitAfterDictation: submitAfter };
    });
    React.useEffect(
        () => () => {
            bridge.current = null;
        },
        [bridge]
    );
    // Enter while the composer is frozen (focus left the editor): finish and send.
    React.useEffect(() => {
        if (!active) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.defaultPrevented) return;
            const t = e.target as Element | null;
            const inComposer = !!t?.closest?.('.composer-surface');
            if (t !== document.body && t !== document.documentElement && !inComposer) return;
            e.preventDefault();
            onSubmitKey();
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
    }, [active, onSubmitKey]);
    // "Downloading model N%" while a recording waits for its model.
    const preparing = voice.state.phase === 'preparing';
    const models = useQuery({
        ...trpc.voice.models.queryOptions(undefined),
        enabled: preparing,
        refetchInterval: preparing ? 1000 : false,
    });
    const selected = models.data?.models.find((m) => m.id === voiceSettings.data?.modelId);
    const progress: VoiceDownloadProgress =
        preparing && selected?.state === 'downloading'
            ? { downloaded: selected.downloaded ?? 0, total: selected.size }
            : null;
    if (!voice.session) return null;
    const shortcutLabel = shortcut ? keyLabel(shortcut) : null;
    return (
        <>
            {previewHost && voice.preview && createPortal(<VoicePreview preview={voice.preview} />, previewHost)}
            {previewHost &&
                voice.state.errorCode === 'engine-failed' &&
                voice.state.error &&
                createPortal(<VoiceErrorNote message={voice.state.error} />, previewHost)}
            {controlsHost &&
                createPortal(
                    <>
                        {/* The capsule's own room, so its parts give way by what is left for it. */}
                        {pill && (
                            <div className="@container/voice flex min-w-0 flex-1 justify-end">
                                <VoiceRecordingPill
                                    state={voice.state}
                                    progress={progress}
                                    level={voice.level}
                                    startedAt={voice.recordingStartedAt}
                                    limitSeconds={VOICE_RECORDING_LIMIT_SECONDS}
                                    disabled={disabled}
                                    finishShortcutLabel={shortcutLabel}
                                    cancelShortcutLabel="Esc"
                                    onStart={() => void voice.start()}
                                    onStop={() => void voice.stop()}
                                    onCancel={voice.cancel}
                                />
                            </div>
                        )}
                        {voice.available && (
                            <VoiceMicButton
                                state={voice.state}
                                shortcutLabel={shortcutLabel}
                                disabled={disabled}
                                onStart={() => void voice.start()}
                            />
                        )}
                    </>,
                    controlsHost
                )}
        </>
    );
}
