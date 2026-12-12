import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import {
    ArrowLeftIcon,
    ChevronRightIcon,
    CircleCheckIcon,
    CircleXIcon,
    InfoIcon,
    CopyIcon,
    EllipsisIcon,
    ExternalLinkIcon,
    FolderIcon,
    RotateCcwIcon,
    SearchIcon,
    TriangleAlertIcon,
} from 'lucide-react';
import { useTRPC, type RouterOutputs } from '@/lib/trpc';
import { cn, relTime } from '@/lib/utils';
import { useOpenSettings } from '@/lib/settings-nav';
import { updateProgress } from '@/lib/update-presentation';
import { KEY_COMMANDS, conflicts, keyFor, keyFromEvent, keyLabel, keyParts, type KeyCommand } from '@/lib/keybindings';
import { Button } from '@/components/ui/button';
import { Input, Switch } from '@/components/ui/form';
import { Badge, Kbd, MenuContent, MenuItem, MenuRoot, MenuTrigger, Tip } from '@/components/ui/primitives';
import { Spinner } from '@/components/ui/activity';
import { LoadError } from '@/components/ui/loading';
import { SettingsRow, SettingsSection } from './settings-providers';
import {
    DesktopUpdateConfirmDialog,
    UpdateConfirmDialog,
    appReleaseUrl,
    checkDesktopUpdate,
    downloadDesktopUpdate,
    installDesktopUpdateWithToast,
    npmReleaseUrl,
    startUpdate,
} from '@/components/update-button';
import { ReleaseLink, ReleaseNotesList } from '@/components/release-notes';
import {
    canCheckForUpdate,
    desktopUpdateBridge,
    getDesktopUpdateButtonTooltip,
    getDesktopUpdateDisabledReason,
    isDesktopUpdateButtonDisabled,
    resolveDesktopUpdateButtonAction,
    useDesktopUpdateState,
} from '@/lib/desktop-update';

/**
 * The remaining Settings sections, each on the reference app's panel of the same name: Projects (pick a project,
 * then its name, folder, instance, model override and removal; plus where new projects go), Keybindings (search,
 * groups, record a shortcut, conflicts, reset / unassign), Diffs (layout, whitespace, colors), About and updates
 * (version with copy, Check for updates, the welcome page, legal) and Open-source licenses (the build's notices,
 * searchable, one collapsible row per package).
 */

/** The project the settings modal sits over, from the URL (/p/<id>/…). */
function useCurrentProject(): string {
    const path = useRouterState({ select: (s) => s.location.pathname });
    return /^\/p\/([^/]+)/.exec(path)?.[1] || '';
}

/** A small "reset to default" icon button for a row whose value differs from the default. */
function ResetButton({ label, onClick }: { label: string; onClick: () => void }) {
    return (
        <Tip label={label}>
            <Button size="icon-xs" variant="ghost-muted" aria-label={label} onClick={onClick}>
                <RotateCcwIcon className="size-3" />
            </Button>
        </Tip>
    );
}

/** A segmented control (the settings pages' small choice group). */
function Segmented<T extends string>({
    value,
    options,
    onChange,
    label,
}: {
    value: T;
    options: { id: T; label: React.ReactNode }[];
    onChange: (v: T) => void;
    label: string;
}) {
    return (
        <div
            role="radiogroup"
            aria-label={label}
            className="inline-flex rounded-[var(--control-radius)] border border-input p-0.5"
        >
            {options.map((o) => (
                <button
                    key={o.id}
                    type="button"
                    role="radio"
                    aria-checked={value === o.id}
                    onClick={() => onChange(o.id)}
                    className={cn(
                        'inline-flex h-6 items-center gap-1.5 rounded-md px-2.5 text-xs',
                        value === o.id ? 'bg-accent font-medium' : 'text-muted-foreground hover:text-foreground'
                    )}
                >
                    {o.label}
                </button>
            ))}
        </div>
    );
}

/* ================================ Projects ================================ */

/**
 * Settings › Projects: without a project in view, the list to choose from (the reference app's scope notice) and
 * the folder new projects go in; with one, that project's panel.
 */
export function ProjectsSettings() {
    const current = useCurrentProject();
    const [picked, setPicked] = React.useState<string | null>(null);
    const id = picked ?? current;
    return id ? <ProjectPanel id={id} onBack={() => setPicked('')} /> : <ProjectList onPick={setPicked} />;
}

/** The project choices and the projects home. */
function ProjectList({ onPick }: { onPick: (id: string) => void }) {
    const trpc = useTRPC();
    const projects = useQuery(trpc.projects.list.queryOptions());
    const list = projects.data || [];
    return (
        <>
            <SettingsSection title="Projects">
                {projects.error && !projects.data && (
                    <LoadError
                        title="Couldn't load the projects"
                        error={projects.error}
                        onRetry={() => void projects.refetch()}
                    />
                )}
                {list.length === 0 && !projects.isLoading && !projects.error && (
                    <p className="px-4 py-8 text-center text-sm text-muted-foreground">
                        No projects yet. Create or open one from the sidebar.
                    </p>
                )}
                {list.length > 0 && (
                    <p className="px-3 pt-3 pb-1 text-xs text-muted-foreground sm:px-4">
                        Choose a project to manage its name, model defaults and place in Forge.
                    </p>
                )}
                {list.map((p) => (
                    <button
                        key={p.id}
                        type="button"
                        onClick={() => onPick(p.id)}
                        className="flex w-full min-w-0 cursor-pointer items-center gap-3 px-3 py-3 text-left outline-none first:rounded-t-xl last:rounded-b-xl hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4"
                    >
                        <span className="flex size-5 shrink-0 items-center justify-center rounded bg-foreground/8 text-[10px] font-semibold text-muted-foreground uppercase">
                            {p.name.slice(0, 1)}
                        </span>
                        <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium">{p.name}</span>
                            <span className="block truncate text-xs text-muted-foreground">
                                {p.missing ? 'Folder missing · ' : ''}
                                {p.path}
                            </span>
                        </span>
                        <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
                    </button>
                ))}
            </SettingsSection>
            <ProjectsHomeSection />
        </>
    );
}

