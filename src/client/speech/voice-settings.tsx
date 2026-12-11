import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
    ArrowDownIcon,
    ArrowUpIcon,
    AudioLinesIcon,
    CheckIcon,
    DownloadIcon,
    LanguagesIcon,
    RefreshCwIcon,
    SearchIcon,
    StarIcon,
    Trash2Icon,
    UnlinkIcon,
    XIcon,
} from 'lucide-react';
import {
    effectiveSpeechLanguage,
    recommendSpeechModels,
    speechModelDownloadPercent,
    type SpeechCustomWords,
    type SpeechModelInfo,
    type SpeechRecommendationRole,
} from '#src/shared/speech';
import { useTRPC } from '@/lib/trpc';
import { KEY_COMMANDS, keyFor, keyLabel, type KeyOverrides } from '@/lib/keybindings';
import { cn } from '@/lib/utils';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input, Select, Switch } from '@/components/ui/form';
import { Badge, DialogContent, DialogRoot, Tip } from '@/components/ui/primitives';
import { SettingsRow, SettingsSection } from '@/pages/settings-providers';
import {
    forgetMicrophone,
    listMicrophones,
    microphoneKey,
    microphoneOrder,
    moveMicrophone,
    rememberMicrophones,
    type BrowserMicrophone,
    type MicrophoneEntry,
} from './microphones';
import { browseSpeechModels, type SpeechModelSort } from './model-browser';
import { formatModelSize, languageLabel, LicenseLink, preferredLanguages, VoiceSetupWizard } from './setup-wizard';
import { LinkedMessage } from './voice-ui';

/**
 * Settings › Voice: the switch
 * **Voice input (on this computer)** (off by default; turning it on runs the setup wizard, which downloads the pack
 * and turns it on once the model and Silero verify; off unloads the model and keeps the files), the pack and **Remove
 * voice pack**, then the controls: microphone order and shortcut mode; language, translate, silence filtering,
 * streaming, filler words, hardware and unload; the model browser (sorts, download, remove, link from a folder); and
 * personal words. A lazy chunk of its own: it loads when the section opens.
 */

/** Where the desktop app is downloaded (its latest release). */
const DESKTOP_DOWNLOAD_URL = 'https://github.com/Quixomatic/rpf-desktop/releases/latest';

/** The unload choices. */
const UNLOAD: { value: string; label: string }[] = [
    { value: 'never', label: 'Never' },
    { value: 'immediately', label: 'Immediately' },
    { value: 'min_2', label: 'After 2 minutes' },
    { value: 'min_5', label: 'After 5 minutes' },
    { value: 'min_10', label: 'After 10 minutes' },
    { value: 'min_15', label: 'After 15 minutes' },
    { value: 'hour_1', label: 'After 1 hour' },
];

/** The shortcut modes and their hints. */
const SHORTCUT_MODES: Record<'auto' | 'hold' | 'toggle', { label: string; hint: string }> = {
    auto: { label: 'Automatic', hint: 'Tap to start and stop, or hold to talk and release to finish' },
    hold: { label: 'Hold to talk', hint: 'Recording runs while you hold the shortcut' },
    toggle: { label: 'Toggle', hint: 'Press once to start and again to finish' },
};

