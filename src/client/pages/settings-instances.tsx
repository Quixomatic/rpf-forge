import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
    CircleAlertIcon,
    CopyIcon,
    EllipsisIcon,
    ExternalLinkIcon,
    PlusIcon,
    ShieldAlertIcon,
    StarIcon,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { cn, relTime } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Checkbox, Field, Input } from '@/components/ui/form';
import { Badge, MenuContent, MenuItem, MenuRoot, MenuTrigger } from '@/components/ui/primitives';
import { Spinner } from '@/components/ui/activity';
import { SettingsSection } from './settings-providers';
import { LoadError, SkeletonSettings } from '@/components/ui/loading';

/**
 * Settings › Instances (design §3.3): rpf's profiles, the same `~/.rpforge` store the CLI uses. One card per profile
 * (instance, sign-in, token state, last verification, the projects using it) with Verify / Sign in / Sign out / Make
 * default / Edit / Remove; an add-or-edit form for every sign-in kind (secrets write-only: "set · Replace"); the
 * browser sign-in (PKCE on a loopback port) with "Copy sign-in link", "Open browser again" and the paste-back field
 * for a redirect page that didn't load; and banners for a missing keyring or a store that doesn't decrypt.
 */

/**
 * The form's first sign-in choice: browser OAuth (oauth-code) through the client React Portal installs, so only the
 * instance is asked for. Saved as oauth-code with no client id of its own (rpf-core's default client).
 */
const REACT_PORTAL = 'react-portal';
/** The built-in client's fixed facts, shown so nobody has to look them up (rpf-core FORGE_OAUTH_*). */
const RP_CLIENT_ID = 'react-portal-forge-mcp';
const RP_REDIRECT = 'http://localhost:8765/callback';

/** Sign-in kinds as the form offers them (the CLI's kinds; `session` stays CLI-only). */
const KIND_LABEL: Record<string, string> = {
    [REACT_PORTAL]: 'React Portal sign-in',
    'oauth-code': 'Browser OAuth (your client)',
    basic: 'Password',
    apikey: 'API key',
    mtls: 'Certificate',
    'oauth-client': 'Client credentials',
    'oauth-password': 'OAuth with password',
    bearer: 'Bearer token',
};
const KIND_ORDER = [REACT_PORTAL, 'oauth-code', 'basic', 'apikey', 'mtls', 'oauth-client', 'oauth-password', 'bearer'];

/**
 * The form's choice for a profile: React Portal sign-in is oauth-code with no client of its own.
 * @param p the profile being edited, if any
 * @returns the choice to start on
 */
function choiceOf(p?: { kind: string; clientId?: string }): string {
    if (!p) return REACT_PORTAL;
    return p.kind === 'oauth-code' && !p.clientId ? REACT_PORTAL : p.kind;
}

/**
 * A profile name from what was typed as the instance (acme-dev.service-now.com → acme-dev), the way
 * `rpf auth add <url>` names one.
 * @param instance the instance field
 * @returns a valid profile name, or ''
 */
export function nameFromInstance(instance: string): string {
    const host = instance
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/[/:].*$/, '');
    const label = /^[\d.]+$/.test(host) || host === 'localhost' ? host : host.split('.')[0] || '';
    const name = label
        .replace(/[^A-Za-z0-9._-]/g, '-')
        .replace(/^[^A-Za-z0-9]+/, '')
        .slice(0, 64);
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) ? name : '';
}

const SECRET_LABEL: Record<string, string> = {
    password: 'Password',
    clientSecret: 'OAuth client secret',
    token: 'Access token',
    apiKey: 'API key',
    keyPassphrase: 'Client key passphrase',
};

type Profile = {
    name: string;
    default: boolean;
    instance: string;
    kind: string;
    user?: string;
    clientId?: string;
    scope?: string;
    redirectUri?: string;
    apiKeyHeader?: string;
    cert?: string;
    key?: string;
    ca?: string;
    secrets: string[] | null;
    token: string;
    signIn: string;
    verifiedAt?: string;
    verifiedAs?: string;
    projects: string[];
};

/** A running browser sign-in, as the card shows it. */
type Login = { id: string; profile: string; url: string };