/** Where the new-project wizard puts new folders. */
function ProjectsHomeSection() {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const meta = useQuery(trpc.meta.queryOptions());
    const s = useQuery(trpc.settings.get.queryOptions());
    const save = useMutation(
        trpc.settings.setProjectsHome.mutationOptions({
            onSuccess: () => qc.invalidateQueries({ queryKey: trpc.meta.queryKey() }),
        })
    );
    const custom = (s.data as any)?.projectsHome as string | undefined;
    const [value, setValue] = React.useState<string | null>(null);
    const shown = value ?? custom ?? '';
    return (
        <SettingsSection title="New projects">
            <SettingsRow
                title="Projects folder"
                description={
                    <>
                        New portals are pulled into a folder here. Now:{' '}
                        <code className="font-mono">{meta.data?.projectsHome}</code>
                        {save.error && <span className="block text-destructive-foreground">{save.error.message}</span>}
                    </>
                }
            >
                {custom && <ResetButton label="Use the default folder" onClick={() => save.mutate({ path: '' })} />}
                <Input
                    size="compact"
                    mono
                    className="w-64"
                    placeholder="~/rpf-projects"
                    aria-label="Projects folder"
                    value={shown}
                    onChange={(e) => setValue(e.target.value)}
                    onBlur={() => {
                        if (value !== null && value !== (custom ?? '')) save.mutate({ path: value });
                        setValue(null);
                    }}
                />
            </SettingsRow>
        </SettingsSection>
    );
}

/** One project's settings. */
function ProjectPanel({ id, onBack }: { id: string; onBack: () => void }) {
    const trpc = useTRPC();
    const openSettings = useOpenSettings();
    const projects = useQuery(trpc.projects.list.queryOptions());
    const p = projects.data?.find((x) => x.id === id);
    const info = useQuery({ ...trpc.projects.info.queryOptions({ id }), enabled: !!p });
    const chats = useQuery({ ...trpc.chats.list.queryOptions({ projectId: id }), enabled: !!p });
    const s = useQuery(trpc.settings.get.queryOptions());
    const rename = useMutation(trpc.projects.rename.mutationOptions());
    const remove = useMutation(trpc.projects.remove.mutationOptions());
    const [name, setName] = React.useState<string | null>(null);
    const [confirm, setConfirm] = React.useState(false);
    if (!p)
        return (
            <SettingsSection title="Projects" action={<BackButton onClick={onBack} />}>
                {/* The project list is in the server's memory (instant): nothing while it arrives. */}
                {!projects.isLoading && (
                    <p className="px-4 py-8 text-center text-sm text-muted-foreground">
                        This project is no longer in Forge.
                    </p>
                )}
            </SettingsSection>
        );
    const facts = info.data?.facts;
    const override = (s.data as any)?.projects?.[id] as { chat?: unknown; helper?: unknown } | undefined;
    const custom = p.name !== (p as any).folderName;
    return (
        <>
            <SettingsSection title={p.name} action={<BackButton onClick={onBack} />}>
                <SettingsRow
                    title="Name"
                    description="Shown in the sidebar and the projects list. The folder keeps its name."
                >
                    {custom && (
                        <ResetButton label="Use the folder name" onClick={() => rename.mutate({ id, name: '' })} />
                    )}
                    <Input
                        size="compact"
                        className="w-56"
                        aria-label="Project name"
                        value={name ?? p.name}
                        onChange={(e) => setName(e.target.value)}
                        onBlur={() => {
                            if (name !== null && name.trim() && name.trim() !== p.name)
                                rename.mutate({ id, name: name.trim() });
                            setName(null);
                        }}
                    />
                </SettingsRow>
                <SettingsRow
                    title="Folder"
                    description={
                        p.missing ? (
                            <span className="text-warning-foreground">The folder no longer exists.</span>
                        ) : (
                            'Forge reads and edits files here. Chats live in the rpf home, never in the folder.'
                        )
                    }
                >
                    <code className="flex min-w-0 items-center gap-1.5 self-center font-mono text-xs text-muted-foreground">
                        <FolderIcon className="size-3.5 shrink-0" />
                        <span className="truncate" title={p.path}>
                            {p.path}
                        </span>
                    </code>
                </SettingsRow>
                <SettingsRow
                    title="Instance"
                    description={
                        facts
                            ? [
                                  facts.scope && `App ${facts.appLabel || facts.appName || facts.scope}`,
                                  facts.updateSet && `update set “${facts.updateSet}”`,
                              ]
                                  .filter(Boolean)
                                  .join(' · ') || 'From forge.workspace.json'
                            : 'Not a React Portal workspace (no forge.workspace.json).'
                    }
                >
                    {facts?.instance ? (
                        info.data?.profile ? (
                            <span className="self-center text-xs">
                                {info.data.profile} · {facts.host}
                            </span>
                        ) : (
                            <Button size="xs" variant="outline" onClick={() => openSettings('instances')}>
                                No profile for {facts.host} · Add
                            </Button>
                        )
                    ) : null}
                </SettingsRow>
                <SettingsRow
                    title="Models"
                    description={
                        override?.chat || override?.helper
                            ? 'Overridden for this project: new chats here start with its own model.'
                            : 'Uses your defaults from Providers and models.'
                    }
                >
                    {!!(override?.chat || override?.helper) && <Badge variant="info">Overridden</Badge>}
                    <Button size="xs" variant="outline" onClick={() => openSettings('providers')}>
                        Change
                    </Button>
                </SettingsRow>
                <SettingsRow title="Chats" description="Kept in the rpf home, keyed by this folder.">
                    <span className="self-center text-xs text-muted-foreground tabular-nums">
                        {chats.data?.length ?? '…'} {chats.data?.length === 1 ? 'chat' : 'chats'}
                        {info.data?.lastActivity ? ` · active ${relTime(info.data.lastActivity)} ago` : ''}
                    </span>
                </SettingsRow>
            </SettingsSection>
            <SettingsSection title="Danger">
                <SettingsRow
                    title="Remove project"
                    description="Removes the project from Forge. Its chats stay in the rpf home and files on disk are not touched."
                >
                    {confirm ? (
                        <>
                            <Button size="xs" variant="ghost-muted" onClick={() => setConfirm(false)}>
                                Cancel
                            </Button>
                            <Button
                                size="xs"
                                variant="destructive"
                                onClick={() => remove.mutate({ id }, { onSuccess: onBack })}
                            >
                                Remove {p.name}
                            </Button>
                        </>
                    ) : (
                        <Button size="xs" variant="destructive-outline" onClick={() => setConfirm(true)}>
                            Remove project
                        </Button>
                    )}
                </SettingsRow>
            </SettingsSection>
        </>
    );
}

