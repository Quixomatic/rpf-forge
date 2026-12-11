import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlertIcon, MicIcon, RefreshCwIcon } from 'lucide-react';
import { chooseSetupSpeechModel, speechModelDownloadPercent, type SpeechModelInfo } from '#src/shared/speech';
import { useTRPC } from '@/lib/trpc';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/form';
import { DialogContent, DialogRoot } from '@/components/ui/primitives';
import {
    isDefaultDeviceId,
    listMicrophones,
    microphoneOrder,
    preferMicrophone,
    preferredMicrophoneId,
    type BrowserMicrophone,
    type MicrophoneEntry,
} from './microphones';
import { LinkedMessage } from './voice-ui';

/**
 * Voice input's setup, run from Settings › Voice when the switch is turned on: step 1 picks the language and offers a model for it
 * (chooseSetupSpeechModel: the selected one, else the benchmark pick for that language on this machine's tier), with
 * its size, and downloads it with the silence detector (Silero) from Hugging Face, showing progress; once both verify,
 * voice input turns on. Step 2 picks the microphone.
 */

/** Language names in English ("German"). */
const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });

/**
 * A language code's name.
 * @param code the code (`auto`, `en`, `de`…)
 */
export function languageLabel(code: string): string {
    if (code === 'auto') return 'Auto-detect';
    try {
        return languageNames.of(code) ?? code;
    } catch {
        return code;
    }
}

/** The person's languages, most preferred first (two-letter codes). */
export function preferredLanguages(): string[] {
    return [...new Set((navigator.languages ?? [navigator.language]).map((t) => t.toLowerCase().split(/[-_]/)[0]!))];
}

/**
 * Bytes as "731 MB" / "1.7 GB".
 * @param bytes the size
 */