export function InstancesSettings() {
    const trpc = useTRPC();
    const list = useQuery({ ...trpc.profiles.list.queryOptions(), retry: false });
    const [editing, setEditing] = React.useState<Profile | 'new' | null>(null);
    if (list.isLoading) return <SkeletonSettings rows={2} label="Loading instances…" />;
    if (list.error)
        return (
            <SettingsSection title="Instances">
                <LoadError
                    title="Couldn't read the instance profiles"
                    error={list.error}
                    onRetry={() => void list.refetch()}
                />
            </SettingsSection>
        );
    const d = list.data;
    const store = d?.store;
    return (
        <>
            <SettingsSection
                title="Instances"
                plain
                action={
                    <>
                        <span className="text-xs text-muted-foreground" title={store?.file}>
                            same store as the CLI (~/.rpforge)
                        </span>
                        <Button
                            size="xs"
                            variant="outline"
                            disabled={store?.state === 'unreadable'}
                            onClick={() => setEditing('new')}
                        >
                            <PlusIcon /> Add instance
                        </Button>
                    </>
                }
            >
                {store && (store.state === 'unavailable' || store.state === 'unreadable') && (
                    <div className="mx-3 mb-3 flex gap-2 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2.5 text-xs sm:mx-4 dark:bg-warning/16">
                        <ShieldAlertIcon className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
                        <div>
                            <div className="font-medium text-warning-foreground">
                                {store.state === 'unavailable'
                                    ? 'The OS keyring is not available'
                                    : "The credential store can't be read"}
                            </div>
                            <div className="mt-0.5 text-muted-foreground">
                                {store.message}{' '}
                                {store.state === 'unavailable'
                                    ? 'Profiles without secrets (browser sign-in, certificates) still work. To store secrets, set RPFORGE_KEY_SOURCE=env and RPFORGE_ENCRYPTION_KEY, then restart Forge.'
                                    : 'Forge never resets it. Run rpf doctor in a terminal to see why; profiles are read-only until it decrypts.'}
                            </div>
                        </div>
                    </div>
                )}
                {editing === 'new' && (
                    <ProfileForm
                        kinds={d?.kinds || KIND_ORDER}
                        kindSecrets={d?.kindSecrets || {}}
                        taken={(d?.profiles || []).map((p) => p.name)}
                        onDone={() => setEditing(null)}
                    />
                )}
                <div className="@container">
                    <div className="grid gap-3 px-3 sm:px-4 @min-[44rem]:grid-cols-2">
                        {(d?.profiles || []).map((p) =>
                            editing !== 'new' && editing?.name === p.name ? (
                                <div key={p.name} className="@min-[44rem]:col-span-2">
                                    <ProfileForm
                                        profile={p as Profile}
                                        kinds={d?.kinds || KIND_ORDER}
                                        kindSecrets={d?.kindSecrets || {}}
                                        taken={(d?.profiles || []).map((x) => x.name).filter((n) => n !== p.name)}
                                        onDone={() => setEditing(null)}
                                    />
                                </div>
                            ) : (
                                <ProfileCard
                                    key={p.name}
                                    p={p as Profile}
                                    login={(d?.logins || []).find((l) => l.profile === p.name)}
                                    readOnly={store?.state === 'unreadable'}
                                    onEdit={() => setEditing(p as Profile)}
                                />
                            )
                        )}
                    </div>
                </div>
                {d && !d.profiles.length && editing !== 'new' && (
                    <div className="px-6 py-14 text-center">
                        <p className="text-sm font-medium">No instances yet</p>
                        <p className="mt-1 text-xs text-muted-foreground">
                            Add the ServiceNow instance your portals live on. The CLI (rpf) sees it too.
                        </p>
                        <Button size="sm" className="mt-4" onClick={() => setEditing('new')}>
                            <PlusIcon /> Add instance
                        </Button>
                    </div>
                )}
            </SettingsSection>
        </>
    );
}