/** "All projects" back link in a section header. */
function BackButton({ onClick }: { onClick: () => void }) {
    return (
        <Button size="xs" variant="ghost-muted" onClick={onClick}>
            <ArrowLeftIcon /> All projects
        </Button>
    );
}

/* ================================ Keybindings ================================ */

/** A shortcut as key pills. */
function KeyPill({ value }: { value: string }) {
    return (
        <span className="inline-flex items-center gap-0.5">
            {keyParts(value).map((part, i) => (
                <Kbd key={i}>{part}</Kbd>
            ))}
        </span>
    );
}

/** Settings › Keybindings. */
export function KeybindingsSettings() {
    const trpc = useTRPC();
    const s = useQuery(trpc.settings.get.queryOptions());
    const set = useMutation(trpc.settings.setKeybinding.mutationOptions());
    const overrides = ((s.data as any)?.keybindings || []) as { command: string; key: string }[];
    const [query, setQuery] = React.useState('');
    const clash = conflicts(overrides);
    const q = query.trim().toLowerCase();
    const rows = KEY_COMMANDS.filter(
        (c) =>
            !q ||
            c.label.toLowerCase().includes(q) ||
            c.id.toLowerCase().includes(q) ||
            keyLabel(keyFor(c, overrides)).toLowerCase().includes(q)
    );
    const groups = [...new Set(rows.map((r) => r.group))];
    return (
        <>
            <SettingsSection
                title="Keybindings"
                action={
                    <Tip label="The browser may claim some shortcuts first (Ctrl+N, Ctrl+W, Ctrl+T).">
                        <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            aria-label="The browser may claim some shortcuts first"
                        >
                            <TriangleAlertIcon className="size-3.5 text-warning-foreground" />
                        </Button>
                    </Tip>
                }
            >
                <div className="flex items-center gap-2 px-3 py-3 sm:px-4">
                    <div className="relative min-w-0 flex-1">
                        <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 z-10 size-3.5 -translate-y-1/2 text-muted-foreground" />
                        <Input
                            size="compact"
                            className="[&_input]:ps-7.5"
                            placeholder="Search keybindings"
                            aria-label="Search keybindings"
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                        />
                    </div>
                </div>
            </SettingsSection>
            {groups.length === 0 && (
                <div className="rounded-xl border border-border/60 bg-card/40 px-4 py-12 text-center text-sm text-muted-foreground">
                    No keybindings match your search.
                </div>
            )}
            {groups.map((g) => (
                <SettingsSection key={g} title={g}>
                    {rows
                        .filter((r) => r.group === g)
                        .map((c) => (
                            <KeyRow
                                key={c.id}
                                cmd={c}
                                value={keyFor(c, overrides)}
                                custom={overrides.some((o) => o.command === c.id)}
                                clashes={(clash.get(keyFor(c, overrides)) || []).filter((x) => x !== c.id)}
                                onSave={(key) => set.mutate({ command: c.id, key: key === c.key ? null : key })}
                                onReset={() => set.mutate({ command: c.id, key: null })}
                            />
                        ))}
                </SettingsSection>
            ))}
        </>
    );
}

/** One command's row: the pill (click to record), Save, conflicts, and the Reset / Unassign menu. */
function KeyRow({
    cmd,
    value,
    custom,
    clashes,
    onSave,
    onReset,
}: {
    cmd: KeyCommand;
    value: string;
    custom: boolean;
    clashes: string[];
    onSave: (key: string) => void;
    onReset: () => void;
}) {
    const [recording, setRecording] = React.useState(false);
    const [draft, setDraft] = React.useState<string | null>(null);
    const pill = React.useRef<HTMLButtonElement>(null);
    const dirty = draft !== null && draft !== value;
    const label = (id: string) => KEY_COMMANDS.find((c) => c.id === id)?.label || id;
    /** Records the pressed combination; a bare Escape cancels (and doesn't close Settings). */
    const capture = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Tab' && !recording) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Escape' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
            setDraft(null);
            setRecording(false);
            requestAnimationFrame(() => pill.current?.focus());
            return;
        }
        const k = keyFromEvent(e.nativeEvent);
        if (!k) return;
        setDraft(k);
        setRecording(false);
    };
    return (
        <div className="group/row grid items-center gap-x-8 gap-y-2 px-3 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:px-4">
            <div className="min-w-0">
                <div className="flex items-center gap-2 text-sm font-medium" title={cmd.id}>
                    {cmd.label}
                    {custom && <Badge variant="outline">Custom</Badge>}
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">
                    {!value && !dirty
                        ? 'No keyboard shortcut assigned. Click Unassigned to set one.'
                        : custom && cmd.key
                          ? `Default: ${keyLabel(cmd.key)}`
                          : cmd.inFields
                            ? 'Works while typing too'
                            : 'Not while typing in a field'}
                </div>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
                {clashes.length > 0 && !dirty && (
                    <Tip label={`Conflicts with ${clashes.map(label).join(', ')}.`}>
                        <span
                            tabIndex={0}
                            aria-label={`Conflicts with ${clashes.map(label).join(', ')}`}
                            className="inline-flex size-6 items-center justify-center text-warning-foreground"
                        >
                            <TriangleAlertIcon className="size-3.5" />
                        </span>
                    </Tip>
                )}
                <span className="flex items-center opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 has-[[data-popup-open]]:opacity-100">
                    <MenuRoot>
                        <MenuTrigger
                            render={
                                <Button size="icon-xs" variant="ghost-muted" aria-label={`Actions for ${cmd.label}`} />
                            }
                        >
                            <EllipsisIcon />
                        </MenuTrigger>
                        <MenuContent align="end">
                            <MenuItem disabled={!custom} onClick={onReset}>
                                Reset to default
                            </MenuItem>
                            <MenuItem disabled={!value} onClick={() => onSave('')}>
                                Unassign
                            </MenuItem>
                        </MenuContent>
                    </MenuRoot>
                </span>
                {dirty && (
                    <>
                        <Button size="sm" variant="ghost-muted" onClick={() => setDraft(null)}>
                            Cancel
                        </Button>
                        <Button
                            size="sm"
                            onClick={() => {
                                onSave(draft!);
                                setDraft(null);
                            }}
                        >
                            Save
                        </Button>
                    </>
                )}
                {!recording && !dirty ? (
                    <button
                        ref={pill}
                        type="button"
                        onClick={() => setRecording(true)}
                        aria-label={`Edit shortcut for ${cmd.label}: ${value ? keyLabel(value) : 'Unassigned'}`}
                        className="-mr-1.5 inline-flex h-7 cursor-pointer items-center rounded-md border border-transparent px-1.5 outline-none transition-colors hover:border-border/70 hover:bg-accent focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/24 focus-visible:ring-inset"
                    >
                        {value ? (
                            <KeyPill value={value} />
                        ) : (
                            <span className="text-sm text-muted-foreground">Unassigned</span>
                        )}
                    </button>
                ) : dirty && !recording ? (
                    <button
                        type="button"
                        onClick={() => setRecording(true)}
                        className="inline-flex h-7 items-center rounded-md border border-border/70 px-1.5"
                        aria-label="Record again"
                    >
                        <KeyPill value={draft!} />
                    </button>
                ) : (
                    <span data-keybinding-capture="">
                        <Input
                            autoFocus
                            size="compact"
                            mono
                            className="w-44"
                            readOnly
                            aria-label={`Keybinding for ${cmd.label}`}
                            placeholder="Press shortcut"
                            value=""
                            onBlur={() => setRecording(false)}
                            onKeyDown={capture}
                        />
                    </span>
                )}
            </div>
        </div>
    );
}

