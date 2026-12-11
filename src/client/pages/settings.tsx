import * as React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { DEFAULT_SYNC_INTERVAL, SYNC_INTERVALS } from '#src/shared/sync-interval';
import {
    SearchIcon,
    XIcon,
    BotIcon,
    ChartNoAxesColumnIcon,
    FolderTreeIcon,
    InfoIcon,
    KeyboardIcon,
    MicIcon,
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
import { cn } from '@/lib/utils';
import { modKey } from '@/lib/follow-ups';
import { Switch } from '@/components/ui/form';
import { revealSetting, searchSettings, settingTargetId, type SettingsSearchItem } from '@/lib/settings-search';
import { AppModal, AppModalClose } from '@/components/app-modal';
import { Kbd } from '@/components/ui/primitives';
import { VoiceSettings } from '@/lib/voice';
import { ProvidersSettings } from './settings-providers';
import { InstancesSettings } from './settings-instances';
import {
    AboutSettings,
    DiffsSettings,
    DoctorSettings,
    SkillsSettings,
    KeybindingsSettings,
    LicensesSettings,
    ProjectsSettings,
} from './settings-sections';

/**
 * Settings (design §3.7): a section list on the left, grouped rows on the right, in the app modal. The sections live
 * in settings-providers.tsx, settings-instances.tsx and settings-sections.tsx.
 */

const SECTIONS: { id: string; label: string; icon: LucideIcon; group: string }[] = [
    { id: 'general', label: 'General', icon: Settings2Icon, group: 'Forge' },
    { id: 'appearance', label: 'Appearance', icon: PaletteIcon, group: 'Forge' },
    { id: 'voice', label: 'Voice', icon: MicIcon, group: 'Forge' },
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
    const shown = SECTIONS;
    // Searching lists rows from inside the sections (the reference app's settings search) instead of the nav.
    const labels = React.useMemo(() => Object.fromEntries(SECTIONS.map((s) => [s.id, s.label])), []);
    const results = searchSettings(query, labels);
    const [active, setActive] = React.useState(0);
    const activeIndex = Math.min(active, Math.max(results.length - 1, 0));
    // A picked row waits here until its section has rendered, then scrolls into view and pulses.
    const [pendingTarget, setPendingTarget] = React.useState<string | null>(null);
    React.useEffect(() => {
        if (!pendingTarget) return;
        // Sections that load data render their rows a moment later: retry briefly.
        let tries = 0;
        const t = setInterval(() => {
            if (revealSetting(pendingTarget) || ++tries > 20) {
                clearInterval(t);
                setPendingTarget(null);
            }
        }, 50);
        return () => clearInterval(t);
    }, [pendingTarget, section]);
    /** Opens a result: its section, then its row. */
    const pick = (item: SettingsSearchItem) => {
        setQuery('');
        setActive(0);
        onSection(item.section);
        if (item.target) setPendingTarget(item.target);
    };
    const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Escape' && query) {
            // Esc clears the search first; only an empty search lets Esc close Settings.
            e.preventDefault();
            e.stopPropagation();
            setQuery('');
            return;
        }
        if (!results.length) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const n = results.length;
            setActive((activeIndex + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
        } else if (e.key === 'Enter') {
            e.preventDefault();
            pick(results[activeIndex]!);
        }
    };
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
                            onChange={(e) => {
                                setQuery(e.target.value);
                                setActive(0);
                            }}
                            onKeyDown={onSearchKey}
                            placeholder="Search"
                            aria-label="Search settings"
                            role="combobox"
                            aria-expanded={!!query && results.length > 0}
                            aria-controls={results.length ? 'settings-search-results' : undefined}
                            aria-activedescendant={results[activeIndex] ? `settings-result-${activeIndex}` : undefined}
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
                    {query && results.length === 0 && (
                        <p role="status" className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground">
                            No settings found
                        </p>
                    )}
                    {query ? (
                        <div
                            id={results.length ? 'settings-search-results' : undefined}
                            role={results.length ? 'listbox' : undefined}
                            aria-label="Settings search results"
                            className="flex flex-col gap-px"
                        >
                            {results.map((r, i) => {
                                const Icon = SECTIONS.find((s) => s.id === r.section)?.icon || Settings2Icon;
                                return (
                                    <button
                                        type="button"
                                        key={r.id}
                                        id={`settings-result-${i}`}
                                        role="option"
                                        aria-selected={i === activeIndex}
                                        tabIndex={-1}
                                        onMouseMove={() => setActive(i)}
                                        onClick={() => pick(r)}
                                        className={cn(
                                            'flex min-h-10 w-full items-start gap-2 rounded-[var(--control-radius)] px-2.5 py-1.5 text-left outline-none hover:bg-sidebar-row-hover',
                                            i === activeIndex && 'bg-sidebar-row-selected'
                                        )}
                                    >
                                        <Icon className="mt-0.5 size-4 shrink-0 text-sidebar-icon" />
                                        <span className="min-w-0 flex-1">
                                            <span className="block truncate text-sm font-medium text-sidebar-foreground">
                                                {r.title}
                                            </span>
                                            <span className="block truncate text-2xs text-sidebar-muted-foreground/75">
                                                {labels[r.section]}
                                            </span>
                                        </span>
                                    </button>
                                );
                            })}
                        </div>
                    ) : null}
                    <div className={cn('flex flex-col gap-4', query && 'hidden')}>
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
                                                        s.id === cur.id &&
                                                            'bg-sidebar-row-selected font-medium text-sidebar-foreground'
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
                        {cur.id === 'voice' && (
                            <React.Suspense
                                fallback={<p className="px-4 text-sm text-muted-foreground">Loading voice settings…</p>}
                            >
                                <VoiceSettings />
                            </React.Suspense>
                        )}
                        {cur.id === 'providers' && <ProvidersSettings />}
                        {cur.id === 'instances' && <InstancesSettings />}
                        {cur.id === 'projects' && <ProjectsSettings />}
                        {cur.id === 'keybindings' && <KeybindingsSettings />}
                        {cur.id === 'diffs' && <DiffsSettings />}
                        {cur.id === 'about' && <AboutSettings />}
                        {cur.id === 'licenses' && <LicensesSettings />}
                        {cur.id === 'doctor' && <DoctorSettings />}
                        {cur.id === 'skills' && <SkillsSettings />}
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
        <div
            id={typeof title === 'string' ? settingTargetId(title) : undefined}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-8 px-3 py-3 sm:px-4"
        >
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
    const ui = useUi();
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
            <Row
                title="Follow-up behavior"
                description={`Queue follow-ups while the agent runs or steer the current run. Press ${modKey()} + Enter to do the opposite for one message.`}
            >
                <div className="inline-flex rounded-[var(--control-radius)] border border-input p-0.5">
                    {(
                        [
                            { id: 'queue', label: 'Queue' },
                            { id: 'steer', label: 'Steer' },
                        ] as const
                    ).map((o) => (
                        <button
                            key={o.id}
                            onClick={() => setUi({ followUpBehavior: o.id })}
                            className={cn(
                                'h-6 rounded-md px-2.5 text-xs',
                                ui.followUpBehavior === o.id
                                    ? 'bg-accent font-medium'
                                    : 'text-muted-foreground hover:text-foreground'
                            )}
                        >
                            {o.label}
                        </button>
                    ))}
                </div>
            </Row>
            <SyncIntervalRow />
            <Row
                title="Auto-show floating preview"
                description="Show the agent's browser in a floating preview when the agent opens a page and the Agent tab isn't in view. Your right panel stays on the tab you're using."
            >
                <Switch
                    checked={ui.agentMiniPlayer}
                    aria-label="Auto-show floating preview"
                    onCheckedChange={(v) => setUi({ agentMiniPlayer: !!v })}
                />
            </Row>
        </Section>
    );
}

/** "Check for upstream changes": the periodic behind check's interval (forge.json, shared by every tab). */
function SyncIntervalRow() {
    const trpc = useTRPC();
    const s = useQuery(trpc.settings.get.queryOptions());
    const set = useMutation(trpc.settings.setSync.mutationOptions());
    const raw = (s.data as any)?.sync?.intervalMinutes;
    const cur = (SYNC_INTERVALS as readonly number[]).includes(raw) ? raw : DEFAULT_SYNC_INTERVAL;
    return (
        <Row
            title="Check for upstream changes"
            description="How often an open project is checked against its instance and its git remote. Projects are also checked when they open and when Forge comes back into view."
        >
            <div className="inline-flex rounded-[var(--control-radius)] border border-input p-0.5">
                {SYNC_INTERVALS.map((m) => (
                    <button
                        key={m}
                        onClick={() => set.mutate({ intervalMinutes: m })}
                        aria-pressed={cur === m}
                        className={cn(
                            'h-6 rounded-md px-2.5 text-xs',
                            cur === m ? 'bg-accent font-medium' : 'text-muted-foreground hover:text-foreground'
                        )}
                    >
                        {m === 0 ? 'Off' : `${m} min`}
                    </button>
                ))}
            </div>
        </Row>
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
