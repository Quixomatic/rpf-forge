import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
    CheckIcon,
    ChevronDownIcon,
    CopyIcon,
    DownloadIcon,
    FolderOpenIcon,
    PlusIcon,
    ServerIcon,
    SparklesIcon,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { setUi } from '@/lib/ui-state';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/form';
import { BrandLockup } from '@/components/brand';
import { ProviderGlyph } from '@/components/chat/composer';
import { useOpenProject } from '@/components/sidebar';
import { AddProviderDialog } from './settings-providers';
import { ProfileForm } from './settings-instances';

/**
 * First-run onboarding (design §17), the reference app's welcome page with Forge's steps: one scrolling page of
 * bands (label left, rows right) for the **Instance** (rpf profiles, verified ones shown as done, or add one with the
 * Instances form), the **AI provider** (connections with their state, or the Add provider dialog) and the **First
 * project** (New / Pull / Copy through the wizard, or open a folder). The footer's Start finishes (the project, or
 * the projects home); "Start without a project" skips. Either stamps forge.json so the page doesn't come back unless
 * Settings › About opens it again. Each band reflects the real state, so leaving and coming back resumes.
 */

const HINT_KEY = 'forge.hint';

/** A band: its label on the left, its rows on the right. */
function Band({ title, children }: { title: string; children: React.ReactNode }) {
    return (
        <section className="grid gap-x-10 border-b border-border/60 py-4 sm:grid-cols-[7rem_minmax(0,1fr)]">
            <h2 className="text-sm leading-10 text-muted-foreground">{title}</h2>
            <div className="min-w-0">{children}</div>
        </section>
    );
}

/** One row with the shared icon column, a name and detail, and a status or action on the right. */
function Row({
    icon,
    name,
    detail,
    ready,
    action,
}: {
    icon: React.ReactNode;
    name: React.ReactNode;
    detail?: React.ReactNode;
    ready?: boolean;
    action?: React.ReactNode;
}) {
    return (
        <div className="flex min-h-10 items-center gap-3 py-1">
            <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">{icon}</span>
            <div className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-foreground">{name}</span>
                {detail && <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{detail}</p>}
            </div>
            <div className="shrink-0">
                {ready ? (
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-success-foreground">
                        <CheckIcon className="size-3.5" /> Ready
                    </span>
                ) : (
                    action
                )}
            </div>
        </div>
    );
}

/** An "add more" row that expands (the reference app's collapsible add row). */
function AddRow({ label, open, onToggle }: { label: string; open: boolean; onToggle: () => void }) {
    return (
        <button
            type="button"
            onClick={onToggle}
            aria-expanded={open}
            className="group flex min-h-10 w-full items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
            <span className="flex size-5 items-center justify-center text-muted-foreground">
                <PlusIcon className="size-4" />
            </span>
            <span className="text-sm text-muted-foreground group-hover:text-foreground">{label}</span>
            <ChevronDownIcon
                className={cn('ml-auto size-4 text-muted-foreground transition-transform', open && 'rotate-180')}
            />
        </button>
    );
}