/* ================================ Diffs ================================ */

const DIFF_DEFAULTS = { layout: 'stacked', ignoreWhitespace: false, colors: 'red-green' } as const;

/** Settings › Diffs. */
export function DiffsSettings() {
    const trpc = useTRPC();
    const s = useQuery(trpc.settings.get.queryOptions());
    const set = useMutation(trpc.settings.setDiffs.mutationOptions());
    const d = { ...DIFF_DEFAULTS, ...((s.data as any)?.diffs || {}) };
    return (
        <SettingsSection title="Diffs">
            <SettingsRow
                title="Diff layout"
                description="Show diffs stacked or side by side. The toggle in the Diff tab changes this too."
            >
                {d.layout !== DIFF_DEFAULTS.layout && (
                    <ResetButton
                        label="Reset diff layout to default"
                        onClick={() => set.mutate({ layout: 'stacked' })}
                    />
                )}
                <Segmented
                    label="Diff layout"
                    value={d.layout}
                    options={[
                        { id: 'stacked', label: 'Stacked' },
                        { id: 'split', label: 'Side by side' },
                    ]}
                    onChange={(layout) => set.mutate({ layout })}
                />
            </SettingsRow>
            <SettingsRow
                title="Hide whitespace changes"
                description="Set whether diffs ignore whitespace-only edits by default."
            >
                {d.ignoreWhitespace !== DIFF_DEFAULTS.ignoreWhitespace && (
                    <ResetButton
                        label="Reset whitespace changes to default"
                        onClick={() => set.mutate({ ignoreWhitespace: false })}
                    />
                )}
                <Switch
                    checked={d.ignoreWhitespace}
                    aria-label="Hide whitespace changes by default"
                    onCheckedChange={(v) => set.mutate({ ignoreWhitespace: !!v })}
                />
            </SettingsRow>
            <SettingsRow
                title="Diff colors"
                description="Choose colors for additions and deletions, including change counts."
            >
                {d.colors !== DIFF_DEFAULTS.colors && (
                    <ResetButton
                        label="Reset diff colors to default"
                        onClick={() => set.mutate({ colors: 'red-green' })}
                    />
                )}
                <Segmented
                    label="Diff colors"
                    value={d.colors}
                    options={[
                        {
                            id: 'red-green',
                            label: (
                                <>
                                    <ColorDots a="var(--destructive)" b="var(--success)" /> Red &amp; green
                                </>
                            ),
                        },
                        {
                            id: 'blue-orange',
                            label: (
                                <>
                                    <ColorDots a="oklch(0.646 0.222 41.116)" b="oklch(0.546 0.245 262.881)" /> Blue
                                    &amp; orange
                                </>
                            ),
                        },
                    ]}
                    onChange={(colors) => set.mutate({ colors })}
                />
            </SettingsRow>
        </SettingsSection>
    );
}

/** Two small dots: deletion then addition color. */
function ColorDots({ a, b }: { a: string; b: string }) {
    return (
        <span aria-hidden className="flex shrink-0 gap-1">
            <span className="size-2 rounded-full" style={{ backgroundColor: a }} />
            <span className="size-2 rounded-full" style={{ backgroundColor: b }} />
        </span>
    );
}

/* ================================ About ================================ */