/** One profile card: what `rpf auth status` knows, plus the actions. */
function ProfileCard({
    p,
    login,
    readOnly,
    onEdit,
}: {
    p: Profile;
    login?: Login;
    readOnly: boolean;
    onEdit: () => void;
}) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const invalidate = () => qc.invalidateQueries({ queryKey: trpc.profiles.list.queryKey() });
    const verify = useMutation(trpc.profiles.verify.mutationOptions({ onSettled: invalidate }));
    const setDefault = useMutation(trpc.profiles.setDefault.mutationOptions({ onSuccess: invalidate }));
    const remove = useMutation(trpc.profiles.remove.mutationOptions({ onSuccess: invalidate }));
    const logout = useMutation(trpc.profiles.logout.mutationOptions({ onSuccess: invalidate }));
    const [confirm, setConfirm] = React.useState(false);
    const host = p.instance.replace(/^https?:\/\//, '').replace(/\/$/, '');
    const oauth = p.kind.startsWith('oauth-');
    const forge = verify.data as any;
    return (
        <div className="rounded-xl border border-border/60 bg-card/40 p-4 shadow-xs/5">
            <div className="flex items-center gap-2">
                <span className="truncate text-sm font-semibold">{p.name}</span>
                {p.default && (
                    <Badge variant="info">
                        <StarIcon className="size-3 fill-current" /> default
                    </Badge>
                )}
                <span className="ml-auto text-xs text-muted-foreground">
                    {KIND_LABEL[choiceOf(p)]?.split(' (')[0] || p.kind}
                </span>
            </div>
            <div className="mt-1 truncate font-mono text-xs text-muted-foreground">{host}</div>
            <dl className="mt-3 grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                <dt className="text-muted-foreground">Sign-in</dt>
                <dd className="truncate">{p.signIn}</dd>
                {oauth && (
                    <>
                        <dt className="text-muted-foreground">Token</dt>
                        <dd className={cn(/expired|none/.test(p.token) && 'text-warning-foreground')}>
                            {p.token === 'none' ? 'not signed in' : p.token}
                        </dd>
                    </>
                )}
                {p.secrets && p.secrets.length > 0 && (
                    <>
                        <dt className="text-muted-foreground">Secrets</dt>
                        <dd>{p.secrets.map((s) => SECRET_LABEL[s] || s).join(', ')} · set</dd>
                    </>
                )}
                <dt className="text-muted-foreground">Verified</dt>
                <dd>
                    {verify.isPending ? (
                        <span className="inline-flex items-center gap-1.5">
                            <Spinner size="xs" /> checking…
                        </span>
                    ) : verify.error ? (
                        <span className="text-destructive-foreground">{verify.error.message}</span>
                    ) : forge ? (
                        forge.enabled ? (
                            <>Forge runs as {forge.user} · just now</>
                        ) : (
                            <span className="text-warning-foreground">
                                Signed in; Forge is off on this instance ({forge.property})
                            </span>
                        )
                    ) : p.verifiedAt ? (
                        <>
                            as {p.verifiedAs} ·{' '}
                            {relTime(p.verifiedAt) === 'now' ? 'just now' : `${relTime(p.verifiedAt)} ago`}
                        </>
                    ) : (
                        <span className="text-muted-foreground">not yet</span>
                    )}
                </dd>
                {p.projects.length > 0 && (
                    <>
                        <dt className="text-muted-foreground">Projects</dt>
                        <dd className="truncate">{p.projects.join(', ')}</dd>
                    </>
                )}
            </dl>
            {login ? (
                <SignInWait login={login} />
            ) : confirm ? (
                // The confirm replaces the action row, so a narrow card never wraps a lone Remove onto its own line.
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                    <span className="me-auto text-xs text-muted-foreground">Remove {p.name} and its secrets?</span>
                    <Button size="xs" variant="ghost-muted" onClick={() => setConfirm(false)}>
                        Cancel
                    </Button>
                    <Button size="xs" variant="destructive" onClick={() => remove.mutate({ name: p.name })}>
                        Remove
                    </Button>
                </div>
            ) : (
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                    <Button
                        size="xs"
                        variant="outline"
                        disabled={verify.isPending}
                        onClick={() => verify.mutate({ name: p.name })}
                    >
                        Verify
                    </Button>
                    {oauth && <SignInButton name={p.name} again={p.token !== 'none'} />}
                    <Button size="xs" variant="ghost-muted" disabled={readOnly} onClick={onEdit}>
                        Edit
                    </Button>
                    {/* Less frequent actions sit in an ellipsis menu, as the reference app's row menus do (design: "⋯ Remove"). */}
                    <MenuRoot>
                        <MenuTrigger
                            render={
                                <Button
                                    size="icon-xs"
                                    variant="ghost-muted"
                                    className="ms-auto"
                                    aria-label={`More actions for ${p.name}`}
                                />
                            }
                        >
                            <EllipsisIcon />
                        </MenuTrigger>
                        <MenuContent align="end">
                            {!p.default && (
                                <MenuItem onClick={() => setDefault.mutate({ name: p.name })}>Make default</MenuItem>
                            )}
                            {oauth && p.token !== 'none' && (
                                <MenuItem onClick={() => logout.mutate({ name: p.name })}>Sign out</MenuItem>
                            )}
                            <MenuItem disabled={readOnly} onClick={() => setConfirm(true)}>
                                Remove…
                            </MenuItem>
                        </MenuContent>
                    </MenuRoot>
                </div>
            )}
        </div>
    );
}

