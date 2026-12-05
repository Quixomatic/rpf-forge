import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import {
    CheckIcon,
    ChevronDownIcon,
    LockIcon,
    LockOpenIcon,
    PlusIcon,
    RefreshCwIcon,
    StarIcon,
    Trash2Icon,
    XIcon,
    ImageIcon,
    ImageOffIcon,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { cn, relTime } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Field, Input, Switch } from '@/components/ui/form';
import {
    Badge,
    DialogContent,
    DialogRoot,
    MenuContent,
    MenuItem,
    MenuLabel,
    MenuRoot,
    MenuSeparator,
    MenuTrigger,
} from '@/components/ui/primitives';
import { ProviderGlyph } from '@/components/chat/composer';
import { AccentColorPicker } from '@/components/ui/color-picker';
import { settingTargetId } from '@/lib/settings-search';
import { LoadError } from '@/components/ui/loading';

/**
 * Settings › Providers and models (design §3.7), the reference app's provider panel: a two-pane group with the
 * connections listed on the left (glyph, name, status line, enable switch) and the selected one's editor on the
 * right (status, display name, key or sign-in, endpoint, models with favorites and picker visibility, Test, Remove);
 * then Defaults (chat and helper model, "Overridden for this project") and Prices. "Add provider" is the reference
 * app's three-step dialog (Provider → Identity → Config).
 */

type Conn = {
    id: string;
    kind: string;
    name: string;
    enabled: boolean;
    baseURL?: string;
    headers?: Record<string, string>;
    binaryPath?: string;
    homePath?: string;
    models: {
        id: string;
        name?: string;
        context?: number;
        vision?: boolean;
        visionSet?: boolean;
        reasoning?: boolean;
        hidden?: boolean;
        custom?: boolean;
    }[];
    accentColor?: string;
    environment?: { name: string; value?: string; sensitive: boolean; set?: boolean }[];
    defaultModel?: string;
    checkedAt?: string;
    status?: 'ready' | 'error' | 'unknown';
    message?: string;
    key: { set: boolean; last4: string };
    needsKey: boolean;
};

/** Connection kinds the Add provider dialog offers (the replay model only in development). */
const KINDS: { kind: string; label: string; description: string }[] = [
    { kind: 'claude-subscription', label: 'Claude', description: 'Your Claude plan through Claude Code (Agent SDK)' },
    { kind: 'anthropic', label: 'Anthropic API', description: 'Claude models with an API key' },
    { kind: 'openai', label: 'OpenAI', description: 'GPT models with an API key' },
    { kind: 'google', label: 'Google', description: 'Gemini models with an API key' },
    { kind: 'zai', label: 'z.ai', description: 'GLM 5.3 and GLM 5.3 Flash' },
    { kind: 'openai-compatible', label: 'OpenAI-compatible', description: 'Any endpoint that speaks the OpenAI API' },
];
const KIND_LABEL: Record<string, string> = Object.fromEntries(KINDS.map((k) => [k.kind, k.label]));
KIND_LABEL.mock = 'Replay (development)';

const ZAI = {
    general: 'https://api.z.ai/api/paas/v4',
    coding: 'https://api.z.ai/api/coding/paas/v4',
};

/** A titled section (the reference app's settings section: h2 text-base semibold, grouped rows). */
export function SettingsSection({
    title,
    action,
    children,
    plain,
}: {
    title: React.ReactNode;
    action?: React.ReactNode;
    children: React.ReactNode;
    /** No grouped container (the providers panel brings its own). */
    plain?: boolean;
}) {
    return (
        <section className="space-y-2.5">
            <div className="flex min-h-7 items-center gap-2 px-3 sm:px-4">
                <h2 className="text-base font-semibold">{title}</h2>
                <div className="ml-auto flex items-center gap-1">{action}</div>
            </div>
            {plain ? (
                children
            ) : (
                <div className="overflow-hidden rounded-xl border border-border/60 bg-card/40 shadow-xs/5 *:not-first:border-t *:not-first:border-border/50">
                    {children}
                </div>
            )}
        </section>
    );
}

/** One settings row: title and description left, the control right (stacks on narrow widths). */
export function SettingsRow({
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
            className="grid items-center gap-x-8 gap-y-2 px-3 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:px-4"
        >
            <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">{title}</div>
                {description && (
                    <div className="mt-0.5 max-w-2xl text-xs leading-normal text-muted-foreground">{description}</div>
                )}
            </div>
            {children !== undefined && <div className="flex max-w-[28rem] min-w-0 justify-end gap-2">{children}</div>}
        </div>
    );
}

/** Status of a connection as the list row and editor show it (the reference app's headlines and dot colors). */
function connStatus(c: Conn, claude?: any): { dot: string; headline: string; detail?: string } {
    if (!c.enabled) return { dot: 'bg-muted-foreground/50', headline: 'Disabled' };
    if (c.kind === 'claude-subscription') {
        const s = claude?.status;
        return {
            dot: s === 'ready' ? 'bg-success' : s === 'error' ? 'bg-destructive' : 'bg-warning',
            headline: claude?.headline || 'Checking provider status',
            detail: claude?.message,
        };
    }
    if (c.kind === 'mock') return { dot: 'bg-success', headline: 'Available' };
    if (c.needsKey && !c.key.set)
        return { dot: 'bg-destructive', headline: 'Not authenticated · API key', detail: 'Add a key' };
    if (c.status === 'error') return { dot: 'bg-destructive', headline: 'Needs attention', detail: c.message };
    return {
        dot: 'bg-success',
        headline: `Authenticated · API key ••••${c.key.last4}`,
        detail: c.status === 'ready' ? c.message : undefined,
    };
}

/** The project the settings modal sits over, from the URL (/p/<id>/…), for the per-project override. */
function useCurrentProject(): string {
    const path = useRouterState({ select: (s) => s.location.pathname });
    return /^\/p\/([^/]+)/.exec(path)?.[1] || '';
}

/** "Checked 5m ago" with the reference app's mono digits. */
function Checked({ at }: { at?: string }) {
    if (!at) return <>Not checked yet</>;
    if (relTime(at) === 'now') return <>Checked just now</>;
    return (
        <>
            Checked <span className="font-mono tabular-nums">{relTime(at)}</span> ago
        </>
    );
}