export function WelcomePage() {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const nav = useNavigate();
    const meta = useQuery(trpc.meta.queryOptions());
    const profilesQ = useQuery({ ...trpc.profiles.list.queryOptions(), retry: false });
    const settingsQ = useQuery(trpc.settings.get.queryOptions());
    const projects = useQuery(trpc.projects.list.queryOptions());
    // Every Claude connection's status (each its own account), by connection id.
    const claude = useQuery(trpc.claude.statuses.queryOptions());
    const refreshClaude = useMutation(trpc.claude.refreshAll.mutationOptions());
    const done = useMutation(trpc.settings.setOnboarded.mutationOptions());
    const open = useOpenProject();
    const [addingInstance, setAddingInstance] = React.useState(false);
    const [addingProvider, setAddingProvider] = React.useState(false);
    const [folder, setFolder] = React.useState('');
    const [openingFolder, setOpeningFolder] = React.useState(false);

    const profiles = profilesQ.data?.profiles || [];
    const hasClaude = ((settingsQ.data?.connections || []) as any[]).some((c) => c.kind === 'claude-subscription');
    // The first look at a Claude connection runs its probe (no API request), as the providers panel does.
    const unchecked = Object.values(claude.data || {}).some((x) => x.status === 'unknown');
    React.useEffect(() => {
        if (hasClaude && unchecked && !refreshClaude.isPending) refreshClaude.mutate({ force: false });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [hasClaude, unchecked]);
    const conns = ((settingsQ.data?.connections || []) as any[]).filter((c) => c.kind !== 'mock' || meta.data?.devMock);
    const list = projects.data || [];
    const instanceReady = profiles.some((p: any) => p.verifiedAt);
    const providerReady = conns.some(
        (c) =>
            c.enabled &&
            (c.kind === 'claude-subscription' ? claude.data?.[c.id]?.status === 'ready' : !c.needsKey || c.key.set)
    );

    /** Finishes onboarding and lands in the newest project (with the one-time hint), or on the projects home. */
    const start = () =>
        done.mutate(
            { done: true },
            {
                onSuccess: () => {
                    qc.invalidateQueries({ queryKey: trpc.settings.get.queryKey() });
                    const p = list[0];
                    if (p) {
                        localStorage.setItem(HINT_KEY, '1');
                        nav({ to: '/p/$projectId', params: { projectId: p.id } });
                    } else nav({ to: '/' });
                },
            }
        );

    return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
            <div className="min-h-0 flex-1 overflow-y-auto">
                <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-6 pt-12 pb-8 sm:pt-20">
                    <div className="self-start">
                        <BrandLockup height={28} />
                    </div>
                    <h1 className="mt-6 text-2xl font-semibold tracking-tight text-foreground">Welcome to Forge</h1>
                    <p className="mt-1.5 text-sm text-muted-foreground">
                        Setting up <span className="text-foreground">rpf {meta.data?.version}</span> on this computer.
                    </p>
                    <div className="mt-10 border-t border-border/60">
                        <Band title="Instance">
                            {profiles.map((p: any) => (
                                <Row
                                    key={p.name}
                                    icon={<ServerIcon className="size-4" />}
                                    name={p.name}
                                    detail={`${p.instance.replace(/^https?:\/\//, '')} · ${p.signIn}${p.verifiedAt ? ` · signed in as ${p.verifiedAs}` : ''}`}
                                    ready={!!p.verifiedAt}
                                    action={<VerifyButton name={p.name} />}
                                />
                            ))}
                            {profiles.length === 0 && (
                                <p className="text-sm leading-10 text-muted-foreground">
                                    Add the ServiceNow instance your portals live on. The rpf CLI uses the same
                                    profiles.
                                </p>
                            )}
                            <AddRow
                                label={profiles.length ? 'Add another instance' : 'Add an instance'}
                                open={addingInstance}
                                onToggle={() => setAddingInstance(!addingInstance)}
                            />
                            {addingInstance && (
                                <div className="pb-2">
                                    <ProfileForm
                                        kinds={profilesQ.data?.kinds || []}
                                        kindSecrets={profilesQ.data?.kindSecrets || {}}
                                        taken={profiles.map((p: any) => p.name)}
                                        onDone={() => setAddingInstance(false)}
                                    />
                                </div>
                            )}
                        </Band>
                        <Band title="AI provider">
                            {conns.map((c) => (
                                <Row
                                    key={c.id}
                                    icon={<ProviderGlyph kind={c.kind} name={c.name} accent={c.accentColor} />}
                                    name={c.name}
                                    detail={
                                        c.kind === 'claude-subscription'
                                            ? claude.data?.[c.id]?.headline
                                            : c.needsKey && !c.key.set
                                              ? 'Add a key in Settings › Providers and models'
                                              : undefined
                                    }
                                    ready={
                                        c.enabled &&
                                        (c.kind === 'claude-subscription'
                                            ? claude.data?.[c.id]?.status === 'ready'
                                            : !c.needsKey || c.key.set)
                                    }
                                    action={
                                        <Button
                                            size="xs"
                                            variant="outline"
                                            onClick={() =>
                                                nav({ to: '/welcome', search: { settings: 'providers' } as any })
                                            }
                                        >
                                            Set up
                                        </Button>
                                    }
                                />
                            ))}
                            {conns.length === 0 && (
                                <p className="text-sm leading-10 text-muted-foreground">
                                    Add an API key, or use your Claude plan through Claude Code.
                                </p>
                            )}
                            <AddRow
                                label={conns.length ? 'Add another provider' : 'Add a provider'}
                                open={addingProvider}
                                onToggle={() => setAddingProvider(!addingProvider)}
                            />
                            <AddProviderDialog
                                open={addingProvider}
                                onOpenChange={setAddingProvider}
                                existing={conns.map((c) => c.id)}
                                devMock={!!meta.data?.devMock}
                                onAdded={() => qc.invalidateQueries({ queryKey: trpc.settings.get.queryKey() })}
                            />
                        </Band>
                        <Band title="First project">
                            {list.slice(0, 3).map((p) => (
                                <Row
                                    key={p.id}
                                    icon={<FolderOpenIcon className="size-4" />}
                                    name={p.name}
                                    detail={p.path}
                                    ready
                                />
                            ))}
                            <div className="grid gap-2 py-2 sm:grid-cols-3">
                                {[
                                    { id: 'new' as const, icon: SparklesIcon, label: 'New portal' },
                                    { id: 'pull' as const, icon: DownloadIcon, label: 'Pull a portal' },
                                    { id: 'copy' as const, icon: CopyIcon, label: 'Copy a portal' },
                                ].map((c) => (
                                    <button
                                        key={c.id}
                                        type="button"
                                        disabled={!profiles.length}
                                        title={profiles.length ? undefined : 'Add an instance first'}
                                        onClick={() => setUi({ newProject: c.id })}
                                        className="flex h-10 items-center gap-2.5 rounded-lg border bg-card/40 px-3 text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                                    >
                                        <c.icon className="size-4 text-icon-muted" /> {c.label}
                                    </button>
                                ))}
                            </div>
                            <AddRow
                                label="Open a folder"
                                open={openingFolder}
                                onToggle={() => setOpeningFolder(!openingFolder)}
                            />
                            {openingFolder && (
                                <form
                                    className="flex gap-2 pb-2 ps-8"
                                    onSubmit={(e) => {
                                        e.preventDefault();
                                        if (folder.trim()) open.mutate({ path: folder.trim() });
                                    }}
                                >
                                    <Input
                                        size="compact"
                                        mono
                                        placeholder="C:\path\to\workspace"
                                        value={folder}
                                        onChange={(e) => setFolder(e.target.value)}
                                        aria-label="Folder path"
                                    />
                                    <Button size="sm" type="submit" disabled={!folder.trim() || open.isPending}>
                                        Open
                                    </Button>
                                </form>
                            )}
                            {open.error && (
                                <p className="ps-8 text-xs text-destructive-foreground">{open.error.message}</p>
                            )}
                        </Band>
                    </div>
                    <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
                        {list.length ? (
                            <span />
                        ) : (
                            <Button variant="ghost-muted" disabled={done.isPending} onClick={start}>
                                Start without a project
                            </Button>
                        )}
                        <div className="flex items-center gap-3">
                            {!(instanceReady && providerReady) && (
                                <span className="text-xs text-muted-foreground">
                                    {!instanceReady ? 'Verify an instance' : 'Set up a provider'} to use everything.
                                </span>
                            )}
                            <Button disabled={done.isPending} onClick={start}>
                                {done.isPending ? 'Starting…' : 'Start'}
                            </Button>
                        </div>
                    </div>
                    <p className="mt-auto pt-12 text-2xs leading-relaxed text-muted-foreground/70">
                        Forge runs on this computer. Keys and instance credentials stay in rpf's encrypted store; model
                        calls go only to the providers you add.
                    </p>
                </div>
            </div>
        </div>
    );
}