/** Settings › About and updates. */
export function AboutSettings() {
    const trpc = useTRPC();
    const openSettings = useOpenSettings();
    const meta = useQuery(trpc.meta.queryOptions());
    const upd = useQuery(trpc.about.update.queryOptions());
    const check = useMutation(trpc.about.checkUpdate.mutationOptions());
    const onboard = useMutation(trpc.settings.setOnboarded.mutationOptions());
    const nav = useNavigate();
    const [copied, setCopied] = React.useState(false);
    // In the desktop app the version shown is the app's; the rpf it bundles is named in the description.
    const host = (meta.data as { host?: { kind: string; appVersion: string | null } } | undefined)?.host;
    const desktop = host?.kind === 'desktop';
    // The desktop app updates itself (lib/desktop-update.ts); the server's npm updater is off there.
    const appUpdates = desktop && !!desktopUpdateBridge();
    const rpfVersion = meta.data?.version || '';
    const version = (desktop && host?.appVersion) || rpfVersion;
    // The updater's state is pushed live (lib/live.ts), so the query is always current.
    const st = upd.data;
    const description = !st
        ? 'Current version of rpf.'
        : st.status === 'disabled'
          ? st.message
          : st.status === 'error'
            ? `Couldn't check for updates: ${st.message}`
            : st.status === 'updating'
              ? `Updating to rpf ${st.latest}… ${updateProgress(st)}`.trim()
              : st.newer
                ? `rpf ${st.latest} is available.${st.command ? ` Update with: ${st.command}` : ''}`
                : st.checkedAt
                  ? `Up to date · checked ${relTime(st.checkedAt) === 'now' ? 'just now' : `${relTime(st.checkedAt)} ago`}.`
                  : 'Current version of rpf.';
    return (
        <>
            <SettingsSection title="App">
                <SettingsRow
                    title={
                        <span className="inline-flex items-baseline gap-2">
                            Version
                            <Tip label={copied ? 'Copied' : 'Copy version'}>
                                <button
                                    type="button"
                                    aria-label={`Copy version ${version}`}
                                    onClick={() => {
                                        void navigator.clipboard?.writeText(version);
                                        setCopied(true);
                                        setTimeout(() => setCopied(false), 1500);
                                    }}
                                    className="inline-flex items-center gap-1 rounded font-mono text-2xs font-medium text-muted-foreground hover:text-foreground"
                                >
                                    {version}
                                    <CopyIcon className="size-3" />
                                </button>
                            </Tip>
                        </span>
                    }
                    description={
                        <>
                            {desktop && (
                                <span className="block">
                                    Desktop app{rpfVersion ? ` · bundled rpf ${rpfVersion}` : ''}.
                                </span>
                            )}
                            {appUpdates ? <DesktopUpdateDescription /> : description}
                            {!appUpdates && check.error && (
                                <span className="block text-destructive-foreground">{check.error.message}</span>
                            )}
                        </>
                    }
                >
                    {appUpdates ? (
                        <DesktopUpdateAction />
                    ) : (
                        <Button
                            size="sm"
                            variant="outline"
                            disabled={
                                check.isPending || !st || !st.enabled || ['checking', 'updating'].includes(st.status)
                            }
                            onClick={() => check.mutate()}
                        >
                            {check.isPending || st?.status === 'checking' ? (
                                <>
                                    <Spinner size="xs" /> Checking…
                                </>
                            ) : st?.status === 'up-to-date' ? (
                                'Up to date'
                            ) : (
                                'Check for updates'
                            )}
                        </Button>
                    )}
                </SettingsRow>
                <SettingsRow
                    title="Welcome page"
                    description="See your instances and AI providers, and start a first project."
                >
                    <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                            onboard.mutate(
                                { done: false },
                                { onSuccess: () => nav({ to: '/welcome', search: {} as any }) }
                            )
                        }
                    >
                        Open
                    </Button>
                </SettingsRow>
                {!appUpdates && st && ['available', 'updating'].includes(st.status) && <UpdateRow st={st} />}
            </SettingsSection>
            <UpdateNotesSection appUpdates={appUpdates} npm={st} />
            <SettingsSection title="Legal">
                <SettingsRow title="Open-source licenses" description="Notices for the libraries bundled in Forge.">
                    <Button size="sm" variant="outline" onClick={() => openSettings('licenses')}>
                        View licenses
                    </Button>
                </SettingsRow>
            </SettingsSection>
        </>
    );
}

/**
 * The desktop app update's line under Version (the reference app's About: "Update available." or why updates are
 * off), with an install that didn't apply. Its notes are in UpdateNotesSection.
 */
function DesktopUpdateDescription() {
    const state = useDesktopUpdateState();
    if (!state) return <>Current version of the application.</>;
    const action = resolveDesktopUpdateButtonAction(state);
    const version = state.downloadedVersion ?? state.availableVersion;
    const offered = action === 'download' || action === 'install';
    return (
        <>
            {offered
                ? version
                    ? `Update ${version} available.`
                    : 'Update available.'
                : state.status === 'downloading'
                  ? `Downloading update ${version ?? ''}${typeof state.downloadPercent === 'number' ? ` (${Math.floor(state.downloadPercent)}%)` : ''}.`
                  : state.status === 'error' && state.message
                    ? state.message
                    : (getDesktopUpdateDisabledReason(state) ?? 'Current version of the application.')}
            {state.notAppliedVersion && (
                <span className="block text-destructive-foreground">
                    Update {state.notAppliedVersion} did not apply. Click Install to retry.
                </span>
            )}
            {state.errorContext && state.message && offered && (
                <span className="block text-destructive-foreground">{state.message}</span>
            )}
        </>
    );
}

/**
 * What the offered update brings, with the versions before it, in a box that scrolls. Nothing without an offer or
 * notes.
 * @param p.appUpdates the desktop app updates itself (its own updater's notes); else npm's updater state
 * @param p.npm the npm updater's state
 */
function UpdateNotesSection(p: { appUpdates: boolean; npm: RouterOutputs['about']['update'] | undefined }) {
    const app = useDesktopUpdateState();
    const offered = p.appUpdates
        ? app && (app.downloadedVersion ?? app.availableVersion)
        : p.npm && ['available', 'updating'].includes(p.npm.status) && p.npm.latest;
    const notes = (p.appUpdates ? app?.releaseNotes : p.npm?.releaseNotes) ?? [];
    if (!offered || !notes.length) return null;
    return (
        <SettingsSection
            title={`What's new in ${offered}`}
            action={<ReleaseLink href={p.appUpdates ? appReleaseUrl(offered) : npmReleaseUrl(offered)} />}
        >
            <div
                tabIndex={0}
                role="region"
                aria-label="Release notes"
                className="max-h-[28rem] overflow-y-auto px-3 py-3 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4"
            >
                <ReleaseNotesList
                    notes={notes}
                    installed={(p.appUpdates ? app?.currentVersion : p.npm?.current) ?? ''}
                    omitted={p.appUpdates ? app?.omittedReleaseCount : 0}
                />
            </div>
        </SettingsSection>
    );
}