export function ProvidersSettings() {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const s = useQuery(trpc.settings.get.queryOptions());
    const meta = useQuery(trpc.meta.queryOptions());
    const conns = (s.data?.connections || []) as Conn[];
    const hasClaude = conns.some((c) => c.kind === 'claude-subscription');
    // Each Claude connection has its own status (its own config folder and account), by connection id.
    const claude = useQuery({ ...trpc.claude.statuses.queryOptions(), enabled: hasClaude });
    const refreshClaude = useMutation(trpc.claude.refreshAll.mutationOptions());
    const invalidate = () => {
        qc.invalidateQueries({ queryKey: trpc.settings.get.queryKey() });
        qc.invalidateQueries({ queryKey: trpc.claude.pathKey() });
    };
    const save = useMutation(trpc.settings.saveConnection.mutationOptions({ onSuccess: invalidate }));
    const [selected, setSelected] = React.useState('');
    const [adding, setAdding] = React.useState(false);
    const cur = conns.find((c) => c.id === selected) || conns[0];
    // The first look at a Claude connection (or one whose settings changed) runs its probe (no API request); the
    // others keep their cached status.
    const unchecked = Object.values(claude.data || {}).some((x) => x.status === 'unknown');
    React.useEffect(() => {
        if (hasClaude && unchecked && !refreshClaude.isPending) refreshClaude.mutate({ force: false });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [hasClaude, unchecked]);
    const lastChecked = [...Object.values(claude.data || {}).map((x) => x.checkedAt), ...conns.map((c) => c.checkedAt)]
        .filter(Boolean)
        .sort()
        .at(-1);

    // Settings live in the server's memory: the read is instant, so no placeholder (just no "No providers" flash).
    if (s.isLoading) return null;
    if (s.error && !s.data)
        return <LoadError title="Couldn't load the providers" error={s.error} onRetry={() => void s.refetch()} />;
    return (
        <>
            <SettingsSection
                title="Providers and models"
                plain
                action={
                    <>
                        <Button
                            size="xs"
                            variant="ghost-muted"
                            aria-label="Refresh provider status"
                            onClick={() => hasClaude && refreshClaude.mutate()}
                        >
                            <RefreshCwIcon className={cn(refreshClaude.isPending && 'animate-spin')} />
                            {refreshClaude.isPending ? 'Refreshing providers' : <Checked at={lastChecked} />}
                        </Button>
                        <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label="Add provider"
                            title="Add provider"
                            onClick={() => setAdding(true)}
                        >
                            <PlusIcon />
                        </Button>
                    </>
                }
            >
                <div className="@container/providers">
                    <div className="overflow-hidden rounded-xl border border-border/60 bg-card/40 shadow-xs/5 @min-[48rem]/providers:grid @min-[48rem]/providers:min-h-[32rem] @min-[48rem]/providers:grid-cols-[17rem_minmax(0,1fr)]">
                        <div className="border-b border-border/60 bg-muted/10 @min-[48rem]/providers:border-e @min-[48rem]/providers:border-b-0">
                            <div className="divide-y divide-border/50">
                                {conns.map((c) => {
                                    const cs = claude.data?.[c.id];
                                    const st = connStatus(c, cs);
                                    const on = cur?.id === c.id;
                                    return (
                                        <div
                                            key={c.id}
                                            role="button"
                                            tabIndex={0}
                                            onClick={() => setSelected(c.id)}
                                            onKeyDown={(e) => e.key === 'Enter' && setSelected(c.id)}
                                            className={cn(
                                                'group relative flex min-h-18 cursor-default items-center gap-3 px-3 py-3 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4',
                                                on ? 'bg-foreground/[0.06]' : 'hover:bg-muted/25',
                                                !c.enabled && 'opacity-60'
                                            )}
                                        >
                                            <span className="flex size-5 items-center justify-center">
                                                <ProviderGlyph
                                                    kind={c.kind}
                                                    name={c.name}
                                                    accent={c.accentColor}
                                                    badge={hasBadge(c, conns)}
                                                />
                                            </span>
                                            <div className="min-w-0 flex-1">
                                                <div className="flex items-center gap-2">
                                                    <span className="truncate text-sm font-medium text-foreground">
                                                        {c.name}
                                                    </span>
                                                    {c.kind === 'claude-subscription' && cs?.version && (
                                                        <code className="max-w-24 truncate text-xs text-muted-foreground">
                                                            v{cs.version}
                                                        </code>
                                                    )}
                                                </div>
                                                <div className="mt-0.5 flex items-start gap-1.5 text-xs text-muted-foreground/80">
                                                    {st.dot !== 'bg-success' && (
                                                        <span
                                                            className={cn(
                                                                'mt-1.5 size-1.5 shrink-0 rounded-full',
                                                                st.dot
                                                            )}
                                                        />
                                                    )}
                                                    <span className="line-clamp-2">{st.headline}</span>
                                                </div>
                                            </div>
                                            <span onClick={(e) => e.stopPropagation()}>
                                                <Switch
                                                    checked={c.enabled}
                                                    aria-label={`Turn ${c.name} ${c.enabled ? 'off' : 'on'}`}
                                                    onCheckedChange={(v) =>
                                                        save.mutate({ connection: strip({ ...c, enabled: v }) })
                                                    }
                                                />
                                            </span>
                                        </div>
                                    );
                                })}
                                <button
                                    type="button"
                                    onClick={() => setAdding(true)}
                                    className="flex w-full items-center gap-3 px-3 py-3 text-sm text-muted-foreground outline-none hover:bg-muted/25 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4"
                                >
                                    <span className="flex size-5 items-center justify-center">
                                        <PlusIcon className="size-4" />
                                    </span>
                                    Add provider
                                </button>
                            </div>
                        </div>
                        <div className="min-w-0 space-y-6 py-4">
                            {cur ? (
                                <ConnectionEditor
                                    key={cur.id}
                                    c={cur}
                                    claude={claude.data?.[cur.id]}
                                    badge={hasBadge(cur, conns)}
                                    onRemoved={() => setSelected('')}
                                />
                            ) : (
                                <div className="px-6 py-16 text-center">
                                    <p className="text-sm font-medium">No providers yet</p>
                                    <p className="mt-1 text-xs text-muted-foreground">
                                        Add an API key, or use your Claude plan through Claude Code.
                                    </p>
                                    <Button size="sm" className="mt-4" onClick={() => setAdding(true)}>
                                        <PlusIcon /> Add provider
                                    </Button>
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            </SettingsSection>
            <DefaultsSection conns={conns} />
            <PricesSection />
            <AddProviderDialog
                open={adding}
                onOpenChange={setAdding}
                existing={conns.map((c) => c.id)}
                devMock={!!meta.data?.devMock}
                onAdded={(id) => setSelected(id)}
            />
        </>
    );
}

/**
 * The connection as saveConnection takes it: no key hint or derived fields, and sensitive variables without values
 * unless one was just typed (the server keeps the stored ones).
 */
function strip(c: Conn): any {
    const { key: _k, needsKey: _n, ...rest } = c;
    if (rest.environment)
        rest.environment = rest.environment.map(({ set: _s, ...v }) =>
            v.sensitive && v.value === undefined ? { name: v.name, sensitive: true } : v
        );
    return rest;
}

/**
 * Whether a connection's mark carries its initials badge: it has an accent color, or another connection shares its
 * kind (the reference app's instance badge rule; disabled ones count only among disabled ones).
 */
function hasBadge(c: Conn, all: Conn[]): boolean {
    return !!c.accentColor || all.filter((x) => x.kind === c.kind && (x.enabled || !c.enabled)).length > 1;
}

/** The editor of one connection (the right pane). */
function ConnectionEditor({
    c,
    claude,
    badge,
    onRemoved,
}: {
    c: Conn;
    claude?: any;
    badge: boolean;
    onRemoved: () => void;
}) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    // A changed binary, folder or Variable makes the Claude status stale: refetch it so the probe runs again.
    const invalidate = () => {
        qc.invalidateQueries({ queryKey: trpc.settings.get.queryKey() });
        qc.invalidateQueries({ queryKey: trpc.claude.pathKey() });
    };
    const save = useMutation(trpc.settings.saveConnection.mutationOptions({ onSuccess: invalidate }));
    const remove = useMutation(trpc.settings.removeConnection.mutationOptions({ onSuccess: invalidate }));
    const test = useMutation(trpc.settings.testConnection.mutationOptions({ onSuccess: invalidate }));
    const refreshClaude = useMutation(trpc.claude.refresh.mutationOptions());
    const [name, setName] = React.useState(c.name);
    const [key, setKey] = React.useState('');
    const [replacing, setReplacing] = React.useState(!c.key.set);
    const [base, setBase] = React.useState(c.baseURL || '');
    const [bin, setBin] = React.useState(c.binaryPath || '');
    const [home, setHome] = React.useState(c.homePath || '');
    const [confirm, setConfirm] = React.useState(false);
    const st = connStatus(c, claude);
    const commit = (patch: Partial<Conn>, apiKey?: string) =>
        save.mutate({ connection: strip({ ...c, ...patch }), ...(apiKey !== undefined ? { apiKey } : {}) });

    return (
        <>
            <div className="flex min-h-7 items-center gap-2 px-3 sm:px-4">
                <ProviderGlyph kind={c.kind} name={c.name} accent={c.accentColor} badge={badge} />
                <h3 className="text-base font-semibold">{c.name}</h3>
                <Badge variant="outline">{KIND_LABEL[c.kind] || c.kind}</Badge>
                {c.kind === 'claude-subscription' && claude?.version && (
                    <code className="text-xs text-muted-foreground">v{claude.version}</code>
                )}
                <div className="ml-auto flex items-center gap-1">
                    {confirm ? (
                        <>
                            <span className="text-xs text-muted-foreground">Remove {c.name} and its key?</span>
                            <Button size="xs" variant="ghost-muted" onClick={() => setConfirm(false)}>
                                Cancel
                            </Button>
                            <Button
                                size="xs"
                                variant="destructive"
                                onClick={() => remove.mutate({ id: c.id }, { onSuccess: onRemoved })}
                            >
                                Remove
                            </Button>
                        </>
                    ) : (
                        <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={`Remove ${c.name}`}
                            title="Remove"
                            onClick={() => setConfirm(true)}
                        >
                            <Trash2Icon />
                        </Button>
                    )}
                </div>
            </div>
            <SettingsSection title="Connection" plain>
                <div className="mx-3 overflow-hidden rounded-xl border border-border/60 bg-card/40 shadow-xs/5 *:not-first:border-t *:not-first:border-border/50 sm:mx-4">
                    <SettingsRow
                        title="Status"
                        description={
                            <>
                                <span className="inline-flex items-center gap-1.5">
                                    <span className={cn('size-1.5 rounded-full', st.dot)} />
                                    {st.headline}
                                </span>
                                {st.detail && <span className="block">{st.detail}</span>}
                                {c.kind === 'claude-subscription' && claude?.advisory && (
                                    <span className="block text-warning-foreground">{claude.advisory}</span>
                                )}
                                {test.data && (
                                    <span
                                        className={cn(
                                            'block',
                                            test.data.ok ? 'text-success-foreground' : 'text-destructive-foreground'
                                        )}
                                    >
                                        {test.data.ok
                                            ? `Test passed: ${test.data.model} replied in ${test.data.latencyMs} ms${test.data.models !== undefined ? ` · ${test.data.models} models available` : ''}`
                                            : `Test failed: ${test.data.message}`}
                                    </span>
                                )}
                            </>
                        }
                    >
                        <Button
                            size="xs"
                            variant="outline"
                            disabled={test.isPending || refreshClaude.isPending}
                            onClick={() =>
                                c.kind === 'claude-subscription'
                                    ? refreshClaude.mutate({ connectionId: c.id })
                                    : test.mutate({ id: c.id })
                            }
                        >
                            {test.isPending || refreshClaude.isPending
                                ? 'Checking…'
                                : c.kind === 'claude-subscription'
                                  ? 'Refresh'
                                  : 'Test'}
                        </Button>
                    </SettingsRow>
                    <SettingsRow
                        title="Display name"
                        description="Shown in the provider list and the model picker. The accent color badges its mark."
                    >
                        <AccentColorPicker
                            name={c.name}
                            value={c.accentColor}
                            onCommit={(hex) => commit({ accentColor: hex || undefined })}
                        />
                        <Input
                            size="compact"
                            className="w-56"
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                            onBlur={() => name.trim() && name !== c.name && commit({ name: name.trim() })}
                        />
                    </SettingsRow>
                    {c.needsKey && (
                        <SettingsRow
                            title="API key"
                            description="Kept encrypted in rpf's credential store. Forge never shows it again or sends it to the browser."
                        >
                            {replacing ? (
                                <>
                                    <Input
                                        size="compact"
                                        type="password"
                                        className="w-56"
                                        autoComplete="off"
                                        placeholder="Paste the key"
                                        value={key}
                                        onChange={(e) => setKey(e.target.value)}
                                    />
                                    <Button
                                        size="xs"
                                        disabled={!key.trim()}
                                        onClick={() => {
                                            commit({}, key.trim());
                                            setKey('');
                                            setReplacing(false);
                                        }}
                                    >
                                        Save
                                    </Button>
                                </>
                            ) : (
                                <>
                                    <span className="self-center font-mono text-xs text-muted-foreground">
                                        set · ••••{c.key.last4}
                                    </span>
                                    <Button size="xs" variant="outline" onClick={() => setReplacing(true)}>
                                        Replace
                                    </Button>
                                </>
                            )}
                        </SettingsRow>
                    )}
                    {c.kind === 'zai' && (
                        <SettingsRow title="Endpoint" description="The general API, or the GLM Coding Plan's endpoint.">
                            <div className="inline-flex rounded-[var(--control-radius)] border border-input p-0.5">
                                {(['general', 'coding'] as const).map((k) => (
                                    <button
                                        key={k}
                                        type="button"
                                        onClick={() => commit({ baseURL: ZAI[k] })}
                                        className={cn(
                                            'h-6 rounded-md px-2.5 text-xs',
                                            (c.baseURL || ZAI.general) === ZAI[k]
                                                ? 'bg-accent font-medium'
                                                : 'text-muted-foreground hover:text-foreground'
                                        )}
                                    >
                                        {k === 'general' ? 'General API' : 'Coding Plan'}
                                    </button>
                                ))}
                            </div>
                        </SettingsRow>
                    )}
                    {(c.kind === 'openai-compatible' || c.kind === 'openai') && (
                        <SettingsRow
                            title="Base URL"
                            description={
                                c.kind === 'openai'
                                    ? 'Leave empty for api.openai.com.'
                                    : 'The endpoint that serves /chat/completions and /models.'
                            }
                        >
                            <Input
                                size="compact"
                                mono
                                className="w-72"
                                placeholder={c.kind === 'openai' ? 'https://api.openai.com/v1' : 'https://…/v1'}
                                value={base}
                                onChange={(e) => setBase(e.target.value)}
                                onBlur={() =>
                                    base !== (c.baseURL || '') && commit({ baseURL: base.trim() || undefined })
                                }
                            />
                        </SettingsRow>
                    )}
                    {c.kind === 'claude-subscription' && (
                        <>
                            <SettingsRow
                                title="Sign-in"
                                description="Claude Code keeps its own sign-in; Forge never reads it. Sign in once in a terminal, then Refresh."
                            >
                                <code className="self-center rounded-md bg-muted px-2 py-1 text-xs">
                                    {c.homePath?.trim()
                                        ? `CLAUDE_CONFIG_DIR=${c.homePath.trim()} claude auth login`
                                        : 'claude auth login'}
                                </code>
                            </SettingsRow>
                            <SettingsRow
                                title="Binary path"
                                description="Leave empty for the Claude Code build that comes with rpf."
                            >
                                <Input
                                    size="compact"
                                    mono
                                    className="w-56"
                                    placeholder="claude"
                                    value={bin}
                                    onChange={(e) => setBin(e.target.value)}
                                    onBlur={() =>
                                        bin !== (c.binaryPath || '') && commit({ binaryPath: bin.trim() || undefined })
                                    }
                                />
                            </SettingsRow>
                            <SettingsRow
                                title="CLAUDE_CONFIG_DIR path"
                                description={
                                    <>
                                        Another Claude Code profile (its sign-in and history).
                                        {claude?.configDir && (
                                            <span className="block font-mono break-all">Uses {claude.configDir}</span>
                                        )}
                                    </>
                                }
                            >
                                <Input
                                    size="compact"
                                    mono
                                    className="w-56"
                                    placeholder="~/.claude"
                                    value={home}
                                    onChange={(e) => setHome(e.target.value)}
                                    onBlur={() =>
                                        home !== (c.homePath || '') && commit({ homePath: home.trim() || undefined })
                                    }
                                />
                            </SettingsRow>
                        </>
                    )}
                </div>
            </SettingsSection>
            {c.kind === 'claude-subscription' && (
                <EnvironmentSection c={c} onSave={(environment) => commit({ environment })} />
            )}
            <ModelsSection c={c} onSave={(models, defaultModel) => commit({ models, defaultModel })} />
        </>
    );
}

type EnvRow = { id: number; name: string; value?: string; sensitive: boolean; set?: boolean };
let envRowId = 0;

/**
 * Environment (the reference app's per-instance Variables): extra variables for Claude Code, such as a base URL or a
 * proxy. Sensitive ones (the default) are write-only: the server keeps their values in the credential store and the
 * browser only learns that one is set. A row is saved once its name is valid.
 */
function EnvironmentSection({ c, onSave }: { c: Conn; onSave: (env: NonNullable<Conn['environment']>) => void }) {
    const [rows, setRows] = React.useState<EnvRow[]>(() =>
        (c.environment || []).map((v) => ({ ...v, id: envRowId++ }))
    );
    const valid = (n: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n);
    /**
     * Saves the rows with valid names; an unfinished row stays local until it has one, and a duplicate name waits
     * for a fix.
     */
    const publish = (next: EnvRow[]) => {
        setRows(next);
        const names = next.map((r) => r.name.trim());
        if (names.some((n, i) => n && names.indexOf(n) !== i)) return;
        onSave(
            next
                .filter((r) => valid(r.name.trim()))
                .map((r) => ({ name: r.name.trim(), sensitive: r.sensitive, value: r.value, set: r.set }))
        );
        // The typed secret has been sent; the browser forgets it.
        setRows(next.map((r) => (r.sensitive ? { ...r, value: undefined } : r)));
    };
    const patch = (id: number, p: Partial<EnvRow>) => publish(rows.map((r) => (r.id === id ? { ...r, ...p } : r)));
    return (
        <SettingsSection title="Environment" plain>
            <div className="mx-3 overflow-hidden rounded-xl border border-border/60 bg-card/40 shadow-xs/5 sm:mx-4">
                <SettingsRow
                    title="Variables"
                    description="API keys, base URLs and other settings Claude Code reads from its environment."
                >
                    <Button
                        size="xs"
                        variant="outline"
                        onClick={() => setRows([...rows, { id: envRowId++, name: '', sensitive: true }])}
                    >
                        <PlusIcon /> Add variable
                    </Button>
                </SettingsRow>
                {rows.length > 0 && (
                    <div className="space-y-2 px-3 pb-3 sm:px-4">
                        {rows.map((r, i) => (
                            <EnvVarRow
                                key={r.id}
                                row={r}
                                index={i}
                                invalid={!!r.name.trim() && !valid(r.name.trim())}
                                onPatch={(p) => patch(r.id, p)}
                                onRemove={() => publish(rows.filter((x) => x.id !== r.id))}
                            />
                        ))}
                    </div>
                )}
            </div>
        </SettingsSection>
    );
}

/** One variable: name, value (write-only when sensitive), the sensitive toggle and remove. */
function EnvVarRow({
    row,
    index,
    invalid,
    onPatch,
    onRemove,
}: {
    row: EnvRow;
    index: number;
    invalid: boolean;
    onPatch: (p: Partial<EnvRow>) => void;
    onRemove: () => void;
}) {
    const [name, setName] = React.useState(row.name);
    const [value, setValue] = React.useState(row.sensitive ? '' : row.value || '');
    const label = row.name || `variable ${index + 1}`;
    return (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Input
                size="compact"
                mono
                className="min-w-0 flex-1 sm:w-44 sm:flex-none"
                placeholder="VARIABLE_NAME"
                spellCheck={false}
                aria-label={`Environment variable name ${index + 1}`}
                aria-invalid={invalid || undefined}
                value={name}
                onChange={(e) => setName(e.target.value)}
                onBlur={() => name !== row.name && onPatch({ name: name.trim() })}
            />
            <Input
                size="compact"
                mono
                className="min-w-0 flex-[2]"
                type={row.sensitive ? 'password' : 'text'}
                autoComplete="off"
                placeholder={row.sensitive && row.set ? 'set · type to replace' : 'value'}
                aria-label={`Value of ${label}`}
                value={value}
                onChange={(e) => setValue(e.target.value)}
                onBlur={() => {
                    // A sensitive value is sent once, then the field clears.
                    if (row.sensitive) {
                        if (!value) return;
                        onPatch({ value, set: true });
                        setValue('');
                    } else if (value !== (row.value || '')) onPatch({ value });
                }}
            />
            <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-pressed={row.sensitive}
                aria-label={`Mark ${label} as ${row.sensitive ? 'not sensitive' : 'sensitive'}`}
                title={
                    row.sensitive ? 'Sensitive: kept encrypted, never shown again' : 'Not sensitive: kept in forge.json'
                }
                onClick={() =>
                    // Turning sensitivity off drops the stored value: it was never in the browser to keep.
                    onPatch(
                        row.sensitive
                            ? { sensitive: false, value: '', set: false }
                            : { sensitive: true, value: value || undefined, set: !!value }
                    )
                }
            >
                {row.sensitive ? <LockIcon /> : <LockOpenIcon />}
            </Button>
            <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={`Remove environment variable ${label}`}
                onClick={onRemove}
            >
                <XIcon />
            </Button>
            {invalid && (
                <span className="basis-full text-xs text-destructive-foreground">
                    Names use letters, digits and underscores, and don&apos;t start with a digit.
                </span>
            )}
        </div>
    );
}

/**
 * A model's capability labels, the reference app's rule of labeling what departs from the norm: "No reasoning" only
 * when other models of the connection reason, "No images" when the model can't see screenshots (they become text),
 * plus the context window that Forge's compaction works from. Custom models prove nothing, so they get only the
 * context when one is known.
 * @param m the model
 * @param all the connection's models
 */
function capabilityLabels(m: Conn['models'][number], all: Conn['models']): string[] {
    const out: string[] = [];
    if (m.context)
        out.push(
            `${m.context >= 1_000_000 ? `${m.context / 1_000_000}M` : `${Math.round(m.context / 1000)}k`} context`
        );
    // An images setting the user chose counts for custom models too.
    if ((!m.custom || m.visionSet) && m.vision === false) out.push('No images');
    if (m.custom && m.visionSet && m.vision) out.push('Images');
    if (!m.custom && m.reasoning === false && all.some((x) => x.reasoning)) out.push('No reasoning');
    return out;
}

/** The models of a connection: favorites (the provider default), picker visibility, custom models, Refresh. */
function ModelsSection({ c, onSave }: { c: Conn; onSave: (models: Conn['models'], defaultModel?: string) => void }) {
    const trpc = useTRPC();
    const fetchModels = useMutation(trpc.settings.fetchModels.mutationOptions());
    const [filter, setFilter] = React.useState('');
    const [custom, setCustom] = React.useState('');
    const [error, setError] = React.useState('');
    const shown = c.models.filter(
        (m) => !filter || `${m.id} ${m.name || ''}`.toLowerCase().includes(filter.toLowerCase())
    );
    const visible = c.models.filter((m) => !m.hidden).length;
    const def = c.defaultModel || c.models.find((m) => !m.hidden)?.id;
    /** Merges a fetched list: known models keep their visibility; new ones join hidden when the list had models. */
    const refresh = async () => {
        setError('');
        try {
            const list = await fetchModels.mutateAsync({ id: c.id });
            const had = new Map(c.models.map((m) => [m.id, m]));
            onSave(
                list.map((m: any) => ({ ...m, hidden: had.has(m.id) ? had.get(m.id)!.hidden : c.models.length > 0 })),
                c.defaultModel
            );
        } catch (e) {
            setError((e as Error).message);
        }
    };
    const addCustom = () => {
        const id = custom.trim();
        if (!id) return setError('Enter a model slug.');
        if (id.length > 128) return setError('Model slugs must be 128 characters or less.');
        if (c.models.some((m) => m.id === id)) return setError('That model is already in the list.');
        onSave([...c.models, { id, name: id, custom: true }], c.defaultModel);
        setCustom('');
        setError('');
    };
    const move = (i: number, d: number) => {
        const next = [...c.models];
        const [m] = next.splice(i, 1);
        next.splice(i + d, 0, m!);
        onSave(next, c.defaultModel);
    };
    return (
        <SettingsSection
            title="Models"
            plain
            action={
                c.kind !== 'mock' &&
                c.kind !== 'claude-subscription' && (
                    <Button size="xs" variant="ghost-muted" disabled={fetchModels.isPending} onClick={refresh}>
                        <RefreshCwIcon className={cn(fetchModels.isPending && 'animate-spin')} /> Refresh models
                    </Button>
                )
            }
        >
            <div className="mx-3 space-y-2 sm:mx-4">
                <div className="flex flex-wrap items-center gap-2">
                    <Input
                        size="compact"
                        className="w-56"
                        placeholder="Filter models"
                        value={filter}
                        onChange={(e) => setFilter(e.target.value)}
                    />
                    <span className="text-xs text-muted-foreground">
                        {c.models.length} models · {visible} in the picker · {c.models.length - visible} hidden
                    </span>
                    <div className="ml-auto flex gap-1">
                        <Button
                            size="xs"
                            variant="ghost-muted"
                            onClick={() =>
                                onSave(
                                    c.models.map((m) => ({ ...m, hidden: false })),
                                    c.defaultModel
                                )
                            }
                        >
                            Show all
                        </Button>
                        <Button
                            size="xs"
                            variant="ghost-muted"
                            onClick={() =>
                                onSave(
                                    c.models.map((m) => ({ ...m, hidden: m.id !== def })),
                                    c.defaultModel
                                )
                            }
                        >
                            Hide all
                        </Button>
                    </div>
                </div>
                <div className="rounded-xl border border-border/60 bg-card/40 p-1 shadow-xs/5">
                    {shown.length === 0 && <p className="px-2 py-3 text-xs text-muted-foreground">No models match.</p>}
                    {shown.map((m) => {
                        const i = c.models.indexOf(m);
                        const isDef = def === m.id;
                        return (
                            <div
                                key={m.id}
                                className={cn(
                                    'group grid h-7 grid-cols-[1.5rem_minmax(0,1fr)_auto_auto_auto] items-center gap-2 rounded-md px-2 hover:bg-muted/30',
                                    m.hidden && 'opacity-50'
                                )}
                            >
                                <button
                                    type="button"
                                    aria-label={isDef ? 'The provider default' : 'Make this the provider default'}
                                    title={isDef ? 'The provider default' : 'Make this the provider default'}
                                    onClick={() =>
                                        onSave(
                                            c.models.map((x) => (x.id === m.id ? { ...x, hidden: false } : x)),
                                            m.id
                                        )
                                    }
                                    className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                                >
                                    <StarIcon className={cn('size-3.5', isDef && 'fill-current text-warning')} />
                                </button>
                                <span className="flex min-w-0 items-baseline gap-2">
                                    <span className="truncate text-sm">{m.name || m.id}</span>
                                    {(m.name || m.id) !== m.id && (
                                        <span className="truncate font-mono text-2xs text-muted-foreground/70">
                                            {m.id}
                                        </span>
                                    )}
                                    {m.custom && (
                                        <span className="shrink-0 text-2xs text-muted-foreground/70">custom</span>
                                    )}
                                </span>
                                <span className="hidden text-2xs text-muted-foreground/70 sm:inline">
                                    {capabilityLabels(m, c.models).join(' · ')}
                                </span>
                                <span className="flex gap-0.5 opacity-0 group-hover:opacity-100">
                                    {/* Whether the model can see screenshots (without it they reach it as one line). */}
                                    <Button
                                        size="xs"
                                        variant={m.vision ? 'secondary' : 'ghost-muted'}
                                        aria-pressed={!!m.vision}
                                        aria-label={`${m.id} accepts images`}
                                        title={
                                            m.vision
                                                ? 'Accepts images (click to turn off)'
                                                : 'No images (click to turn on)'
                                        }
                                        onClick={() =>
                                            onSave(
                                                c.models.map((x) =>
                                                    x.id === m.id ? { ...x, vision: !m.vision, visionSet: true } : x
                                                ),
                                                c.defaultModel
                                            )
                                        }
                                    >
                                        {m.vision ? <ImageIcon /> : <ImageOffIcon />}
                                    </Button>
                                    <Button
                                        size="xs"
                                        variant="ghost-muted"
                                        disabled={i === 0}
                                        onClick={() => move(i, -1)}
                                        aria-label="Move up"
                                    >
                                        ↑
                                    </Button>
                                    <Button
                                        size="xs"
                                        variant="ghost-muted"
                                        disabled={i === c.models.length - 1}
                                        onClick={() => move(i, 1)}
                                        aria-label="Move down"
                                    >
                                        ↓
                                    </Button>
                                    <Button
                                        size="xs"
                                        variant="ghost-muted"
                                        aria-label={`Remove ${m.id}`}
                                        onClick={() =>
                                            onSave(
                                                c.models.filter((x) => x.id !== m.id),
                                                isDef ? undefined : c.defaultModel
                                            )
                                        }
                                    >
                                        <XIcon />
                                    </Button>
                                </span>
                                <Switch
                                    checked={!m.hidden}
                                    aria-label={`Show ${m.id} in the picker`}
                                    onCheckedChange={(v) =>
                                        onSave(
                                            c.models.map((x) => (x.id === m.id ? { ...x, hidden: !v } : x)),
                                            c.defaultModel
                                        )
                                    }
                                />
                            </div>
                        );
                    })}
                </div>
                <div className="flex items-center gap-2">
                    <Input
                        size="compact"
                        mono
                        className="w-64"
                        placeholder={c.kind === 'claude-subscription' ? 'claude-sonnet-5' : 'model-slug'}
                        value={custom}
                        onChange={(e) => setCustom(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && addCustom()}
                    />
                    <Button size="xs" variant="outline" onClick={addCustom}>
                        <PlusIcon /> Add custom model
                    </Button>
                    {error && <span className="text-xs text-destructive-foreground">{error}</span>}
                </div>
            </div>
        </SettingsSection>
    );
}

/** A model chooser over every enabled connection's visible models (Defaults rows). */
function ModelSelect({
    value,
    onChange,
    none,
}: {
    value?: { connectionId: string; model: string } | null;
    onChange: (m: { connectionId: string; model: string } | null) => void;
    /** The label of the "no choice" entry ("Same as chat model", "Use default"). */
    none?: string;
}) {
    const trpc = useTRPC();
    const groups = useQuery(trpc.models.queryOptions());
    const g = groups.data?.find((x) => x.connectionId === value?.connectionId);
    const m = g?.models.find((x) => x.id === value?.model);
    return (
        <MenuRoot>
            <MenuTrigger className="inline-flex h-7 min-w-56 items-center gap-2 rounded-md border border-input bg-popover px-2.5 text-xs shadow-xs/5 outline-none hover:bg-accent/50 dark:bg-input/32">
                {g && <ProviderGlyph kind={g.kind} />}
                <span className="flex-1 truncate text-left">
                    {value ? `${g?.name || value.connectionId} · ${m?.name || value.model}` : none || 'Choose a model'}
                </span>
                <ChevronDownIcon className="size-3 opacity-60" />
            </MenuTrigger>
            <MenuContent align="end" className="min-w-64">
                {none && (
                    <>
                        <MenuItem onClick={() => onChange(null)}>
                            <span className="flex-1">{none}</span>
                            {!value && <CheckIcon />}
                        </MenuItem>
                        <MenuSeparator />
                    </>
                )}
                {groups.data?.map((x) => (
                    <React.Fragment key={x.connectionId}>
                        <MenuLabel className="flex items-center gap-1.5">
                            <ProviderGlyph kind={x.kind} /> {x.name}
                        </MenuLabel>
                        {x.models.map((mm) => (
                            <MenuItem
                                key={mm.id}
                                onClick={() => onChange({ connectionId: x.connectionId, model: mm.id })}
                            >
                                <span className="flex-1">{mm.name || mm.id}</span>
                                {value?.connectionId === x.connectionId && value.model === mm.id && <CheckIcon />}
                            </MenuItem>
                        ))}
                    </React.Fragment>
                ))}
            </MenuContent>
        </MenuRoot>
    );
}

/** Defaults: the chat and helper model, and this project's override (design §3.7, decision 1). */
function DefaultsSection({ conns }: { conns: Conn[] }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const s = useQuery(trpc.settings.get.queryOptions());
    const pid = useCurrentProject();
    const project = useQuery({ ...trpc.projects.get.queryOptions({ id: pid }), enabled: !!pid });
    const invalidate = () => {
        qc.invalidateQueries({ queryKey: trpc.settings.get.queryKey() });
        qc.invalidateQueries({ queryKey: trpc.models.queryKey() });
    };
    const setDefault = useMutation(trpc.settings.setDefault.mutationOptions({ onSuccess: invalidate }));
    const setProject = useMutation(trpc.settings.setProjectDefault.mutationOptions({ onSuccess: invalidate }));
    if (!conns.length) return null;
    const own = pid ? (s.data?.projects as any)?.[pid] || {} : {};
    return (
        <SettingsSection title="Defaults">
            <SettingsRow
                title="Chat model"
                description="New chats start with it. Yours to set; each chat keeps its own picker."
            >
                <ModelSelect
                    value={s.data?.defaults.chat}
                    onChange={(m) => setDefault.mutate({ which: 'chat', model: m })}
                />
            </SettingsRow>
            <SettingsRow title="Helper model" description="Chat titles and compaction summaries.">
                <ModelSelect
                    value={s.data?.defaults.helper}
                    none="Same as chat model"
                    onChange={(m) => setDefault.mutate({ which: 'helper', model: m })}
                />
            </SettingsRow>
            {pid && (
                <>
                    <SettingsRow
                        title={
                            <span className="inline-flex items-center gap-2">
                                Chat model for {project.data?.name || 'this project'}
                                {own.chat && <Badge variant="info">Overridden for this project</Badge>}
                            </span>
                        }
                        description="Replaces the chat model above for new chats in this project."
                    >
                        <ModelSelect
                            value={own.chat}
                            none="Use default"
                            onChange={(m) => setProject.mutate({ projectId: pid, which: 'chat', model: m })}
                        />
                    </SettingsRow>
                    <SettingsRow
                        title={
                            <span className="inline-flex items-center gap-2">
                                Helper model for {project.data?.name || 'this project'}
                                {own.helper && <Badge variant="info">Overridden for this project</Badge>}
                            </span>
                        }
                    >
                        <ModelSelect
                            value={own.helper}
                            none="Use default"
                            onChange={(m) => setProject.mutate({ projectId: pid, which: 'helper', model: m })}
                        />
                    </SettingsRow>
                </>
            )}
        </SettingsSection>
    );
}

/** Prices per million tokens for API connections; empty means the bundled price or tokens only. */
function PricesSection() {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const prices = useQuery(trpc.settings.prices.queryOptions());
    const setPrice = useMutation(
        trpc.settings.setPrice.mutationOptions({
            onSuccess: () => qc.invalidateQueries({ queryKey: trpc.settings.prices.queryKey() }),
        })
    );
    if (!prices.data?.length) return null;
    return (
        <SettingsSection title="Prices">
            <div className="grid grid-cols-[minmax(0,1fr)_5rem_5rem_5rem_6rem] items-center gap-2 px-3 py-2 text-xs text-muted-foreground sm:px-4">
                <span>Model (USD per million tokens)</span>
                <span>Input</span>
                <span>Cached</span>
                <span>Output</span>
                <span>Source</span>
            </div>
            {prices.data.map((p) => (
                <PriceRow key={p.key} row={p} onSave={(price) => setPrice.mutate({ key: p.key, price })} />
            ))}
        </SettingsSection>
    );
}

/** One price row: three number fields saved on blur; clearing all three returns to the bundled price. */
function PriceRow({
    row,
    onSave,
}: {
    row: {
        key: string;
        name: string;
        connection: string;
        price: { input: number; cached?: number; output: number; source?: string } | null;
    };
    onSave: (p: { input: number; cached?: number; output: number } | null) => void;
}) {
    const p = row.price;
    const [v, setV] = React.useState({
        input: p?.input?.toString() ?? '',
        cached: p?.cached?.toString() ?? '',
        output: p?.output?.toString() ?? '',
    });
    const commit = () => {
        if (!v.input && !v.output && !v.cached) return onSave(null);
        const n = (x: string) => (x.trim() === '' ? undefined : Number(x));
        const input = n(v.input);
        const output = n(v.output);
        if (input === undefined || output === undefined || Number.isNaN(input) || Number.isNaN(output)) return;
        const cached = n(v.cached);
        if (input === p?.input && output === p?.output && cached === p?.cached) return;
        onSave({ input, output, ...(cached !== undefined && !Number.isNaN(cached) ? { cached } : {}) });
    };
    const field = (k: 'input' | 'cached' | 'output') => (
        <Input
            size="compact"
            mono
            inputMode="decimal"
            aria-label={`${row.name} ${k} price`}
            value={v[k]}
            placeholder="—"
            onChange={(e) => setV({ ...v, [k]: e.target.value })}
            onBlur={commit}
        />
    );
    return (
        <div className="grid grid-cols-[minmax(0,1fr)_5rem_5rem_5rem_6rem] items-center gap-2 px-3 py-2 sm:px-4">
            <span className="min-w-0 truncate text-sm">
                {row.name} <span className="text-xs text-muted-foreground">· {row.connection}</span>
            </span>
            {field('input')}
            {field('cached')}
            {field('output')}
            <span className="text-xs text-muted-foreground">{p ? p.source || 'bundled' : 'set a price'}</span>
        </div>
    );
}

/** The Add provider dialog: Provider → Identity → Config (the reference app's steps and validation). */
export function AddProviderDialog({
    open,
    onOpenChange,
    existing,
    devMock,
    onAdded,
}: {
    open: boolean;
    onOpenChange: (v: boolean) => void;
    existing: string[];
    devMock: boolean;
    onAdded: (id: string) => void;
}) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const save = useMutation(trpc.settings.saveConnection.mutationOptions());
    const [step, setStep] = React.useState(0);
    const [kind, setKind] = React.useState('');
    const [label, setLabel] = React.useState('');
    const [id, setId] = React.useState('');
    const [idTouched, setIdTouched] = React.useState(false);
    const [key, setKey] = React.useState('');
    const [base, setBase] = React.useState('');
    const [error, setError] = React.useState('');
    React.useEffect(() => {
        if (!open) {
            setStep(0);
            setKind('');
            setLabel('');
            setId('');
            setIdTouched(false);
            setKey('');
            setBase('');
            setError('');
        }
    }, [open]);
    const kinds = devMock
        ? [...KINDS, { kind: 'mock', label: 'Replay (development)', description: 'Scripted streams, no network' }]
        : KINDS;
    const idProblem = !id
        ? 'Instance ID is required.'
        : id.length > 64
          ? 'Instance ID must be 64 characters or fewer.'
          : !/^[A-Za-z][A-Za-z0-9_-]*$/.test(id)
            ? "Instance ID must start with a letter and use only letters, digits, '-', or '_'."
            : existing.includes(id)
              ? `An instance named '${id}' already exists.`
              : '';
    const needsKey = kind !== 'claude-subscription' && kind !== 'mock';
    const steps = ['Provider', 'Identity', needsKey ? 'Config' : 'Check'];
    const pick = (k: string) => {
        setKind(k);
        const l = kinds.find((x) => x.kind === k)?.label || k;
        setLabel(l);
        let base = k === 'claude-subscription' ? 'claude' : k.replace(/[^a-z0-9]+/g, '-').replace(/-+$/, '');
        let n = 2;
        const first = base;
        while (existing.includes(base)) base = `${first}-${n++}`;
        setId(base);
        setStep(1);
    };
    const add = async () => {
        setError('');
        try {
            await save.mutateAsync({
                connection: {
                    id,
                    kind: kind as any,
                    name: label.trim() || id,
                    enabled: true,
                    models: [],
                    ...(base.trim() ? { baseURL: base.trim() } : kind === 'zai' ? { baseURL: ZAI.general } : {}),
                },
                ...(needsKey && key.trim() ? { apiKey: key.trim() } : {}),
            });
            qc.invalidateQueries({ queryKey: trpc.settings.get.queryKey() });
            qc.invalidateQueries({ queryKey: trpc.models.queryKey() });
            onAdded(id);
            onOpenChange(false);
        } catch (e) {
            setError(`Could not add the provider: ${(e as Error).message}`);
        }
    };
    return (
        <DialogRoot open={open} onOpenChange={onOpenChange}>
            <DialogContent
                className="max-w-xl"
                title="Add provider"
                description="Add an API key, or use your Claude plan through Claude Code."
                footer={
                    <>
                        {error && (
                            <span className="me-auto self-center text-xs text-destructive-foreground">{error}</span>
                        )}
                        <Button
                            variant="outline"
                            size="sm"
                            onClick={() => (step === 0 ? onOpenChange(false) : setStep(step - 1))}
                        >
                            {step === 0 ? 'Cancel' : 'Back'}
                        </Button>
                        {step === 1 && (
                            <Button size="sm" disabled={!!idProblem} onClick={() => setStep(2)}>
                                Next
                            </Button>
                        )}
                        {step === 2 && (
                            <Button
                                size="sm"
                                disabled={
                                    save.isPending ||
                                    (needsKey && !key.trim()) ||
                                    (kind === 'openai-compatible' && !base.trim())
                                }
                                onClick={add}
                            >
                                {save.isPending ? 'Adding...' : 'Add provider'}
                            </Button>
                        )}
                    </>
                }
            >
                <ol className="mb-4 flex items-center gap-2 text-xs">
                    {steps.map((s, i) => (
                        <li
                            key={s}
                            className={cn(
                                'flex items-center gap-2',
                                i === step ? 'font-medium text-foreground' : 'text-muted-foreground'
                            )}
                        >
                            <span
                                className={cn(
                                    'inline-flex size-5 items-center justify-center rounded-full border text-2xs',
                                    i < step && 'border-primary bg-primary text-primary-foreground',
                                    i === step && 'border-foreground'
                                )}
                            >
                                {i < step ? <CheckIcon className="size-3" /> : i + 1}
                            </span>
                            {s}
                            {i < steps.length - 1 && <span className="h-px w-6 bg-border" />}
                        </li>
                    ))}
                </ol>
                {step === 0 && (
                    <div className="grid gap-1.5">
                        {kinds.map((k) => (
                            <button
                                key={k.kind}
                                type="button"
                                onClick={() => pick(k.kind)}
                                className="flex items-center gap-3 rounded-lg border border-border/60 px-3 py-2.5 text-left outline-none hover:bg-muted/30 focus-visible:ring-2 focus-visible:ring-ring"
                            >
                                <ProviderGlyph kind={k.kind} />
                                <span className="min-w-0 flex-1">
                                    <span className="block text-sm font-medium">{k.label}</span>
                                    <span className="block text-xs text-muted-foreground">{k.description}</span>
                                </span>
                            </button>
                        ))}
                    </div>
                )}
                {step === 1 && (
                    <div className="grid gap-4">
                        <Field label="Label" description="Shown in the provider list.">
                            <Input
                                autoFocus
                                placeholder="e.g. Work"
                                value={label}
                                onChange={(e) => {
                                    setLabel(e.target.value);
                                    if (!idTouched)
                                        setId(
                                            e.target.value
                                                .toLowerCase()
                                                .replace(/[^a-z0-9_-]+/g, '-')
                                                .replace(/^-+|-+$/g, '')
                                        );
                                }}
                            />
                        </Field>
                        <Field label="Instance ID" description="Letters, digits, '-', or '_'.">
                            <Input
                                mono
                                value={id}
                                onChange={(e) => {
                                    setId(e.target.value);
                                    setIdTouched(true);
                                }}
                            />
                        </Field>
                        {idProblem && id !== '' && <p className="text-xs text-destructive-foreground">{idProblem}</p>}
                    </div>
                )}
                {step === 2 && (
                    <div className="grid gap-4">
                        {kind === 'openai-compatible' && (
                            <Field
                                label="Base URL"
                                description="The endpoint that serves /chat/completions and /models."
                            >
                                <Input
                                    mono
                                    placeholder="https://…/v1"
                                    value={base}
                                    onChange={(e) => setBase(e.target.value)}
                                />
                            </Field>
                        )}
                        {kind === 'zai' && (
                            <Field label="Endpoint">
                                <div className="inline-flex w-fit rounded-[var(--control-radius)] border border-input p-0.5">
                                    {(['general', 'coding'] as const).map((k) => (
                                        <button
                                            key={k}
                                            type="button"
                                            onClick={() => setBase(ZAI[k])}
                                            className={cn(
                                                'h-6 rounded-md px-2.5 text-xs',
                                                (base || ZAI.general) === ZAI[k]
                                                    ? 'bg-accent font-medium'
                                                    : 'text-muted-foreground'
                                            )}
                                        >
                                            {k === 'general' ? 'General API' : 'Coding Plan'}
                                        </button>
                                    ))}
                                </div>
                            </Field>
                        )}
                        {needsKey && (
                            <Field
                                label="API key"
                                description="Kept encrypted in rpf's credential store; never shown again."
                            >
                                <Input
                                    type="password"
                                    autoComplete="off"
                                    autoFocus
                                    value={key}
                                    onChange={(e) => setKey(e.target.value)}
                                />
                            </Field>
                        )}
                        {kind === 'claude-subscription' && (
                            <p className="text-sm text-muted-foreground">
                                Forge runs turns through Claude Code with your Claude plan. Claude Code keeps its own
                                sign-in: if it isn't signed in yet, run{' '}
                                <code className="rounded bg-muted px-1">claude auth login</code> in a terminal, then use
                                Refresh on the provider. Usage counts against your plan's limits.
                            </p>
                        )}
                        {kind === 'mock' && (
                            <p className="text-sm text-muted-foreground">
                                The replay model plays scripted turns (development only).
                            </p>
                        )}
                    </div>
                )}
            </DialogContent>
        </DialogRoot>
    );
}