/** Settings › Voice. */
export default function VoiceSettingsSection() {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const status = useQuery(trpc.voice.status.queryOptions());
    const settings = useQuery(trpc.voice.settings.queryOptions());
    const [wizard, setWizard] = React.useState(false);
    const [confirmRemove, setConfirmRemove] = React.useState(false);
    const [problem, setProblem] = React.useState('');
    /** Refreshes everything voice. */
    const refresh = React.useCallback(async () => {
        await Promise.all([
            qc.invalidateQueries({ queryKey: trpc.voice.status.queryKey() }),
            qc.invalidateQueries({ queryKey: trpc.voice.settings.queryKey() }),
            qc.invalidateQueries({ queryKey: trpc.voice.models.queryKey() }),
        ]);
    }, [qc, trpc]);
    const onError = { onError: (e: { message: string }) => setProblem(e.message), onSettled: () => void refresh() };
    const disable = useMutation(trpc.voice.disable.mutationOptions(onError));
    const removePack = useMutation(trpc.voice.removePack.mutationOptions(onError));
    const update = useMutation(
        trpc.voice.updateSettings.mutationOptions({
            onError: (e) => setProblem(e.message),
            onSuccess: () => void qc.invalidateQueries({ queryKey: trpc.voice.settings.queryKey() }),
        })
    );
    const s = status.data;
    const v = settings.data;
    const on = !!v?.enabled;
    const supported = s?.supported ? s : null;
    const packReady = !!supported && supported.state !== 'missing-model' && supported.silenceModelReady;

    /**
     * The switch: on runs setup (language, model, download, microphone; with the pack already installed it offers
     * that model and only turns on), off unloads.
     * @param next the switch's new state
     */
    const toggle = (next: boolean) => {
        setProblem('');
        if (!next) return disable.mutate();
        setWizard(true);
    };

    return (
        <div className="flex flex-col gap-8" data-voice-settings={on ? 'on' : 'off'}>
            <SettingsSection title="Voice">
                <SettingsRow
                    title="Voice input (on this computer)"
                    description={
                        s && !s.supported ? (
                            <LinkedMessage text={s.reason} />
                        ) : (
                            'Dictate into the composer. Your speech is turned into text on this computer: no audio or text leaves it, and nothing is billed.'
                        )
                    }
                >
                    {s && !s.supported && s.needsDesktopApp ? (
                        <a
                            href={DESKTOP_DOWNLOAD_URL}
                            target="_blank"
                            rel="noreferrer"
                            className={buttonVariants({ size: 'sm', variant: 'outline' })}
                        >
                            <DownloadIcon /> Get the desktop app
                        </a>
                    ) : (
                        <Switch
                            checked={on}
                            aria-label="Voice input (on this computer)"
                            disabled={!supported || disable.isPending}
                            onCheckedChange={(c) => toggle(!!c)}
                            data-voice-switch=""
                        />
                    )}
                </SettingsRow>
                {supported && (
                    <SettingsRow
                        title="Voice pack"
                        description={
                            packReady
                                ? `${supported.model} (${formatModelSize(supported.size)}) and the silence detector are installed${on ? '' : ' (voice input is off; the files stay until you remove them)'}.`
                                : `${supported.model} isn’t downloaded yet. Turning voice input on downloads the model you pick and the silence detector from Hugging Face.`
                        }
                    >
                        <Button
                            size="sm"
                            variant="destructive-outline"
                            // Anything downloaded (a model other than the selected one counts) can be removed.
                            disabled={(!packReady && !supported.silenceModelReady) || removePack.isPending}
                            onClick={() => setConfirmRemove(true)}
                        >
                            <Trash2Icon /> Remove voice pack
                        </Button>
                    </SettingsRow>
                )}
                {problem && (
                    <div className="px-3 py-2 text-xs text-destructive-foreground sm:px-4" role="alert">
                        {problem}
                    </div>
                )}
            </SettingsSection>
            {on && supported && v && (
                <>
                    <InputSection
                        microphones={v.microphones}
                        mode={v.shortcutMode}
                        onMode={(m) => update.mutate({ shortcutMode: m })}
                    />
                    <SettingsSection title="Transcription">
                        <SettingsRow
                            title="Language"
                            description={
                                supported.languages.length === 1
                                    ? `${supported.model} uses one fixed language.`
                                    : supported.supportsLanguageDetection
                                      ? `${supported.model} detects the language automatically.`
                                      : 'The language you speak.'
                            }
                        >
                            <Select
                                size="xs"
                                aria-label="Transcription language"
                                className="max-w-64"
                                value={v.language}
                                onChange={(language) => update.mutate({ language })}
                                options={[
                                    {
                                        value: 'auto',
                                        label:
                                            v.language === 'auto' &&
                                            effectiveSpeechLanguage(supported, 'auto') !== 'auto'
                                                ? `Auto (${languageLabel(effectiveSpeechLanguage(supported, 'auto'))})`
                                                : 'Auto',
                                    },
                                    ...[...supported.languages]
                                        .sort((a, b) => languageLabel(a).localeCompare(languageLabel(b)))
                                        .map((code) => ({ value: code, label: languageLabel(code) })),
                                ]}
                            />
                        </SettingsRow>
                        {supported.supportsTranslation && (
                            <SettingsRow
                                title="Translate to English"
                                description="Speak any language and get English text."
                            >
                                <Switch
                                    checked={v.translateToEnglish}
                                    aria-label="Translate to English"
                                    onCheckedChange={(c) => update.mutate({ translateToEnglish: !!c })}
                                />
                            </SettingsRow>
                        )}
                        <SettingsRow
                            title="Silence filtering"
                            description="Skip silence and background noise before transcribing."
                        >
                            <Switch
                                checked={v.silenceFiltering}
                                aria-label="Silence filtering"
                                onCheckedChange={(c) => update.mutate({ silenceFiltering: !!c })}
                            />
                        </SettingsRow>
                        <SettingsRow
                            title="Streaming transcription"
                            description={
                                supported.supportsStreaming
                                    ? 'Show words as you speak, before the recording finishes.'
                                    : 'This model doesn’t stream natively; it previews your words in chunks.'
                            }
                        >
                            <Switch
                                checked={v.streaming}
                                disabled={!supported.supportsStreaming}
                                aria-label="Streaming transcription"
                                onCheckedChange={(c) => update.mutate({ streaming: !!c })}
                            />
                        </SettingsRow>
                        <SettingsRow title="Remove filler words" description="Drop “um” and “uh” from transcripts.">
                            <Switch
                                checked={v.removeFillerWords}
                                aria-label="Remove filler words"
                                onCheckedChange={(c) => update.mutate({ removeFillerWords: !!c })}
                            />
                        </SettingsRow>
                        <SettingsRow title="Hardware" description="Auto uses this computer’s GPU when it has one.">
                            <Select
                                size="xs"
                                aria-label="Transcription hardware"
                                className="max-w-64"
                                value={v.acceleration}
                                onChange={(acceleration) => update.mutate({ acceleration })}
                                options={[
                                    { value: 'auto', label: 'Auto' },
                                    { value: 'cpu', label: 'CPU' },
                                    ...supported.gpuDevices.map((g) => ({ value: `gpu:${g.id}`, label: g.name })),
                                ]}
                            />
                        </SettingsRow>
                        <SettingsRow title="Unload model" description="Release the model’s memory after it sits idle.">
                            <Select
                                size="xs"
                                aria-label="Unload model"
                                className="max-w-64"
                                value={v.unloadTimeout}
                                onChange={(t) => update.mutate({ unloadTimeout: t as never })}
                                options={UNLOAD}
                            />
                        </SettingsRow>
                    </SettingsSection>
                </>
            )}
            {supported && <ModelBrowser onProblem={setProblem} />}
            {on && v && (
                <SettingsSection title="Dictionary">
                    <SettingsRow
                        title="Your dictionary"
                        description="Names and terms to spell your way, saved on this computer."
                    />
                    <DictionaryEditor
                        words={v.customWords}
                        onChange={(customWords) => update.mutate({ customWords })}
                    />
                </SettingsSection>
            )}
            <VoiceSetupWizard
                open={wizard}
                onClose={() => {
                    setWizard(false);
                    void refresh();
                }}
            />
            <DialogRoot open={confirmRemove} onOpenChange={setConfirmRemove}>
                {confirmRemove && (
                    <DialogContent
                        title="Remove the voice pack?"
                        description="Every downloaded speech model and the silence detector are deleted, and voice input turns off. Files you linked from elsewhere stay where they are."
                        footer={
                            <>
                                <Button variant="ghost" onClick={() => setConfirmRemove(false)}>
                                    Keep it
                                </Button>
                                <Button
                                    variant="destructive"
                                    onClick={() => {
                                        setConfirmRemove(false);
                                        removePack.mutate();
                                    }}
                                >
                                    Remove voice pack
                                </Button>
                            </>
                        }
                    />
                )}
            </DialogRoot>
        </div>
    );
}