/** The desktop app update's button under Version: Check for Updates, Download, Install (the reference app's labels). */
function DesktopUpdateAction() {
    const state = useDesktopUpdateState();
    const [pending, setPending] = React.useState(false);
    const [confirming, setConfirming] = React.useState(false);
    const action = state ? resolveDesktopUpdateButtonAction(state) : 'none';
    const disabled = action === 'none' ? !canCheckForUpdate(state) : isDesktopUpdateButtonDisabled(state);
    const label =
        action === 'download'
            ? 'Download'
            : action === 'install'
              ? 'Install'
              : state?.status === 'checking'
                ? 'Checking…'
                : state?.status === 'downloading'
                  ? 'Downloading…'
                  : state?.status === 'up-to-date'
                    ? 'Up to date'
                    : 'Check for updates';
    const onClick = async () => {
        const bridge = desktopUpdateBridge();
        if (!bridge || !state) return;
        if (action === 'install') {
            setConfirming(true);
            return;
        }
        setPending(true);
        try {
            if (action === 'download') await downloadDesktopUpdate(bridge);
            else await checkDesktopUpdate(bridge);
        } finally {
            setPending(false);
        }
    };
    const button = (
        <Button size="sm" variant="outline" disabled={disabled || pending} onClick={() => void onClick()}>
            {state?.status === 'checking' || state?.status === 'downloading' ? (
                <>
                    <Spinner size="xs" /> {label}
                </>
            ) : (
                label
            )}
        </Button>
    );
    return (
        <>
            {state && action !== 'none' ? <Tip label={getDesktopUpdateButtonTooltip(state)}>{button}</Tip> : button}
            <DesktopUpdateConfirmDialog
                open={confirming}
                state={state}
                onCancel={() => setConfirming(false)}
                onConfirm={() => {
                    setConfirming(false);
                    const bridge = desktopUpdateBridge();
                    if (!bridge || !state) return;
                    setPending(true);
                    void installDesktopUpdateWithToast(bridge, state.downloadedVersion ?? undefined).finally(() =>
                        setPending(false)
                    );
                }}
            />
        </>
    );
}

/* ================================ Licenses ================================ */

/** Settings › Open-source licenses. */
export function LicensesSettings() {
    const trpc = useTRPC();
    const notices = useQuery({ ...trpc.about.notices.queryOptions(), retry: false, staleTime: Infinity });
    const [query, setQuery] = React.useState('');
    const [searching, setSearching] = React.useState(false);
    const [open, setOpen] = React.useState<string | null>(null);
    const entries = notices.data?.entries || [];
    const q = query.trim().toLowerCase();
    const shown = entries.filter((e) => !q || e.name.toLowerCase().includes(q) || e.license.toLowerCase().includes(q));
    const count = (
        <p className="text-xs font-normal whitespace-nowrap text-muted-foreground tabular-nums">
            {shown.length === entries.length ? `${entries.length} notices` : `${shown.length} of ${entries.length}`}
        </p>
    );
    return (
        <SettingsSection
            title="Third-party notices"
            action={
                notices.data &&
                (searching ? (
                    <div className="flex items-center gap-2">
                        <span className="hidden sm:block">{count}</span>
                        <div className="relative w-44">
                            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 z-10 size-3 -translate-y-1/2 text-muted-foreground" />
                            <Input
                                autoFocus
                                size="compact"
                                className="[&_input]:ps-7"
                                type="search"
                                placeholder="Search licenses"
                                aria-label="Search open-source licenses"
                                value={query}
                                onChange={(e) => setQuery(e.target.value)}
                                onBlur={() => !query && setSearching(false)}
                                onKeyDown={(e) => {
                                    if (e.key !== 'Escape') return;
                                    // Esc clears the search here instead of closing Settings.
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setQuery('');
                                    setSearching(false);
                                }}
                            />
                        </div>
                    </div>
                ) : (
                    <div className="flex items-center gap-1.5">
                        {count}
                        <Tip label="Search licenses">
                            <Button
                                size="icon-xs"
                                variant="ghost-muted"
                                aria-label="Search open-source licenses"
                                onClick={() => setSearching(true)}
                            >
                                <SearchIcon className="size-3" />
                            </Button>
                        </Tip>
                    </div>
                ))
            }
        >
            {notices.error ? (
                <div className="flex flex-col items-start gap-3 px-3 py-5 sm:px-4">
                    <div>
                        <h3 className="text-sm font-medium">Open-source notices are unavailable</h3>
                        <p className="mt-1 max-w-[70ch] text-xs text-muted-foreground/80">{notices.error.message}</p>
                    </div>
                    <Button size="xs" variant="outline" onClick={() => notices.refetch()}>
                        Try again
                    </Button>
                </div>
            ) : !notices.data ? (
                <p className="px-3 py-5 text-sm text-muted-foreground sm:px-4">Loading open-source notices…</p>
            ) : shown.length === 0 ? (
                <p className="px-3 py-8 text-center text-sm text-muted-foreground sm:px-4">
                    No licenses match that search.
                </p>
            ) : (
                shown.map((e) => {
                    const key = `${e.name}@${e.version}`;
                    const isOpen = open === key;
                    return (
                        <article key={key}>
                            <div className="flex min-h-9 items-center hover:bg-muted/35">
                                <button
                                    type="button"
                                    aria-expanded={isOpen}
                                    onClick={() => setOpen(isOpen ? null : key)}
                                    className="group flex min-h-9 min-w-0 flex-1 items-center gap-2.5 px-3 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4"
                                >
                                    <ChevronRightIcon
                                        aria-hidden
                                        className={cn(
                                            'size-3.5 shrink-0 text-muted-foreground transition-transform duration-200',
                                            isOpen && 'rotate-90'
                                        )}
                                    />
                                    <span className="flex min-w-0 flex-1 items-baseline gap-2">
                                        <span className="truncate font-medium">{e.name}</span>
                                        <code className="shrink-0 text-xs text-muted-foreground">{e.version}</code>
                                    </span>
                                    <span className="max-w-[42%] shrink-0 truncate text-xs text-muted-foreground">
                                        {e.license || 'see notice'}
                                    </span>
                                </button>
                                <Tip label="Project page">
                                    <a
                                        href={e.sourceUrl}
                                        target="_blank"
                                        rel="noreferrer noopener"
                                        aria-label={`View the project page for ${e.name}`}
                                        className="me-3 inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground sm:me-4"
                                    >
                                        <ExternalLinkIcon aria-hidden className="size-3" />
                                    </a>
                                </Tip>
                            </div>
                            {isOpen && (
                                <div className="px-9 pt-1 pb-4 sm:px-10">
                                    <pre className="max-w-[76ch] font-mono text-xs/5 break-words whitespace-pre-wrap text-foreground/80">
                                        {e.text}
                                    </pre>
                                </div>
                            )}
                        </article>
                    );
                })
            )}
        </SettingsSection>
    );
}