export function formatModelSize(bytes: number): string {
    const mb = bytes / 1024 / 1024;
    return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(mb))} MB`;
}

/**
 * A model's license, linked to its text.
 * @param props.model the model
 */
export function LicenseLink({ model }: { model: SpeechModelInfo }) {
    return (
        <a
            href={model.licenseUrl}
            target="_blank"
            rel="noreferrer"
            className="underline decoration-border underline-offset-2 hover:text-foreground"
            data-voice-license=""
        >
            {model.license}
        </a>
    );
}

/**
 * The setup dialog.
 * @param props.open shown
 * @param props.onClose closes it (the switch stays as the server has it)
 */
export function VoiceSetupWizard({ open, onClose }: { open: boolean; onClose: () => void }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const status = useQuery({ ...trpc.voice.status.queryOptions(), enabled: open });
    const settings = useQuery({ ...trpc.voice.settings.queryOptions(), enabled: open });
    const [step, setStep] = React.useState(0);
    const [downloading, setDownloading] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const catalog = useQuery({
        ...trpc.voice.models.queryOptions({ includeBenchmarks: true }),
        enabled: open,
        refetchInterval: downloading ? 1000 : false,
    });
    const updateSettings = useMutation(trpc.voice.updateSettings.mutationOptions());
    const download = useMutation(trpc.voice.download.mutationOptions());
    const cancelDownload = useMutation(trpc.voice.cancelDownload.mutationOptions());
    const select = useMutation(trpc.voice.select.mutationOptions());
    const enable = useMutation(trpc.voice.enable.mutationOptions());
    React.useEffect(() => {
        if (!open) return;
        setStep(0);
        setError(null);
    }, [open]);

    const s = status.data;
    const supported = s?.supported ? s : null;
    const models: SpeechModelInfo[] = catalog.data?.models ?? [];
    const language = settings.data?.language ?? 'auto';
    const preferred = React.useMemo(() => (open ? preferredLanguages() : []), [open]);
    const choice =
        supported && models.length
            ? chooseSetupSpeechModel(models, {
                  selectedModelId: supported.modelId,
                  intent: language,
                  preferred,
                  benchmarkTier: supported.benchmarkTier,
              })
            : undefined;
    const model = choice ? (models.find((m) => m.id === choice.model.id) ?? choice.model) : null;
    const languages = React.useMemo(
        () =>
            [...new Set(models.flatMap((m) => m.languages))].sort((a, b) =>
                languageLabel(a).localeCompare(languageLabel(b))
            ),
        [models]
    );
    const percent =
        model?.state === 'downloading' ? speechModelDownloadPercent(model.downloaded ?? 0, model.size) : null;

    /** Downloads the offered model and Silero, selects it, then turns voice input on. */
    const run = async () => {
        if (!model) return;
        setDownloading(true);
        setError(null);
        try {
            if (model.state !== 'installed') {
                const r = await download.mutateAsync({ modelId: model.id });
                if (r.cancelled) return;
            }
            const latest = await qc.fetchQuery(trpc.voice.models.queryOptions({ includeBenchmarks: true }));
            if (!latest.models.find((m) => m.id === model.id)?.active) await select.mutateAsync({ modelId: model.id });
            await enable.mutateAsync();
            await qc.invalidateQueries({ queryKey: trpc.voice.settings.queryKey() });
            await qc.invalidateQueries({ queryKey: trpc.voice.status.queryKey() });
            setStep(1);
        } catch (e) {
            setError((e as Error).message || 'Could not download the model. Check the connection and try again.');
        } finally {
            setDownloading(false);
            void catalog.refetch();
        }
    };

    return (
        <DialogRoot open={open} onOpenChange={(o) => !o && !downloading && onClose()}>
            {open && (
                <DialogContent
                    className="max-w-md"
                    title={step === 0 ? 'Set up voice input' : 'Voice input is ready'}
                    description={
                        step === 0
                            ? 'Download a speech model once. Your speech is transcribed on this computer; nothing is sent anywhere.'
                            : 'Pick a microphone, then press the mic in the composer and start talking.'
                    }
                    footer={
                        step === 0 ? (
                            <>
                                {downloading ? (
                                    <Button
                                        variant="outline"
                                        onClick={() => model && cancelDownload.mutate({ modelId: model.id })}
                                    >
                                        Cancel download
                                    </Button>
                                ) : (
                                    <Button variant="ghost" onClick={onClose}>
                                        Not now
                                    </Button>
                                )}
                                <Button
                                    disabled={!model || downloading}
                                    onClick={() => void run()}
                                    data-voice-setup-go=""
                                >
                                    {downloading
                                        ? 'Downloading…'
                                        : error
                                          ? 'Try again'
                                          : model?.state === 'installed'
                                            ? 'Turn on'
                                            : 'Download and turn on'}
                                </Button>
                            </>
                        ) : (
                            <Button onClick={onClose} data-voice-setup-done="">
                                Done
                            </Button>
                        )
                    }
                >
                    <div className="flex flex-col gap-3 text-sm" data-voice-setup={step}>
                        {step === 0 ? (
                            <>
                                <label className="grid gap-1.5">
                                    <span className="text-xs font-medium">Language you’ll speak</span>
                                    <Select
                                        aria-label="Transcription language"
                                        value={language}
                                        disabled={downloading}
                                        onChange={(v) =>
                                            updateSettings.mutate(
                                                { language: v },
                                                {
                                                    onSuccess: () =>
                                                        void qc.invalidateQueries({
                                                            queryKey: trpc.voice.settings.queryKey(),
                                                        }),
                                                }
                                            )
                                        }
                                        options={[
                                            { value: 'auto', label: 'Auto-detect' },
                                            ...languages.map((code) => ({ value: code, label: languageLabel(code) })),
                                        ]}
                                    />
                                </label>
                                {model ? (
                                    <div className="space-y-2.5 rounded-lg border border-border/70 bg-card/60 p-3">
                                        <div className="flex items-baseline justify-between gap-3">
                                            <h3 className="min-w-0 truncate font-medium">{model.name}</h3>
                                            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                                                {formatModelSize(model.size)}
                                            </span>
                                        </div>
                                        <p className="text-xs text-muted-foreground">
                                            {choice?.recommended && choice.language
                                                ? `Recommended for ${languageLabel(choice.language)}. `
                                                : ''}
                                            Includes a 1.2 MB silence detector. Downloaded from Hugging Face and checked
                                            against its known fingerprint.
                                        </p>
                                        <p className="text-xs text-muted-foreground">
                                            Model license: <LicenseLink model={model} />
                                        </p>
                                        {(downloading || model.state === 'verifying') && (
                                            <div role="status" className="space-y-1.5">
                                                <div
                                                    role="progressbar"
                                                    aria-label="Speech model download progress"
                                                    aria-valuemin={0}
                                                    aria-valuemax={100}
                                                    aria-valuenow={percent ?? undefined}
                                                    className="h-1 overflow-hidden rounded-full bg-muted"
                                                >
                                                    <div
                                                        className="h-full bg-primary transition-[width] duration-200"
                                                        style={{ width: `${percent ?? 0}%` }}
                                                    />
                                                </div>
                                                <p className="text-xs text-muted-foreground tabular-nums">
                                                    {model.state === 'verifying'
                                                        ? 'Verifying…'
                                                        : percent === null
                                                          ? 'Starting download…'
                                                          : `${percent}% downloaded`}
                                                </p>
                                            </div>
                                        )}
                                    </div>
                                ) : !s ? (
                                    <p className="text-muted-foreground">Loading transcription models…</p>
                                ) : !s.supported ? (
                                    <p className="text-destructive-foreground">
                                        <LinkedMessage text={s.reason} />
                                    </p>
                                ) : catalog.isPending ? (
                                    <p className="text-muted-foreground">Loading transcription models…</p>
                                ) : (
                                    <p className="text-muted-foreground">
                                        No model matches that language. Choose another language, or a model under Models
                                        below.
                                    </p>
                                )}
                                {error && (
                                    <p role="alert" className="flex items-start gap-1.5 text-destructive-foreground">
                                        <CircleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                                        {error}
                                    </p>
                                )}
                            </>
                        ) : (
                            <MicrophonePicker saved={settings.data?.microphones ?? []} />
                        )}
                    </div>
                </DialogContent>
            )}
        </DialogRoot>
    );
}

/**
 * Picks the microphone: the first of the saved order that is plugged in, or System default.
 * @param props.saved the saved order
 */
export function MicrophonePicker({ saved }: { saved: readonly MicrophoneEntry[] }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const update = useMutation(trpc.voice.updateSettings.mutationOptions());
    const [devices, setDevices] = React.useState<BrowserMicrophone[]>([]);
    const [loading, setLoading] = React.useState(false);
    const [problem, setProblem] = React.useState<string | null>(null);
    /** Lists the microphones again. */
    const refresh = React.useCallback(async () => {
        setLoading(true);
        const list = await listMicrophones().catch(() => null);
        if (list) {
            setDevices(list);
            setProblem(null);
        } else setProblem('Couldn’t list microphones. The system default still works.');
        setLoading(false);
    }, []);
    React.useEffect(() => {
        void refresh();
        const media = navigator.mediaDevices;
        media?.addEventListener?.('devicechange', refresh);
        return () => media?.removeEventListener?.('devicechange', refresh);
    }, [refresh]);
    const order = microphoneOrder(saved);
    const selected = preferredMicrophoneId(order, devices);
    const named = devices.filter((d) => !isDefaultDeviceId(d.deviceId));
    return (
        <div className="grid gap-1.5">
            <span className="text-xs font-medium">Microphone</span>
            <div className="flex items-center gap-2">
                <MicIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <Select
                    aria-label="Microphone"
                    className="min-w-0 flex-1"
                    value={selected ? `device:${selected}` : 'default'}
                    disabled={loading}
                    onChange={(value) => {
                        const deviceId = value.startsWith('device:') ? value.slice(7) : '';
                        const label = devices.find((d) => d.deviceId === deviceId)?.label ?? '';
                        const next = preferMicrophone(
                            order,
                            deviceId && !isDefaultDeviceId(deviceId)
                                ? { kind: 'device', deviceId, label }
                                : { kind: 'default' }
                        );
                        update.mutate(
                            { microphones: next },
                            {
                                onSuccess: () =>
                                    void qc.invalidateQueries({ queryKey: trpc.voice.settings.queryKey() }),
                            }
                        );
                    }}
                    options={[
                        { value: 'default', label: 'System default' },
                        ...named.map((d) => ({ value: `device:${d.deviceId}`, label: d.label })),
                    ]}
                />
                <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Refresh microphones"
                    disabled={loading}
                    onClick={() => void refresh()}
                >
                    <RefreshCwIcon className="size-3.5" />
                </Button>
            </div>
            {problem && <p className="text-xs text-muted-foreground">{problem}</p>}
        </div>
    );
}
