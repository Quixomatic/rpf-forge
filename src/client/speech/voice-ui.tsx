import * as React from 'react';
import { CheckIcon, CircleAlertIcon, MicIcon, RotateCcwIcon, Settings2Icon, XIcon } from 'lucide-react';
import { speechModelDownloadPercent } from '#src/shared/speech';
import { useOpenSettings } from '@/lib/settings-nav';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/activity';
import { Tip } from '@/components/ui/primitives';
import type { VoiceErrorCode, VoiceState } from './controller';
import { messageParts } from './message-links';
import type { SpeechStreamText } from '#src/shared/speech';

/**
 * Voice input's pieces of UI: the mic button, the recording capsule (Cancel, the red dot, elapsed time
 * against the limit, a 24-bar waveform, Finish), the error capsule (Record again / Retry / Settings) and the live
 * text box. Shared by the composer and the global indicator.
 */

/** A download in progress (the selected model, while a recording waits for it). */
export type VoiceDownloadProgress = { downloaded: number; total: number } | null;

/** Pointer-down on the pill's buttons keeps the editor's focus (and its caret). */
const keepFocus = (e: React.PointerEvent) => e.preventDefault();

/**
 * The status line of each phase.
 * @param state the controller's state
 * @param progress a model download, if one runs
 */
export function voiceStatusText(state: VoiceState, progress: VoiceDownloadProgress): string | null {
    switch (state.phase) {
        case 'idle':
            return null;
        case 'error':
            return state.error ?? 'Voice input failed';
        case 'preparing':
            return progress
                ? `Downloading model ${speechModelDownloadPercent(progress.downloaded, Math.max(1, progress.total))}%`
                : 'Starting…';
        case 'recording':
            return 'Recording';
        case 'transcribing':
            return 'Transcribing…';
    }
}

/**
 * Seconds as `m:ss`.
 * @param seconds the seconds
 */