/* ================================ Doctor ================================ */

type Check = { id: string; level: 'ok' | 'warn' | 'fail' | 'info'; message: string; fix?: string };

/** The level's icon and color (the doctor's ok / warn / fail / info). */
function CheckIcon2({ level }: { level: Check['level'] }) {
    if (level === 'ok') return <CircleCheckIcon className="size-4 text-success-foreground" />;
    if (level === 'warn') return <TriangleAlertIcon className="size-4 text-warning-foreground" />;
    if (level === 'fail') return <CircleXIcon className="size-4 text-destructive-foreground" />;
    return <InfoIcon className="size-4 text-muted-foreground" />;
}

/**
 * Settings › Doctor (design §3.8): `rpf doctor` for the project's profile or any profile, its checks as rows with
 * the fix, and "Copy as JSON". Runs only when asked (it calls the instance's /status).
 */
export function DoctorSettings() {
    const trpc = useTRPC();
    const current = useCurrentProject();
    const profiles = useQuery({ ...trpc.profiles.list.queryOptions(), retry: false });
    const info = useQuery({ ...trpc.projects.info.queryOptions({ id: current }), enabled: !!current });
    const run = useMutation(trpc.tools.doctor.mutationOptions());
    const [profile, setProfile] = React.useState('');
    const [copied, setCopied] = React.useState(false);
    const names = (profiles.data?.profiles || []).map((p: any) => p.name as string);
    const chosen = profile || info.data?.profile || profiles.data?.default || '';
    const checks = ((run.data as any)?.checks || []) as Check[];
    const counts = ['fail', 'warn', 'ok'].map((l) => [l, checks.filter((c) => c.level === l).length] as const);
    return (
        <SettingsSection
            title="Doctor"
            action={
                run.data && (
                    <Button
                        size="xs"
                        variant="ghost-muted"
                        onClick={() => {
                            void navigator.clipboard?.writeText(JSON.stringify(run.data, null, 2));
                            setCopied(true);
                            setTimeout(() => setCopied(false), 1500);
                        }}
                    >
                        <CopyIcon /> {copied ? 'Copied' : 'Copy as JSON'}
                    </Button>
                )
            }
        >
            <SettingsRow
                title="Check this computer and an instance"
                description="Node, rpf's toolchain, git, the credential store, the profile and its token, the workspace, and the instance (Forge on, roles, API level, React Portal and Global Helpers versions)."
            >
                <select
                    aria-label="Profile"
                    value={chosen}
                    onChange={(e) => setProfile(e.target.value)}
                    className="h-7 rounded-md border border-input bg-background px-2 text-xs dark:bg-input/32"
                >
                    {!names.length && <option value="">No profiles</option>}
                    {names.map((n) => (
                        <option key={n} value={n}>
                            {n}
                        </option>
                    ))}
                </select>
                <Button
                    size="sm"
                    variant="outline"
                    disabled={run.isPending}
                    onClick={() => run.mutate({ profile: chosen || undefined, projectId: current || undefined })}
                >
                    {run.isPending ? (
                        <>
                            <Spinner size="xs" /> Checking…
                        </>
                    ) : run.data ? (
                        'Run again'
                    ) : (
                        'Run checks'
                    )}
                </Button>
            </SettingsRow>
            {run.error && <p className="px-4 py-3 text-xs text-destructive-foreground">{run.error.message}</p>}
            {checks.length > 0 && (
                <div className="px-3 py-2 sm:px-4">
                    <p className="pb-1 text-xs text-muted-foreground">
                        {counts
                            .map(
                                ([l, n]) =>
                                    `${n} ${l === 'ok' ? 'ok' : l === 'warn' ? 'warning' + (n === 1 ? '' : 's') : 'failed'}`
                            )
                            .join(' · ')}
                    </p>
                    {checks.map((c, i) => (
                        <div key={`${c.id}-${i}`} className="flex min-h-8 items-start gap-2.5 py-1">
                            <span className="mt-0.5 shrink-0">
                                <CheckIcon2 level={c.level} />
                            </span>
                            <span className="min-w-0 text-sm">
                                {c.message}
                                {c.fix && <span className="block text-xs text-muted-foreground">→ {c.fix}</span>}
                            </span>
                        </div>
                    ))}
                </div>
            )}
        </SettingsSection>
    );
}

/* ================================ Skills ================================ */

/**
 * Settings › Skills (design §3.8): the skills rpf ships and their state in the project and in ~/.claude/skills
 * (`rpf skills list`), with Install / Update by the three-way rule: an edited file is reported and kept unless
 * "Force" (the user's copy is saved as .orig).
 */