/** Starts a sign-in (opens the browser for oauth-code; other OAuth kinds fetch a token directly). */
function SignInButton({ name, again, label }: { name: string; again?: boolean; label?: string }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const login = useMutation(
        trpc.profiles.login.mutationOptions({
            onSuccess: () => qc.invalidateQueries({ queryKey: trpc.profiles.list.queryKey() }),
        })
    );
    return (
        <>
            <Button
                size="xs"
                variant={again ? 'ghost-muted' : 'default'}
                disabled={login.isPending}
                onClick={() => login.mutate({ name, openBrowser: true })}
            >
                {label || (again ? 'Sign in again' : 'Sign in with browser')}
            </Button>
            {login.error && <span className="text-xs text-destructive-foreground">{login.error.message}</span>}
        </>
    );
}

/** A sign-in waiting for the browser: copy link, open again, paste back the redirect address, cancel. */
function SignInWait({ login }: { login: Login }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const paste = useMutation(trpc.profiles.loginPaste.mutationOptions());
    const cancel = useMutation(
        trpc.profiles.loginCancel.mutationOptions({
            onSuccess: () => qc.invalidateQueries({ queryKey: trpc.profiles.list.queryKey() }),
        })
    );
    const [value, setValue] = React.useState('');
    const [copied, setCopied] = React.useState(false);
    const [outcome, setOutcome] = React.useState<{ ok: boolean; user?: string; error?: string } | null>(null);
    React.useEffect(() => {
        const on = (e: Event) => {
            const d = (e as CustomEvent).detail;
            if (d?.id === login.id) setOutcome(d);
        };
        window.addEventListener('forge:login', on);
        return () => window.removeEventListener('forge:login', on);
    }, [login.id]);
    if (outcome)
        return (
            <p className={cn('mt-3 text-xs', outcome.ok ? 'text-success-foreground' : 'text-destructive-foreground')}>
                {outcome.ok ? `Signed in${outcome.user ? `; Forge runs as ${outcome.user}` : ''}.` : outcome.error}
            </p>
        );
    if (!login.url)
        return (
            <p className="mt-3 inline-flex items-center gap-2 text-xs text-muted-foreground">
                <Spinner size="xs" /> Signing in…
            </p>
        );
    return (
        <div className="mt-3 space-y-2 rounded-lg border border-border/60 bg-muted/30 p-3">
            <div className="flex items-center gap-2 text-xs">
                <Spinner size="xs" />
                <span>Waiting for the sign-in in your browser…</span>
                <Button
                    size="xs"
                    variant="ghost-muted"
                    className="ml-auto"
                    onClick={() => cancel.mutate({ id: login.id })}
                >
                    Cancel
                </Button>
            </div>
            <div className="flex flex-wrap gap-1.5">
                <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                        void navigator.clipboard.writeText(login.url);
                        setCopied(true);
                    }}
                >
                    <CopyIcon /> {copied ? 'Copied' : 'Copy sign-in link'}
                </Button>
                <Button size="xs" variant="outline" onClick={() => window.open(login.url, '_blank', 'noopener')}>
                    <ExternalLinkIcon /> Open browser again
                </Button>
            </div>
            <div className="flex gap-1.5">
                <Input
                    size="compact"
                    className="flex-1"
                    placeholder="Page didn't load? Paste the address it ended on"
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                />
                <Button
                    size="xs"
                    disabled={!value.trim() || paste.isPending}
                    onClick={() => paste.mutate({ id: login.id, value: value.trim() })}
                >
                    Continue
                </Button>
            </div>
            {paste.error && <p className="text-xs text-destructive-foreground">{paste.error.message}</p>}
        </div>
    );
}