/**
 * Input: the microphone order and the dictation shortcut.
 * @param props.microphones the saved order
 * @param props.mode the shortcut mode
 * @param props.onMode changes it
 */
function InputSection({
    microphones,
    mode,
    onMode,
}: {
    microphones: readonly MicrophoneEntry[];
    mode: 'auto' | 'hold' | 'toggle';
    onMode: (m: 'auto' | 'hold' | 'toggle') => void;
}) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const settings = useQuery(trpc.settings.get.queryOptions());
    const update = useMutation(
        trpc.voice.updateSettings.mutationOptions({
            onSuccess: () => void qc.invalidateQueries({ queryKey: trpc.voice.settings.queryKey() }),
        })
    );
    const [devices, setDevices] = React.useState<BrowserMicrophone[]>([]);
    const order = microphoneOrder(microphones);
    /**
     * Saves a new order.
     * @param next the order
     */
    const save = (next: readonly MicrophoneEntry[]) => update.mutate({ microphones: [...next] });
    /** Lists the microphones again and remembers new ones. */
    const refresh = async () => {
        const list = await listMicrophones().catch(() => []);
        setDevices(list);
        const next = rememberMicrophones(order, list);
        if (next !== order) save(next);
    };
    React.useEffect(() => {
        void refresh();
        // Only on mount: refresh saves, which changes `microphones`.
    }, []);
    const command = KEY_COMMANDS.find((c) => c.id === 'composer.dictation');
    const overrides = ((settings.data as { keybindings?: KeyOverrides } | undefined)?.keybindings ||
        []) as KeyOverrides;
    const key = command ? keyFor(command, overrides) : '';
    return (
        <SettingsSection title="Input">
            <SettingsRow title="Microphone" description="Voice input uses the first connected microphone in this list.">
                <Tip label="Refresh microphones">
                    <Button
                        size="icon-sm"
                        variant="outline"
                        aria-label="Refresh microphones"
                        onClick={() => void refresh()}
                    >
                        <RefreshCwIcon />
                    </Button>
                </Tip>
            </SettingsRow>
            <ol className="flex flex-col gap-px px-3 pb-3 sm:px-4" data-voice-microphones="">
                {order.map((entry, i) => {
                    const key = microphoneKey(entry);
                    const connected = entry.kind === 'default' || devices.some((d) => d.deviceId === entry.deviceId);
                    return (
                        <li key={key} className="flex h-8 items-center gap-2 rounded-md px-2 text-sm odd:bg-muted/40">
                            <span className="w-4 text-xs text-muted-foreground tabular-nums">{i + 1}</span>
                            <span className="min-w-0 flex-1 truncate">
                                {entry.kind === 'default' ? 'System default' : entry.label || 'Microphone'}
                            </span>
                            {!connected && <Badge variant="outline">Not connected</Badge>}
                            <Button
                                size="icon-xs"
                                variant="ghost"
                                aria-label="Move up"
                                disabled={i === 0}
                                onClick={() => save(moveMicrophone(order, key, -1))}
                            >
                                <ArrowUpIcon />
                            </Button>
                            <Button
                                size="icon-xs"
                                variant="ghost"
                                aria-label="Move down"
                                disabled={i === order.length - 1}
                                onClick={() => save(moveMicrophone(order, key, 1))}
                            >
                                <ArrowDownIcon />
                            </Button>
                            <Button
                                size="icon-xs"
                                variant="ghost"
                                aria-label="Forget this microphone"
                                disabled={entry.kind === 'default'}
                                onClick={() => save(forgetMicrophone(order, key))}
                            >
                                <XIcon />
                            </Button>
                        </li>
                    );
                })}
            </ol>
            <SettingsRow
                title="Dictation shortcut"
                description={`${SHORTCUT_MODES[mode].hint}. The key is ${key ? keyLabel(key) : 'unassigned'} (Settings › Keybindings › Dictate).`}
            >
                <Select
                    size="xs"
                    aria-label="Dictation shortcut mode"
                    className="max-w-48"
                    value={mode}
                    onChange={(m) => onMode(m as 'auto' | 'hold' | 'toggle')}
                    options={(Object.keys(SHORTCUT_MODES) as (keyof typeof SHORTCUT_MODES)[]).map((m) => ({
                        value: m,
                        label: SHORTCUT_MODES[m].label,
                    }))}
                />
            </SettingsRow>
        </SettingsSection>
    );
}