export function SkillsSettings() {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const current = useCurrentProject();
    const list = useQuery({ ...trpc.tools.skills.queryOptions({ projectId: current || undefined }), retry: false });
    const sync = useMutation(
        trpc.tools.syncSkills.mutationOptions({
            onSuccess: () => qc.invalidateQueries({ queryKey: trpc.tools.skills.queryKey() }),
        })
    );
    const [confirmForce, setConfirmForce] = React.useState('');
    const data = list.data as any;
    const places = ((data?.installed || []) as any[]).filter((p) => current || p.where === 'global');
    const report = (sync.data as any)?.skills as any[] | undefined;
    return (
        <>
            <SettingsSection title="Skills">
                {list.isLoading && <p className="px-4 py-3 text-sm text-muted-foreground">Reading skills…</p>}
                {list.error && <p className="px-4 py-3 text-xs text-destructive-foreground">{list.error.message}</p>}
                {(data?.bundled || []).map((s: any) => (
                    <SettingsRow key={s.name} title={s.name} description={s.description}>
                        <span className="self-center text-xs text-muted-foreground tabular-nums">
                            {s.files.length} {s.files.length === 1 ? 'file' : 'files'} · rpf {data.version}
                        </span>
                    </SettingsRow>
                ))}
            </SettingsSection>
            {places.map((p) => {
                const where = p.where === 'global' ? 'global' : 'project';
                const anyInstalled = p.skills.some((s: any) => s.state !== 'not-installed');
                const edited = p.skills.some((s: any) => s.state === 'edited');
                return (
                    <SettingsSection
                        key={p.where}
                        title={where === 'global' ? 'Installed for every project' : 'Installed in this project'}
                        action={
                            <>
                                <Button
                                    size="xs"
                                    variant="outline"
                                    disabled={sync.isPending}
                                    onClick={() =>
                                        sync.mutate({
                                            projectId: current || undefined,
                                            mode: anyInstalled ? 'update' : 'install',
                                            global: where === 'global',
                                            force: false,
                                        })
                                    }
                                >
                                    {anyInstalled ? 'Update' : 'Install'}
                                </Button>
                                {edited &&
                                    (confirmForce === where ? (
                                        <Button
                                            size="xs"
                                            variant="destructive"
                                            onClick={() => {
                                                setConfirmForce('');
                                                sync.mutate({
                                                    projectId: current || undefined,
                                                    mode: 'update',
                                                    global: where === 'global',
                                                    force: true,
                                                });
                                            }}
                                        >
                                            Overwrite my edits
                                        </Button>
                                    ) : (
                                        <Button size="xs" variant="ghost-muted" onClick={() => setConfirmForce(where)}>
                                            Force…
                                        </Button>
                                    ))}
                            </>
                        }
                    >
                        <p className="px-3 pt-3 font-mono text-2xs break-all text-muted-foreground sm:px-4">{p.root}</p>
                        {p.skills.map((s: any) => (
                            <SettingsRow
                                key={s.name}
                                title={s.name}
                                description={
                                    s.state === 'edited'
                                        ? `Edited: ${s.edited.join(', ')} (kept on update; Force saves yours as .orig)`
                                        : s.state === 'outdated'
                                          ? `An update is available${s.version ? ` (installed from rpf ${s.version})` : ''}`
                                          : s.state === 'up-to-date'
                                            ? `Up to date${s.version ? ` · from rpf ${s.version}` : ''}`
                                            : 'Not installed'
                                }
                            >
                                <Badge
                                    variant={
                                        s.state === 'up-to-date'
                                            ? 'success'
                                            : s.state === 'not-installed'
                                              ? 'outline'
                                              : 'warning'
                                    }
                                >
                                    {s.state === 'up-to-date'
                                        ? 'up to date'
                                        : s.state === 'not-installed'
                                          ? 'not installed'
                                          : s.state}
                                </Badge>
                            </SettingsRow>
                        ))}
                    </SettingsSection>
                );
            })}
            {sync.error && <p className="text-xs text-destructive-foreground">{sync.error.message}</p>}
            {report && (
                <p className="px-1 text-xs text-muted-foreground">
                    {report
                        .map(
                            (r) =>
                                `${r.name}: ${r.action.replace('-', ' ')}${r.edited?.length ? ` (kept ${r.edited.length} edited)` : ''}${r.overwritten?.length ? ` (yours saved as .orig)` : ''}`
                        )
                        .join(' · ')}
                </p>
            )}
        </>
    );
}

/* ================================ Update ================================ */

/**
 * The update itself (design §3.8 "Update", in About as the reference app has it): the installer and the exact command,
 * and Update, which asks first and then works like the sidebar's update button (Forge stops, a helper installs and
 * starts it again, the page reloads). A failed update shows its reason, npm's log and the installer's last lines.
 * @param st the updater state
 */
function UpdateRow({ st }: { st: RouterOutputs['about']['update'] & {} }) {
    const trpc = useTRPC();
    const run = useMutation(trpc.about.runUpdate.mutationOptions());
    const [confirming, setConfirming] = React.useState(false);
    const failed = st.status === 'available' && st.errorContext === 'install';
    return (
        <SettingsRow
            title={`Update to rpf ${st.latest}`}
            description={
                <>
                    Runs <code className="font-mono">{st.command}</code> ({st.installer}) after Forge stops, then starts
                    Forge again.
                    {failed && st.log.length > 0 && (
                        <pre className="mt-2 max-h-48 overflow-auto rounded-md bg-muted p-2 font-mono text-2xs whitespace-pre-wrap text-foreground/80">
                            {st.log.join('\n')}
                        </pre>
                    )}
                    {(failed || st.status === 'updating') && (
                        <span
                            className={cn(
                                'mt-1 block',
                                failed ? 'text-destructive-foreground' : 'text-muted-foreground'
                            )}
                        >
                            {failed
                                ? st.message
                                : `${updateProgress(st) || 'Starting…'} Forge restarts when the install is done; this page reconnects.`}
                        </span>
                    )}
                </>
            }
        >
            <Button size="sm" disabled={st.status === 'updating' || run.isPending} onClick={() => setConfirming(true)}>
                {st.status === 'updating' ? (
                    <>
                        <Spinner size="xs" /> Updating…
                    </>
                ) : failed ? (
                    'Retry update'
                ) : (
                    'Update'
                )}
            </Button>
            <UpdateConfirmDialog
                open={confirming}
                version={st.latest ?? ''}
                onCancel={() => setConfirming(false)}
                onConfirm={() => {
                    setConfirming(false);
                    void startUpdate(() => run.mutateAsync());
                }}
            />
        </SettingsRow>
    );
}
