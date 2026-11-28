import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
    SearchIcon,
    XIcon,
    BotIcon,
    ChartNoAxesColumnIcon,
    FolderTreeIcon,
    InfoIcon,
    KeyboardIcon,
    PaletteIcon,
    ServerIcon,
    Settings2Icon,
    StethoscopeIcon,
    FileDiffIcon,
    SparklesIcon,
    ScaleIcon,
    type LucideIcon,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { setUi, useUi, type Theme } from '@/lib/ui-state';
import { cn, relTime } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { AppModal, AppModalClose } from '@/components/app-modal';
import { Badge, Kbd } from '@/components/ui/primitives';

/**
 * Settings (design §3.7): a section list on the left, grouped rows on the right. F0 has General, Appearance and a
 * first Providers section; the full provider flow (add-provider dialog, test, /models, prices) is F6.
 */

const SECTIONS: { id: string; label: string; icon: LucideIcon; group: string }[] = [
    { id: 'general', label: 'General', icon: Settings2Icon, group: 'Forge' },
    { id: 'appearance', label: 'Appearance', icon: PaletteIcon, group: 'Forge' },
    { id: 'providers', label: 'Providers and models', icon: BotIcon, group: 'Agent' },
    { id: 'usage', label: 'Usage', icon: ChartNoAxesColumnIcon, group: 'Agent' },
    { id: 'instances', label: 'Instances', icon: ServerIcon, group: 'rpf' },
    { id: 'projects', label: 'Projects', icon: FolderTreeIcon, group: 'rpf' },
    { id: 'doctor', label: 'Doctor', icon: StethoscopeIcon, group: 'rpf' },
    { id: 'skills', label: 'Skills', icon: SparklesIcon, group: 'rpf' },
    { id: 'keybindings', label: 'Keybindings', icon: KeyboardIcon, group: 'More' },
    { id: 'diffs', label: 'Diffs', icon: FileDiffIcon, group: 'More' },
    { id: 'about', label: 'About and updates', icon: InfoIcon, group: 'More' },
    { id: 'licenses', label: 'Open-source licenses', icon: ScaleIcon, group: 'More' },
];