/** The sort labels. */
const SORTS: { id: SpeechModelSort; label: string }[] = [
    { id: 'recommended', label: 'Recommended' },
    { id: 'size', label: 'Smallest' },
    { id: 'accuracy', label: 'Most accurate' },
    { id: 'speed', label: 'Fastest' },
];

/**
 * Models: the model browser (search, language, sort, downloaded only), each model with download, use, remove; and
 * link a model already on disk.
 * @param props.onProblem reports a failed action
 */
function ModelBrowser({ onProblem }: { onProblem: (message: string) => void }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const status = useQuery(trpc.voice.status.queryOptions());
    // Polled once a second while a download runs.
    const [started, setStarted] = React.useState(false);
    const models = useQuery({
        ...trpc.voice.models.queryOptions({ includeBenchmarks: true }),
        refetchInterval: (q) =>
            started || q.state.data?.models.some((m) => m.state === 'downloading' || m.state === 'verifying')
                ? 1000
                : false,
    });
    const list = React.useMemo(() => models.data?.models ?? [], [models.data]);
    const refresh = () => {
        void qc.invalidateQueries({ queryKey: trpc.voice.models.queryKey() });
        void qc.invalidateQueries({ queryKey: trpc.voice.status.queryKey() });
    };
    const opts = { onError: (e: { message: string }) => onProblem(e.message), onSettled: refresh };
    const download = useMutation(trpc.voice.download.mutationOptions(opts));
    const cancel = useMutation(trpc.voice.cancelDownload.mutationOptions(opts));
    const select = useMutation(trpc.voice.select.mutationOptions(opts));
    const remove = useMutation(trpc.voice.remove.mutationOptions(opts));
    const link = useMutation(trpc.voice.link.mutationOptions(opts));
    const [search, setSearch] = React.useState('');
    const [sort, setSort] = React.useState<SpeechModelSort>('recommended');
    const [downloadedOnly, setDownloadedOnly] = React.useState(false);
    const [path, setPath] = React.useState('');
    const allLanguages = React.useMemo(
        () =>
            [...new Set(list.flatMap((m) => m.languages))].sort((a, b) =>
                languageLabel(a).localeCompare(languageLabel(b))
            ),
        [list]
    );
    const [picked, setPicked] = React.useState<string | null>(null);
    const fallback = preferredLanguages().find((l) => allLanguages.includes(l)) ?? '';
    const language = picked ?? fallback;
    const languages = language ? [language] : [];
    const tier = status.data?.supported ? status.data.benchmarkTier : undefined;
    const picks = recommendSpeechModels(list, languages, tier);
    const shown = browseSpeechModels(
        list,
        { search, languages, downloadedOnly, sort, accuracyLanguage: language || 'en', tier },
        picks
    );
    // The selected model always shows, even when the filters hide it.
    const active = list.find((m) => m.active);
    const rows = active && !shown.includes(active) ? [active, ...shown] : shown;
    return (
        <SettingsSection title="Models">
            <SettingsRow
                title="Speech models"
                description={`Downloaded from Hugging Face and checked against known fingerprints. Each model has its own license. Grades and seconds per 30 s come from Handy’s reference ${tier === 'cpu' ? 'CPU' : 'GPU'} benchmarks, not your computer.`}
            />
            <div className="flex flex-wrap items-center gap-2 px-3 pb-3 sm:px-4">
                <div className="relative min-w-48 flex-1">
                    <SearchIcon className="pointer-events-none absolute top-1/2 left-2 z-10 size-3.5 -translate-y-1/2 text-muted-foreground" />
                    <Input
                        size="compact"
                        className="ps-5"
                        placeholder="Search models"
                        aria-label="Search transcription models"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                    />
                </div>
                <Select
                    size="xs"
                    aria-label="Filter by language"
                    className="w-40"
                    value={language || 'all'}
                    onChange={(l) => setPicked(l === 'all' ? '' : l)}
                    options={[
                        { value: 'all', label: 'All languages' },
                        ...allLanguages.map((code) => ({ value: code, label: languageLabel(code) })),
                    ]}
                />
                <Select
                    size="xs"
                    aria-label="Sort models"
                    className="w-36"
                    value={sort}
                    onChange={(s) => setSort(s as SpeechModelSort)}
                    options={SORTS.map((s) => ({ value: s.id, label: s.label }))}
                />
                <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Switch checked={downloadedOnly} onCheckedChange={(c) => setDownloadedOnly(!!c)} />
                    Downloaded only
                </label>
            </div>
            <div className="border-t border-border/50" data-voice-models="">
                {models.isPending ? (
                    <p className="px-4 py-6 text-center text-xs text-muted-foreground">Loading models…</p>
                ) : rows.length === 0 ? (
                    <p className="px-4 py-6 text-center text-xs text-muted-foreground">No models match.</p>
                ) : (
                    <ul className="divide-y divide-border/50">
                        {rows.map((m) => (
                            <ModelCard
                                key={m.id}
                                model={m}
                                role={picks.get(m.id)}
                                language={language}
                                tier={tier}
                                busy={download.isPending || select.isPending || remove.isPending}
                                onDownload={() => {
                                    setStarted(true);
                                    download.mutate({ modelId: m.id }, { onSettled: () => setStarted(false) });
                                }}
                                onCancel={() => cancel.mutate({ modelId: m.id })}
                                onSelect={() => select.mutate({ modelId: m.id })}
                                onRemove={() => remove.mutate({ modelId: m.id })}
                            />
                        ))}
                    </ul>
                )}
            </div>
            <form
                className="flex items-center gap-2 border-t border-border/50 px-3 py-3 sm:px-4"
                onSubmit={(e) => {
                    e.preventDefault();
                    if (path.trim()) link.mutate({ path: path.trim() }, { onSuccess: () => setPath('') });
                }}
            >
                <Input
                    size="compact"
                    className="min-w-0 flex-1"
                    aria-label="Path to a model file or folder already on this computer"
                    placeholder="Already downloaded elsewhere? Paste the model file or folder path"
                    value={path}
                    onChange={(e) => setPath(e.target.value)}
                />
                <Button size="sm" variant="outline" type="submit" disabled={!path.trim() || link.isPending}>
                    Use existing
                </Button>
            </form>
        </SettingsSection>
    );
}