/** Verify (GET /status as the profile) for an instance row that isn't verified yet. */
function VerifyButton({ name }: { name: string }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const verify = useMutation(
        trpc.profiles.verify.mutationOptions({
            onSettled: () => qc.invalidateQueries({ queryKey: trpc.profiles.list.queryKey() }),
        })
    );
    return (
        <span className="flex items-center gap-2">
            {verify.error && (
                <span className="max-w-56 truncate text-xs text-destructive-foreground">{verify.error.message}</span>
            )}
            <Button size="xs" variant="outline" disabled={verify.isPending} onClick={() => verify.mutate({ name })}>
                {verify.isPending ? 'Checking…' : 'Verify'}
            </Button>
        </span>
    );
}

/**
 * The one-time hint after onboarding (design §17: "a short hint about Preview and the chat"), shown on the project's
 * first screen until dismissed.
 */
export function WelcomeHint() {
    const [show, setShow] = React.useState(() => localStorage.getItem(HINT_KEY) === '1');
    if (!show) return null;
    return (
        <div className="mx-auto mb-4 flex max-w-xl items-start gap-3 rounded-xl border border-info/30 bg-info/8 px-4 py-3 text-sm dark:bg-info/16">
            <SparklesIcon className="mt-0.5 size-4 shrink-0 text-info-foreground" />
            <div className="min-w-0 flex-1">
                <p className="font-medium">Your project is open</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                    The portal runs in Preview on the right as you. Ask Forge below to change it; edits show as rows you
                    can diff and undo, and nothing reaches the instance until you push.
                </p>
            </div>
            <Button
                size="xs"
                variant="ghost-muted"
                onClick={() => {
                    localStorage.removeItem(HINT_KEY);
                    setShow(false);
                }}
            >
                Got it
            </Button>
        </div>
    );
}