export function formatVoiceElapsed(seconds: number): string {
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** The waveform's bar count. */
const BARS = 24;

/**
 * The 24-bar waveform: each new level enters on the right and the older ones slide left. Bars are styled directly
 * (no re-render per level).
 * @param props.level the newest level, 0…1
 */
export const VoiceWaveform = React.memo(function VoiceWaveform({ level }: { level: number }) {
    const bars = React.useRef<(HTMLSpanElement | null)[]>([]);
    const history = React.useRef<number[]>(Array(BARS).fill(0));
    const reduced = React.useMemo(
        () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches,
        []
    );
    React.useEffect(() => {
        const h = history.current;
        h.shift();
        h.push(level);
        bars.current.forEach((bar, i) => {
            if (!bar) return;
            const v = h[i] ?? 0;
            bar.style.opacity = String(0.3 + v * 0.55);
            bar.style.transform = `scaleY(${reduced ? 0.4 : Math.max(0.2, v)})`;
        });
    }, [level, reduced]);
    return (
        <div aria-hidden className="flex h-4 min-w-0 flex-1 items-center justify-end gap-0.5 overflow-hidden">
            {Array.from({ length: BARS }, (_, i) => (
                <span
                    key={i}
                    ref={(el) => {
                        bars.current[i] = el;
                    }}
                    className="h-full w-0.5 shrink-0 origin-center rounded-full bg-foreground opacity-35 transition-[transform,opacity] duration-100 ease-out motion-reduce:transition-none"
                    style={{ transform: `scaleY(${reduced ? 0.4 : 0.2})` }}
                />
            ))}
        </div>
    );
});

/**
 * The capsule every dictation state renders in.
 * @param props.tone error tints it
 */
export function VoicePill({ children, tone = 'default' }: { children: React.ReactNode; tone?: 'default' | 'error' }) {
    return (
        <div
            data-voice-pill={tone}
            className={cn(
                'flex h-8 max-w-72 min-w-0 flex-1 basis-0 items-center gap-1.5 rounded-full p-0.5 ring-1 ring-inset @max-[6rem]/voice:gap-0',
                tone === 'error'
                    ? 'bg-destructive/6 text-destructive-foreground ring-destructive/24'
                    : 'bg-muted/48 ring-border'
            )}
        >
            {children}
        </div>
    );
}

/**
 * The elapsed time (ticking from the shared start), the red dot and the waveform.
 * @param props.level the level
 * @param props.preparing still starting (grey dot, 0:00)
 * @param props.startedAt when the recording started
 * @param props.limitSeconds the limit shown after the time
 */
function RecordingStatus({
    level,
    preparing,
    startedAt,
    limitSeconds,
}: {
    level: number;
    preparing: boolean;
    startedAt: number | null;
    limitSeconds?: number;
}) {
    const [now, setNow] = React.useState(() => Date.now());
    React.useEffect(() => {
        if (preparing) return;
        const t = window.setInterval(() => setNow(Date.now()), 250);
        return () => window.clearInterval(t);
    }, [preparing]);
    const seconds = preparing || !startedAt ? 0 : Math.max(0, Math.floor((now - startedAt) / 1000));
    return (
        <>
            <span
                aria-hidden
                className={cn('size-2 shrink-0 rounded-full', preparing ? 'bg-muted-foreground/40' : 'bg-destructive')}
            />
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums" data-voice-elapsed="">
                {formatVoiceElapsed(seconds)}
                {limitSeconds !== undefined ? ` / ${formatVoiceElapsed(limitSeconds)}` : ''}
            </span>
            <div className="me-1.5 flex w-16 min-w-0 shrink grow">
                <VoiceWaveform level={preparing ? 0 : level} />
            </div>
        </>
    );
}

/**
 * A label with its shortcut, for tooltips.
 * @param label the label
 * @param shortcut the shortcut's label
 */
const withShortcut = (label: string, shortcut?: string | null) => (shortcut ? `${label} (${shortcut})` : label);

/**
 * The mic button (only while idle; the pill takes its place otherwise).
 * @param props.state the controller's state
 * @param props.shortcutLabel the dictation shortcut
 */
export function VoiceMicButton({
    state,
    shortcutLabel,
    disabled,
    onStart,
}: {
    state: VoiceState;
    shortcutLabel?: string | null;
    disabled?: boolean;
    onStart: () => void;
}) {
    if (state.phase !== 'idle') return null;
    return (
        <Tip label={withShortcut('Start voice input', shortcutLabel)} side="top">
            <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Start voice input"
                disabled={disabled}
                onPointerDown={keepFocus}
                onClick={() => !disabled && onStart()}
                data-voice-mic=""
            >
                <MicIcon />
            </Button>
        </Tip>
    );
}

/** The short labels of the error codes (the full message is the tooltip). */
const ERROR_LABELS: Record<VoiceErrorCode, string> = {
    'microphone-blocked': 'Mic blocked',
    'draft-unavailable': 'Draft unavailable',
    'already-recording': 'Already recording',
    unavailable: 'Voice input unavailable',
    'still-transcribing': 'Still transcribing',
    'language-unsupported': 'Language unsupported',
    'start-failed': 'Couldn’t start',
    interrupted: 'Recording interrupted',
    'finish-failed': 'Couldn’t finish',
    'transcription-failed': 'Transcription failed',
    'engine-failed': 'Speech engine stopped',
    'draft-changed': 'Draft changed',
    'no-speech': 'No speech heard',
    'microphone-failed': 'Mic failed',
    'microphone-disconnected': 'Mic disconnected',
};

/**
 * The error capsule: Dismiss, the short label (the message as its tooltip), then Record again / Retry / Settings.
 * @param props.state an error state
 */
export function VoiceErrorPill({
    state,
    disabled,
    cancelShortcutLabel,
    onRetry,
    onDismiss,
}: {
    state: VoiceState;
    disabled?: boolean;
    cancelShortcutLabel?: string | null;
    onRetry: () => void;
    onDismiss: () => void;
}) {
    const openSettings = useOpenSettings();
    const message = state.error ?? 'Voice input failed';
    const toSettings = state.errorAction === 'settings';
    const ActionIcon = toSettings ? Settings2Icon : RotateCcwIcon;
    const action = toSettings
        ? { label: 'Open voice settings', text: 'Settings' }
        : state.errorCode === 'transcription-failed'
          ? { label: 'Retry transcription', text: 'Retry' }
          : state.errorCode === 'engine-failed'
            ? { label: 'Try voice input again', text: 'Try again' }
            : { label: 'Record again', text: 'Record again' };
    return (
        <VoicePill tone="error">
            <Tip label={withShortcut('Dismiss', cancelShortcutLabel)} side="top">
                <Button
                    variant="ghost"
                    size="icon-sm"
                    className="rounded-full"
                    aria-label="Dismiss voice input error"
                    onPointerDown={keepFocus}
                    onClick={onDismiss}
                >
                    <XIcon />
                </Button>
            </Tip>
            <Tip label={message} side="top">
                <span
                    tabIndex={0}
                    role="status"
                    aria-label={message}
                    className="flex min-w-0 items-center gap-1.5 overflow-hidden rounded-sm text-xs font-medium outline-none @max-[6rem]/voice:sr-only focus-visible:ring-2 focus-visible:ring-ring"
                    data-voice-error={state.errorCode ?? ''}
                >
                    <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
                    <span className="truncate">
                        {state.errorCode ? ERROR_LABELS[state.errorCode] : 'Voice input failed'}
                    </span>
                </span>
            </Tip>
            {state.errorAction ? (
                <Button
                    variant="outline"
                    size="xs"
                    className="ms-auto rounded-full"
                    aria-label={action.label}
                    disabled={disabled}
                    onPointerDown={keepFocus}
                    onClick={() => {
                        if (toSettings) {
                            onDismiss();
                            openSettings('voice');
                        } else onRetry();
                    }}
                >
                    {/* Too narrow for the words: the icon alone (the button keeps its name). */}
                    <ActionIcon className="hidden @max-[13rem]/voice:block" />
                    <span className="@max-[13rem]/voice:hidden">{action.text}</span>
                </Button>
            ) : (
                <span aria-hidden className="w-1.5 shrink-0" />
            )}
        </VoicePill>
    );
}

/**
 * The capsule while a dictation runs (and the error capsule after a failure); nothing while idle.
 * @param props.state the controller's state
 * @param props.progress a model download, if one runs
 * @param props.level the level
 * @param props.startedAt when the recording started
 * @param props.limitSeconds the limit shown after the time
 */
export function VoiceRecordingPill({
    state,
    progress = null,
    level,
    startedAt,
    limitSeconds,
    disabled,
    finishShortcutLabel,
    cancelShortcutLabel,
    onStart,
    onStop,
    onCancel,
}: {
    state: VoiceState;
    progress?: VoiceDownloadProgress;
    level: number;
    startedAt: number | null;
    limitSeconds?: number;
    disabled?: boolean;
    finishShortcutLabel?: string | null;
    cancelShortcutLabel?: string | null;
    onStart: () => void;
    onStop: () => void;
    onCancel: () => void;
}) {
    if (state.phase === 'idle') return null;
    if (state.phase === 'error')
        return (
            <VoiceErrorPill
                state={state}
                disabled={disabled}
                cancelShortcutLabel={cancelShortcutLabel}
                onRetry={onStart}
                onDismiss={onCancel}
            />
        );
    const status = voiceStatusText(state, progress);
    const recording = state.phase === 'recording';
    const starting = state.phase === 'preparing' && progress === null;
    const timed = starting || recording;
    return (
        <VoicePill>
            <Tip label={withShortcut('Cancel voice input', cancelShortcutLabel)} side="top">
                <Button
                    variant="ghost"
                    size="icon-sm"
                    className="rounded-full"
                    aria-label="Cancel voice input"
                    onPointerDown={keepFocus}
                    onClick={onCancel}
                    data-voice-cancel=""
                >
                    <XIcon />
                </Button>
            </Tip>
            <div
                className={cn('flex min-w-0 flex-1 items-center gap-2 overflow-hidden', !timed && 'pe-2.5')}
                role="status"
                aria-live={recording ? 'off' : 'polite'}
                aria-label={status ?? undefined}
                data-voice-phase={state.phase}
            >
                {timed ? (
                    <>
                        {starting && <span className="sr-only">{status}</span>}
                        <RecordingStatus
                            level={level}
                            preparing={starting}
                            startedAt={startedAt}
                            limitSeconds={limitSeconds}
                        />
                    </>
                ) : (
                    <>
                        <Spinner size="sm" muted className="shrink-0" />
                        <span className="min-w-0 truncate text-xs text-muted-foreground">{status}</span>
                    </>
                )}
            </div>
            {timed && (
                <Tip label={withShortcut('Finish voice input', finishShortcutLabel)} side="top">
                    <Button
                        size="icon-sm"
                        className="rounded-full"
                        aria-label="Finish voice input"
                        disabled={starting}
                        onPointerDown={keepFocus}
                        onClick={onStop}
                        data-voice-finish=""
                    >
                        {starting ? <Spinner size="sm" /> : <CheckIcon />}
                    </Button>
                </Tip>
            )}
        </VoicePill>
    );
}

/**
 * A message with its web addresses as links (they open in the person's browser).
 * @param props.text the message
 */
export function LinkedMessage({ text }: { text: string }) {
    return messageParts(text).map((part, i) =>
        part.href ? (
            <a
                key={i}
                href={part.href}
                target="_blank"
                rel="noreferrer"
                className="font-medium wrap-anywhere text-foreground underline underline-offset-2"
            >
                {part.text}
            </a>
        ) : (
            part.text
        )
    );
}

/**
 * An error's whole message, above the footer, with its links clickable: for failures the person has to do something
 * about (the speech engine stopped). Other errors fit the capsule's short label.
 * @param props.message the message
 */
export function VoiceErrorNote({ message }: { message: string }) {
    return (
        <div className="@container/note">
            {/* In a very narrow card it scrolls early, so the capsule below stays on screen. */}
            <p
                role="alert"
                data-voice-error-note=""
                className="max-h-48 overflow-y-auto rounded-lg border border-destructive/24 bg-destructive/6 px-3 py-2 @max-[10rem]/note:max-h-16 @max-[10rem]/note:px-2 @max-[10rem]/note:py-1 text-xs leading-relaxed wrap-anywhere text-foreground"
            >
                <LinkedMessage text={message} />
            </p>
        </div>
    );
}

/**
 * The live text while recording: committed words, then the tentative ones muted. Pinned to its newest line.
 * @param props.preview the text
 */
export function VoicePreview({ preview }: { preview: SpeechStreamText | null }) {
    if (!preview || (!preview.committed && !preview.tentative)) return null;
    return (
        <div
            aria-label="Live transcription"
            data-voice-preview=""
            className="flex max-h-32 flex-col-reverse overflow-y-auto rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-sm leading-relaxed break-words whitespace-pre-wrap"
        >
            <div>
                <span>{preview.committed}</span>
                {preview.committed &&
                preview.tentative &&
                !/\s$/.test(preview.committed) &&
                !/^\s/.test(preview.tentative)
                    ? ' '
                    : ''}
                <span className="text-muted-foreground">{preview.tentative}</span>
            </div>
        </div>
    );
}