export function SettingsPage({ section, onSection }: { section: string; onSection: (id: string) => void }) {
    const groups = [...new Set(SECTIONS.map((s) => s.group))];
    const [query, setQuery] = React.useState('');
    const searchRef = React.useRef<HTMLInputElement>(null);
    const shown = SECTIONS.filter((s) => !query || s.label.toLowerCase().includes(query.toLowerCase()));
    // "/" focuses the settings search, as in the reference settings page.
    React.useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            const t = e.target as HTMLElement;
            if (e.key === '/' && !/INPUT|TEXTAREA/.test(t.tagName) && !t.isContentEditable) {
                e.preventDefault();
                searchRef.current?.focus();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, []);
    const cur = SECTIONS.find((s) => s.id === section) || SECTIONS[0]!;
    return (
        <div className="relative flex min-h-0 flex-1">
            <nav className="flex w-60 shrink-0 flex-col border-e bg-sidebar text-sidebar-foreground">
                <div className="flex flex-col gap-2 p-2">
                    <div className="flex h-8 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground focus-within:bg-sidebar-row-hover hover:bg-sidebar-row-hover hover:text-sidebar-foreground">
                        <SearchIcon className="size-4 shrink-0 text-sidebar-muted-foreground/80" />
                        <input
                            ref={searchRef}
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            onKeyDown={(e) => e.key === 'Escape' && setQuery('')}
                            placeholder="Search"
                            aria-label="Search settings"
                            className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-sidebar-muted-foreground"
                        />
                        {query ? (
                            <button
                                aria-label="Clear settings search"
                                onClick={() => setQuery('')}
                                className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                            >
                                <XIcon className="size-3" />
                            </button>
                        ) : (
                            <Kbd>/</Kbd>
                        )}
                    </div>
                    {query && shown.length === 0 && (
                        <p role="status" className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground">
                            No settings found
                        </p>
                    )}
                    <div className="flex flex-col gap-4">
                        {groups
                            .filter((g) => shown.some((s) => s.group === g))
                            .map((g) => (
                                <div key={g} className="flex flex-col gap-1">
                                    <h3 className="px-2 text-xs font-medium text-sidebar-muted-foreground/80">{g}</h3>
                                    <div className="flex flex-col gap-px">
                                        {shown
                                            .filter((s) => s.group === g)
                                            .map((s) => (
                                                <button
                                                    type="button"
                                                    key={s.id}
                                                    onClick={() => onSection(s.id)}
                                                    aria-current={s.id === cur.id ? 'page' : undefined}
                                                    className={cn(
                                                        'flex h-8 w-full items-center gap-2 rounded-[var(--control-radius)] px-2.5 text-left text-sm outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
                                                        s.id === cur.id && 'bg-sidebar-row-active font-medium'
                                                    )}
                                                >
                                                    <s.icon className="size-4 shrink-0 text-sidebar-icon" />
                                                    <span className="truncate">{s.label}</span>
                                                </button>
                                            ))}
                                    </div>
                                </div>
                            ))}
                    </div>
                </div>
            </nav>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <header className="flex h-12 shrink-0 items-center gap-3 border-b ps-5 pe-2">
                    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-2 text-sm font-medium">
                        <span className="text-muted-foreground">Settings</span>
                        <span className="text-icon-muted">/</span>
                        <span className="truncate">{cur.label}</span>
                    </nav>
                    <div className="ms-auto flex shrink-0 items-center gap-1">
                        <AppModalClose />
                    </div>
                </header>
                <div className="fade-top min-h-0 flex-1 overflow-y-auto">
                    <div className="mx-auto flex max-w-4xl flex-col gap-8 px-5 pt-6 pb-12 sm:px-6">
                        {cur.id === 'general' && <General />}
                        {cur.id === 'appearance' && <Appearance />}
                        {cur.id === 'providers' && <Providers />}
                        {!['general', 'appearance', 'providers'].includes(cur.id) && (
                            <Section title={cur.label}>
                                <Row
                                    title="Coming in a later phase"
                                    description="This section is part of the approved design and lands with its phase."
                                />
                            </Section>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}

/** A titled group of rows. */
function Section({ title, children, action }: { title: string; children: React.ReactNode; action?: React.ReactNode }) {
    return (
        <section className="space-y-2.5">
            <div className="flex items-center px-3 sm:px-4">
                <h2 className="text-base font-semibold">{title}</h2>
                <div className="ml-auto">{action}</div>
            </div>
            <div className="overflow-hidden rounded-xl border border-border/60 bg-card/40 shadow-xs/5 [&>*+*]:border-t [&>*+*]:border-border/50">
                {children}
            </div>
        </section>
    );
}

/** One settings row: title and description left, the control right. */
function Row({
    title,
    description,
    children,
}: {
    title: React.ReactNode;
    description?: React.ReactNode;
    children?: React.ReactNode;
}) {
    return (
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-8 px-3 py-3 sm:px-4">
            <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">{title}</div>
                {description && (
                    <div className="mt-0.5 max-w-2xl text-xs leading-normal text-muted-foreground">{description}</div>
                )}
            </div>
            <div className="flex max-w-[28rem] min-w-0 justify-end">{children}</div>
        </div>
    );
}

function General() {
    const trpc = useTRPC();
    const meta = useQuery(trpc.meta.queryOptions());
    return (
        <Section title="General">
            <Row title="rpf home" description="Profiles, keys, projects and chats live here (RPFORGE_HOME moves it).">
                <code className="font-mono text-xs break-all text-muted-foreground">{meta.data?.home}</code>
            </Row>
            <Row title="Key store" description="Model keys are encrypted in the same store as instance credentials.">
                <span className="text-xs text-muted-foreground">
                    {meta.data?.keyStore ? meta.data.keyStore.keySource : 'unavailable (keys can’t be saved)'}
                </span>
            </Row>
            <Row title="Version">
                <span className="text-xs text-muted-foreground tabular-nums">rpf {meta.data?.version}</span>
            </Row>
        </Section>
    );
}

function Appearance() {
    const ui = useUi();
    const opts: { id: Theme; label: string }[] = [
        { id: 'system', label: 'System' },
        { id: 'light', label: 'Light' },
        { id: 'dark', label: 'Dark' },
    ];
    return (
        <Section title="Appearance">
            <Row title="Theme" description="Follow the system, or always light or dark.">
                <div className="inline-flex rounded-[var(--control-radius)] border border-input p-0.5">
                    {opts.map((o) => (
                        <button
                            key={o.id}
                            onClick={() => setUi({ theme: o.id })}
                            className={cn(
                                'h-6 rounded-md px-2.5 text-xs',
                                ui.theme === o.id
                                    ? 'bg-accent font-medium'
                                    : 'text-muted-foreground hover:text-foreground'
                            )}
                        >
                            {o.label}
                        </button>
                    ))}
                </div>
            </Row>
        </Section>
    );
}

const KIND_LABEL: Record<string, string> = {
    anthropic: 'Anthropic API',
    openai: 'OpenAI',
    google: 'Google',
    zai: 'z.ai',
    'openai-compatible': 'OpenAI-compatible',
    'claude-subscription': 'Claude subscription',
    mock: 'Replay (development)',
};

function Providers() {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const s = useQuery(trpc.settings.get.queryOptions());
    const meta = useQuery(trpc.meta.queryOptions());
    const save = useMutation(
        trpc.settings.saveConnection.mutationOptions({
            onSuccess: () => qc.invalidateQueries({ queryKey: trpc.settings.get.queryKey() }),
        })
    );
    const setDefault = useMutation(
        trpc.settings.setDefault.mutationOptions({
            onSuccess: () => qc.invalidateQueries({ queryKey: trpc.settings.get.queryKey() }),
        })
    );
    const def = s.data?.defaults.chat;
    const hasClaude = s.data?.connections.some((c) => c.kind === 'claude-subscription');
    const claude = useQuery({ ...trpc.claude.status.queryOptions(), enabled: !!hasClaude });
    const refresh = useMutation(trpc.claude.refresh.mutationOptions());
    // The first look at a Claude connection runs the probe (no API request; the reference app's status check).
    React.useEffect(() => {
        if (hasClaude && claude.data?.status === 'unknown' && !refresh.isPending) refresh.mutate();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [hasClaude, claude.data?.status]);
    return (
        <>
            <Section
                title="Providers and models"
                action={
                    !hasClaude ? (
                        <Button
                            size="xs"
                            variant="outline"
                            onClick={() =>
                                save.mutate({
                                    connection: {
                                        id: 'claude',
                                        kind: 'claude-subscription',
                                        name: 'Claude',
                                        enabled: true,
                                        models: [],
                                    },
                                })
                            }
                        >
                            Add Claude subscription
                        </Button>
                    ) : meta.data?.devMock && !s.data?.connections.some((c) => c.kind === 'mock') ? (
                        <Button
                            size="xs"
                            variant="outline"
                            onClick={() =>
                                save.mutate({
                                    connection: {
                                        id: 'replay',
                                        kind: 'mock',
                                        name: 'Replay',
                                        enabled: true,
                                        models: [],
                                    },
                                })
                            }
                        >
                            Add the replay model
                        </Button>
                    ) : null
                }
            >
                {s.data?.connections.length === 0 && (
                    <Row
                        title="No providers yet"
                        description="The full Add provider flow (keys, sign-in, models, test) arrives in F6."
                    />
                )}
                {s.data?.connections.map((c) => (
                    <div key={c.id} className="px-3 py-3 sm:px-4">
                        <div className="flex items-center gap-2">
                            <span className="text-sm font-medium">{c.name}</span>
                            <Badge variant="outline">{KIND_LABEL[c.kind]}</Badge>
                            {c.kind === 'claude-subscription' ? (
                                <span className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
                                    <span
                                        className={cn(
                                            'size-1.5 rounded-full',
                                            claude.data?.status === 'ready'
                                                ? 'bg-success'
                                                : claude.data?.status === 'error'
                                                  ? 'bg-destructive'
                                                  : 'bg-warning'
                                        )}
                                    />
                                    {refresh.isPending ? 'Checking provider status' : claude.data?.headline}
                                    {claude.data?.version && <code>v{claude.data.version}</code>}
                                    <Button size="xs" variant="ghost" onClick={() => refresh.mutate()}>
                                        Refresh
                                    </Button>
                                </span>
                            ) : (
                                <span className="ml-auto text-xs text-muted-foreground">
                                    {c.needsKey ? c.key.set ? <>● Key set ••••{c.key.last4}</> : '○ No key' : '● Ready'}
                                    {c.checkedAt && ` · checked ${relTime(c.checkedAt)} ago`}
                                </span>
                            )}
                        </div>
                        {c.kind === 'claude-subscription' && claude.data?.message && (
                            <p className="mt-1 text-xs text-muted-foreground">
                                {claude.data.message}
                                {claude.data.advisory && ` · ${claude.data.advisory}`}
                            </p>
                        )}
                        <div className="mt-2 flex flex-wrap gap-1.5">
                            {c.models.map((m) => {
                                const isDef = def?.connectionId === c.id && def.model === m.id;
                                return (
                                    <button
                                        key={m.id}
                                        onClick={() =>
                                            setDefault.mutate({
                                                which: 'chat',
                                                model: { connectionId: c.id, model: m.id },
                                            })
                                        }
                                        className={cn(
                                            'h-6 rounded-md border px-2 text-xs',
                                            isDef
                                                ? 'border-primary/40 bg-primary/8 text-foreground'
                                                : 'text-muted-foreground hover:text-foreground'
                                        )}
                                        title={isDef ? 'The default chat model' : 'Make this the default chat model'}
                                    >
                                        {m.name || m.id}
                                        {isDef && ' ★'}
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                ))}
            </Section>
        </>
    );
}

/** Settings in the app modal, over the current page (`?settings=<section>`). */
export function SettingsModal({
    section,
    onSection,
    onClose,
}: {
    section: string;
    onSection: (id: string) => void;
    onClose: () => void;
}) {
    return (
        <AppModal label="Settings" onClose={onClose}>
            <SettingsPage section={section} onSection={onSection} />
        </AppModal>
    );
}