/** Add or edit a profile: every CLI sign-in kind, secrets write-only. */
export function ProfileForm({
    profile,
    kinds,
    kindSecrets,
    taken,
    onDone,
}: {
    profile?: Profile;
    kinds: string[];
    kindSecrets: Record<string, { required: string[]; optional: string[] }>;
    taken: string[];
    onDone: () => void;
}) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const save = useMutation(trpc.profiles.save.mutationOptions());
    const login = useMutation(trpc.profiles.login.mutationOptions());
    const check = useMutation(trpc.profiles.checkOAuthClient.mutationOptions());
    const [f, setF] = React.useState({
        name: profile?.name || '',
        instance: profile?.instance.replace(/^https?:\/\//, '').replace(/\.service-now\.com\/?$/, '') || '',
        kind: choiceOf(profile),
        user: profile?.user || '',
        clientId: profile?.clientId || '',
        scope: profile?.scope || '',
        redirectUri: profile?.redirectUri || '',
        apiKeyHeader: profile?.apiKeyHeader || '',
        cert: profile?.cert || '',
        key: profile?.key || '',
        ca: profile?.ca || '',
    });
    const [secrets, setSecrets] = React.useState<Record<string, string>>({});
    const [replace, setReplace] = React.useState<Record<string, boolean>>({});
    const [makeDefault, setMakeDefault] = React.useState(false);
    const [verifyAfter, setVerifyAfter] = React.useState(true);
    const [advanced, setAdvanced] = React.useState(!!(profile?.scope || profile?.redirectUri || profile?.cert));
    // A new profile is named after its instance until the name is typed in.
    const [nameTouched, setNameTouched] = React.useState(!!profile);
    // Set when the instance refused React Portal sign-in: the form moved to the custom client and says why.
    const [refused, setRefused] = React.useState('');
    const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => {
        if (k === 'name') setNameTouched(true);
        const next = { ...f, [k]: e.target.value };
        if (k === 'instance' && !nameTouched) next.name = nameFromInstance(e.target.value);
        setF(next);
    };
    const rp = f.kind === REACT_PORTAL;
    // What the profile is saved as: React Portal sign-in is oauth-code.
    const kind = rp ? 'oauth-code' : f.kind;
    const ks = kindSecrets[kind] || { required: [], optional: [] };
    // React Portal's client is public (PKCE, no secret), so its choice never asks for one.
    const secretFields = [...ks.required, ...ks.optional, ...(f.key ? ['keyPassphrase'] : [])].filter(
        (x, i, a) => a.indexOf(x) === i && !(rp && x === 'clientSecret')
    );
    const stored = new Set(profile?.kind === kind ? profile?.secrets || [] : []);
    const nameProblem = !f.name
        ? ''
        : !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(f.name)
          ? 'Letters, digits, . _ - (up to 64)'
          : taken.includes(f.name)
            ? `A profile named ${f.name} exists`
            : '';
    const missing = ks.required.filter((k) => !secrets[k] && !stored.has(k));
    const needsUser = f.kind === 'basic' || f.kind === 'oauth-password';
    // Every OAuth kind but React Portal sign-in names its Application Registry client.
    const needsClient = f.kind === 'oauth-password' || f.kind === 'oauth-client' || f.kind === 'oauth-code';
    const can =
        f.name &&
        f.instance &&
        !nameProblem &&
        !missing.length &&
        (!needsUser || f.user) &&
        (!needsClient || f.clientId) &&
        (f.kind !== 'mtls' || (f.cert && f.key));
    const submit = async () => {
        if (rp) {
            // Ask the instance first: without React Portal's client the browser would open on an error page.
            const c = await check.mutateAsync({ instance: f.instance }).catch(() => null);
            if (c && (c.state === 'missing_client' || c.state === 'bad_redirect')) {
                setRefused(c.message);
                setF({ ...f, kind: 'oauth-code' });
                return;
            }
        }
        const body: any = { ...f, kind, makeDefault, verify: verifyAfter, secrets: {} };
        // The built-in client's settings come from rpf-core, never from leftovers of another choice.
        if (rp) Object.assign(body, { clientId: '', scope: '', redirectUri: '' });
        for (const k of secretFields)
            if (secrets[k] !== undefined && (!stored.has(k) || replace[k])) body.secrets[k] = secrets[k];
        // A secret kept from a custom client is dropped ('' removes it): the public client never sends one.
        if (rp && profile?.secrets?.includes('clientSecret')) body.secrets.clientSecret = '';
        if (profile && profile.name !== f.name) body.replaces = profile.name;
        try {
            const r = await save.mutateAsync(body);
            await qc.invalidateQueries({ queryKey: trpc.profiles.list.queryKey() });
            // A new browser profile signs in right away, as `rpf auth add` suggests next.
            if (kind === 'oauth-code' && (!profile || profile.kind !== 'oauth-code'))
                await login.mutateAsync({ name: r.profile, openBrowser: true }).catch(() => null);
            await qc.invalidateQueries({ queryKey: trpc.profiles.list.queryKey() });
            onDone();
        } catch {
            // The error shows under the form.
        }
    };
    return (
        <div className="mx-3 mb-3 rounded-xl border border-border/60 bg-card/40 p-4 shadow-xs/5 sm:mx-4">
            <div className="mb-3 text-sm font-semibold">{profile ? `Edit ${profile.name}` : 'Add instance'}</div>
            <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Instance" description="Its name or URL.">
                    <span className="flex items-center gap-1.5">
                        <Input
                            mono
                            autoFocus={!profile}
                            className="flex-1"
                            placeholder="acme-dev"
                            value={f.instance}
                            onChange={set('instance')}
                        />
                        {!/[./:]/.test(f.instance) && (
                            <span className="text-xs text-muted-foreground">.service-now.com</span>
                        )}
                    </span>
                </Field>
                <Field
                    label="Name"
                    description={nameProblem || 'How the CLI and Forge refer to it; taken from the instance.'}
                >
                    <Input placeholder="dev" value={f.name} onChange={set('name')} />
                </Field>
            </div>
            <fieldset className="mt-4">
                <legend className="mb-1.5 text-xs font-medium">Sign in</legend>
                <div className="flex flex-wrap gap-1.5" role="radiogroup">
                    {KIND_ORDER.filter((k) => kinds.includes(k === REACT_PORTAL ? 'oauth-code' : k)).map((k) => (
                        <button
                            key={k}
                            type="button"
                            role="radio"
                            aria-checked={f.kind === k}
                            onClick={() => {
                                setF({ ...f, kind: k });
                                if (k === REACT_PORTAL) setRefused('');
                            }}
                            className={cn(
                                'h-7 rounded-md border px-2.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring',
                                f.kind === k
                                    ? 'border-primary/50 bg-primary/8 font-medium text-foreground'
                                    : 'border-input text-muted-foreground hover:text-foreground'
                            )}
                        >
                            {KIND_LABEL[k]}
                            {k === REACT_PORTAL && !refused && (
                                <Badge variant="success" className="ml-1.5 h-4 px-1 text-[10px]">
                                    Recommended
                                </Badge>
                            )}
                        </button>
                    ))}
                </div>
            </fieldset>
            {refused && (
                <div
                    role="alert"
                    className="mt-3 flex gap-2 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2.5 text-xs dark:bg-warning/16"
                >
                    <CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
                    <div>
                        <div className="font-medium text-warning-foreground">React Portal sign-in isn't available</div>
                        <div className="mt-0.5 text-muted-foreground">
                            {refused} Enter your own client below, or choose Password.
                        </div>
                    </div>
                </div>
            )}
            {rp && (
                <div className="mt-3 rounded-lg border border-border/60 bg-muted/30 px-3 py-2.5 text-xs">
                    <div className="font-medium">Installed with React Portal: nothing to look up</div>
                    <p className="mt-0.5 text-muted-foreground">
                        Signs in through the OAuth client React Portal adds to the instance, in your browser (SSO and
                        MFA work). The client ID, PKCE and the redirect are filled in for you.
                    </p>
                    <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-muted-foreground">
                        <dt>Client ID</dt>
                        <dd className="font-mono text-foreground">{RP_CLIENT_ID}</dd>
                        <dt>Client secret</dt>
                        <dd className="text-foreground">none (public client, PKCE S256)</dd>
                        <dt>Redirect</dt>
                        <dd className="font-mono text-foreground">{RP_REDIRECT}</dd>
                    </dl>
                </div>
            )}
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
                {needsUser && (
                    <Field label="User name">
                        <Input value={f.user} onChange={set('user')} autoComplete="off" />
                    </Field>
                )}
                {needsClient && (
                    <Field
                        label="OAuth client ID"
                        description={
                            f.kind === 'oauth-code'
                                ? 'From the Application Registry (a client that allows PKCE).'
                                : 'From the Application Registry.'
                        }
                    >
                        <Input mono value={f.clientId} onChange={set('clientId')} />
                    </Field>
                )}
                {f.kind === 'apikey' && (
                    <Field label="API key header" description="Default x-sn-apikey.">
                        <Input mono placeholder="x-sn-apikey" value={f.apiKeyHeader} onChange={set('apiKeyHeader')} />
                    </Field>
                )}
                {secretFields.map((k) => (
                    <Field key={k} label={`${SECRET_LABEL[k] || k}${ks.required.includes(k) ? '' : ' (optional)'}`}>
                        {stored.has(k) && !replace[k] ? (
                            <span className="flex h-7.5 items-center gap-2 text-xs text-muted-foreground">
                                set ·
                                <Button
                                    size="xs"
                                    variant="outline"
                                    onClick={() => setReplace({ ...replace, [k]: true })}
                                >
                                    Replace
                                </Button>
                            </span>
                        ) : (
                            <Input
                                type="password"
                                autoComplete="new-password"
                                value={secrets[k] || ''}
                                onChange={(e) => setSecrets({ ...secrets, [k]: e.target.value })}
                            />
                        )}
                    </Field>
                ))}
                {(f.kind === 'mtls' || advanced) && (
                    <>
                        <Field
                            label={`Client certificate${f.kind === 'mtls' ? '' : ' (optional)'}`}
                            description="Path to the PEM file."
                        >
                            <Input mono placeholder="C:\certs\client.pem" value={f.cert} onChange={set('cert')} />
                        </Field>
                        <Field
                            label={`Client key${f.kind === 'mtls' ? '' : ' (optional)'}`}
                            description="Path to the PEM file."
                        >
                            <Input mono placeholder="C:\certs\client.key" value={f.key} onChange={set('key')} />
                        </Field>
                        <Field label="Private CA (optional)" description="Path to the PEM file of a private server CA.">
                            <Input mono value={f.ca} onChange={set('ca')} />
                        </Field>
                    </>
                )}
                {advanced && f.kind === 'oauth-code' && (
                    <>
                        <Field label="Scope (optional)">
                            <Input mono value={f.scope} onChange={set('scope')} />
                        </Field>
                        <Field
                            label="Redirect URI"
                            description="The client's Redirect URL; default http://localhost:8765/callback."
                        >
                            <Input
                                mono
                                placeholder="http://localhost:8765/callback"
                                value={f.redirectUri}
                                onChange={set('redirectUri')}
                            />
                        </Field>
                    </>
                )}
            </div>
            {f.kind !== 'mtls' && (
                <button
                    type="button"
                    onClick={() => setAdvanced(!advanced)}
                    className="mt-3 text-xs text-muted-foreground underline-offset-4 hover:underline"
                >
                    {advanced
                        ? 'Fewer options'
                        : rp
                          ? 'More options (certificate)'
                          : 'More options (certificate, scope, redirect)'}
                </button>
            )}
            <div className="mt-4 flex flex-wrap items-center gap-4 border-t border-border/50 pt-3">
                <label className="flex items-center gap-2 text-xs">
                    <Checkbox checked={makeDefault} onCheckedChange={(v) => setMakeDefault(!!v)} /> Make it the default
                </label>
                {kind !== 'oauth-code' && (
                    <label className="flex items-center gap-2 text-xs">
                        <Checkbox checked={verifyAfter} onCheckedChange={(v) => setVerifyAfter(!!v)} /> Check the
                        instance after saving
                    </label>
                )}
                <div className="ml-auto flex gap-2">
                    <Button size="sm" variant="outline" onClick={onDone}>
                        Cancel
                    </Button>
                    <Button size="sm" disabled={!can || save.isPending || check.isPending} onClick={submit}>
                        {check.isPending
                            ? 'Checking…'
                            : save.isPending
                              ? 'Saving…'
                              : kind === 'oauth-code' && !profile
                                ? 'Save and sign in'
                                : 'Save'}
                    </Button>
                </div>
            </div>
            {save.error && <p className="mt-2 text-xs text-destructive-foreground">{save.error.message}</p>}
        </div>
    );
}