/**
 * One model: name, badges, description, facts, progress and its actions.
 * @param props.model the model
 * @param props.role its benchmark pick, if any
 * @param props.language the language its accuracy is shown for
 * @param props.tier the benchmark tier its speed is shown for
 */
function ModelCard({
    model,
    role,
    language,
    tier,
    busy,
    onDownload,
    onCancel,
    onSelect,
    onRemove,
}: {
    model: SpeechModelInfo;
    role?: SpeechRecommendationRole;
    language: string;
    tier: 'cpu' | 'accelerated' | undefined;
    busy: boolean;
    onDownload: () => void;
    onCancel: () => void;
    onSelect: () => void;
    onRemove: () => void;
}) {
    const downloading = model.state === 'downloading' || model.state === 'verifying';
    const percent = speechModelDownloadPercent(model.downloaded ?? 0, model.size);
    const grade = language ? model.benchmark?.accuracy[language]?.grade : undefined;
    const speed = tier ? model.benchmark?.secondsPer30s[tier] : undefined;
    const facts = [
        model.languages.length > 1
            ? `${model.languages.length} languages`
            : languageLabel(model.languages[0] ?? 'auto'),
        formatModelSize(model.size),
        ...(grade ? [`${languageLabel(language)} ${grade}`] : []),
        ...(speed != null ? [`${speed.toFixed(1)} s per 30 s`] : []),
    ];
    return (
        <li
            className="flex flex-col gap-2.5 px-3 py-3 sm:flex-row sm:items-start sm:gap-4 sm:px-4"
            data-voice-model={model.id}
        >
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm leading-5 font-medium">{model.name}</span>
                    {role && (
                        <Badge variant={role === 'recommended' ? 'success' : 'outline'}>
                            <StarIcon className="size-3" />
                            {role === 'recommended' ? 'Recommended' : role === 'faster' ? 'Faster' : 'More accurate'}
                        </Badge>
                    )}
                    {model.supportsStreaming && (
                        <Tip label="Shows words as you speak, before the recording finishes.">
                            <Badge variant="outline">
                                <AudioLinesIcon className="size-3" /> Live preview
                            </Badge>
                        </Tip>
                    )}
                    {model.supportsTranslation && (
                        <Tip label="Can write English text from speech in another language (Translate to English).">
                            <Badge variant="outline">
                                <LanguagesIcon className="size-3" /> Translate
                            </Badge>
                        </Tip>
                    )}
                </div>
                {model.description && (
                    <p className="mt-0.5 text-xs leading-normal text-muted-foreground">{model.description}</p>
                )}
                {model.linkedFrom && (
                    <p className="mt-0.5 text-2xs break-all text-muted-foreground">
                        Using your file at {model.linkedFrom}
                    </p>
                )}
                <p className="mt-1 text-2xs text-muted-foreground tabular-nums">
                    {facts.join(' · ')} · <LicenseLink model={model} />
                </p>
                {downloading && (
                    <div className="mt-2">
                        <div
                            role="progressbar"
                            aria-label={`${model.name} download progress`}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={percent}
                            className="h-1 overflow-hidden rounded-full bg-muted"
                        >
                            <div
                                className="h-full bg-primary transition-[width] duration-200"
                                style={{ width: `${percent}%` }}
                            />
                        </div>
                        <p className="mt-1 text-2xs text-muted-foreground">
                            {model.state === 'verifying' ? 'Verifying download…' : `${percent}% downloaded`}
                        </p>
                    </div>
                )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
                {downloading ? (
                    <Button
                        size="icon-sm"
                        variant="outline"
                        aria-label={`Cancel ${model.name} download`}
                        onClick={onCancel}
                    >
                        <XIcon className="size-3.5" />
                    </Button>
                ) : model.state === 'downloadable' ? (
                    <Button size="sm" variant="outline" disabled={busy} onClick={onDownload}>
                        <DownloadIcon /> Download
                    </Button>
                ) : model.active ? (
                    <Button size="sm" variant="secondary" disabled>
                        <CheckIcon /> Selected
                    </Button>
                ) : (
                    <Button size="sm" variant="outline" disabled={busy} onClick={onSelect}>
                        Use model
                    </Button>
                )}
                {model.state === 'installed' && (
                    <Tip
                        label={
                            model.linkedFrom
                                ? `Stop using your ${model.name} file; the file stays on disk`
                                : `Delete ${model.name}`
                        }
                    >
                        <Button
                            size="icon-sm"
                            variant="outline"
                            disabled={busy}
                            aria-label={model.linkedFrom ? `Unlink ${model.name}` : `Delete ${model.name}`}
                            onClick={onRemove}
                        >
                            {model.linkedFrom ? <UnlinkIcon /> : <Trash2Icon />}
                        </Button>
                    </Tip>
                )}
            </div>
        </li>
    );
}

/**
 * The personal dictionary: terms, each with the misspellings ("aliases") that become it.
 * @param props.words the saved words
 * @param props.onChange saves a new list
 */
function DictionaryEditor({
    words,
    onChange,
}: {
    words: SpeechCustomWords;
    onChange: (words: SpeechCustomWords) => void;
}) {
    const [draft, setDraft] = React.useState('');
    const [aliasFor, setAliasFor] = React.useState<string | null>(null);
    const [alias, setAlias] = React.useState('');
    const key = (s: string) => s.trim().toLowerCase();
    const known = new Set(words.flatMap((w) => [w.term, ...w.aliases].map(key)));
    /** Adds the typed terms (comma separated). */
    const add = () => {
        const fresh = draft
            .split(',')
            .map((t) => t.trim().slice(0, 50))
            .filter((t, i, all) => t && !known.has(key(t)) && all.findIndex((x) => key(x) === key(t)) === i);
        if (fresh.length) onChange([...words, ...fresh.map((term) => ({ term, aliases: [] }))].slice(0, 100));
        setDraft('');
    };
    return (
        <div className="flex flex-col gap-2 px-3 pb-3 sm:px-4" data-voice-dictionary="">
            <form
                className="flex items-center gap-2"
                onSubmit={(e) => {
                    e.preventDefault();
                    add();
                }}
            >
                <Input
                    size="compact"
                    className="min-w-0 flex-1"
                    aria-label="Add a word or phrase to your dictionary"
                    placeholder="Add words, separated by commas"
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                />
                <Button size="sm" variant="outline" type="submit" disabled={!draft.trim() || words.length >= 100}>
                    Add
                </Button>
            </form>
            {words.length > 0 && (
                <ul className="flex flex-col gap-px">
                    {words.map((w) => (
                        <li
                            key={w.term}
                            className="flex min-h-8 flex-wrap items-center gap-1.5 rounded-md px-2 py-1 odd:bg-muted/40"
                        >
                            <span className="text-sm font-medium">{w.term}</span>
                            {w.aliases.map((a) => (
                                <Badge key={a} variant="outline" className="gap-0.5 pe-0.5">
                                    {a}
                                    <button
                                        type="button"
                                        aria-label={`Remove ${a}`}
                                        className="inline-flex size-3.5 items-center justify-center rounded-sm hover:bg-accent"
                                        onClick={() =>
                                            onChange(
                                                words.map((x) =>
                                                    x.term === w.term
                                                        ? { ...x, aliases: x.aliases.filter((y) => y !== a) }
                                                        : x
                                                )
                                            )
                                        }
                                    >
                                        <XIcon className="size-2.5" />
                                    </button>
                                </Badge>
                            ))}
                            {aliasFor === w.term ? (
                                <form
                                    className="flex items-center gap-1"
                                    onSubmit={(e) => {
                                        e.preventDefault();
                                        const a = alias.trim().slice(0, 50);
                                        if (a && !known.has(key(a)) && w.aliases.length < 8)
                                            onChange(
                                                words.map((x) =>
                                                    x.term === w.term ? { ...x, aliases: [...x.aliases, a] } : x
                                                )
                                            );
                                        setAlias('');
                                        setAliasFor(null);
                                    }}
                                >
                                    <Input
                                        size="compact"
                                        autoFocus
                                        className="h-6 w-36"
                                        aria-label={`Alias for ${w.term}`}
                                        placeholder="Misspelling"
                                        value={alias}
                                        onChange={(e) => setAlias(e.target.value)}
                                        onBlur={() => setAliasFor(null)}
                                    />
                                </form>
                            ) : (
                                <Button
                                    size="xs"
                                    variant="ghost-muted"
                                    disabled={w.aliases.length >= 8}
                                    onClick={() => {
                                        setAlias('');
                                        setAliasFor(w.term);
                                    }}
                                >
                                    Alias
                                </Button>
                            )}
                            <Button
                                size="icon-xs"
                                variant="ghost"
                                className={cn('ms-auto')}
                                aria-label={`Remove ${w.term}`}
                                onClick={() => onChange(words.filter((x) => x.term !== w.term))}
                            >
                                <XIcon />
                            </Button>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}
