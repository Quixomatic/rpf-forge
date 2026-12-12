import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import {
    CheckIcon,
    CircleAlertIcon,
    CopyIcon,
    XIcon,
    DownloadIcon,
    InfoIcon,
    PuzzleIcon,
    SearchIcon,
    SparklesIcon,
    TriangleAlertIcon,
    type LucideIcon,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { setUi, useUi } from '@/lib/ui-state';
import { cn } from '@/lib/utils';
import { useOpenSettings } from '@/lib/settings-nav';
import { countLabel, lastApp, offeredSets, pickApp, pickSet, rememberApp, templateOptions } from '@/lib/wizard-picks';
import { kindBadge, namespaceProblemFor, suggestNamespace, type AppKind } from '@quixomatic/rpf-core/apps.ts';
import { Button } from './ui/button';
import { Checkbox, Field, Input, RADIO, Select, Textarea } from './ui/form';
import { Badge, DialogRoot } from './ui/primitives';
import { Spinner } from './ui/activity';
import { LoadError, SkeletonRows } from './ui/loading';
import { Dialog as D } from '@base-ui/react/dialog';

/**
 * The new-project wizard (design §3.2): one dialog, steps on the left, the same questions as `rpf init` answered
 * with the same functions (forge-core create/init.ts, workspace/pull.ts, through the server's `create.*` API).
 *
 * Steps adapt to the start: **New** asks everything (template or empty, look and navigation); **Copy** asks which
 * portal and whether to copy its pages; **Pull** skips the portal details and the look (pick a portal and an update
 * set; read-only on the instance until the first push). **Review** always shows the instance's dry-run plan and its
 * hash, and "Create and open" runs exactly that plan. A progress log then replaces the step body; a failed pull after
 * a good create keeps the dialog open with "Retry pull" (the draft exists).
 *
 * **Component** makes a component-only workspace: the application and update set
 * (or a new one), then components of that app to pull and / or a new one to scaffold. No portal and no plan: the only
 * instance write is a new update set; the project's preview is the component stage.
 */

/**
 * A portal row as the wizard's server hands it over (server/create-shapes.ts normalizePortal). The Forge API sends
 * `app` as `{ id, scope, name }` and no `reactPortal`; the server flattens both, so these fields are safe to render.
 */
interface WizardPortal {
    id: string;
    slug: string;
    name: string;
    /** The owning application's scope ('' when unknown). */
    app: string;
    appName: string;
    /** Its display label (never a bare `global`). */
    appLabel?: string;
    active: boolean;
    isTemplate: boolean;
    isDefaultTemplate: boolean;
    pageCount: number;
    /** React Portal itself owns the portal (scope x_312987_portal). */
    reactPortal: boolean;
}

/**
 * An authoring application (server/create-shapes.ts normalizeApps). The wizard picks by `id`: every global application
 * has the scope name `global`.
 */
interface WizardApp {
    id: string;
    scope: string;
    name: string;
    /** scoped, global-app, global (plain Global) or react-portal. */
    kind: string;
    /** The display label ("HR Portal · Global app", "Global (no application)"). */
    label: string;
    /** 'Global app', 'Global', 'React Portal' or '' (scoped). */
    badge: string;
    reactPortal: boolean;
    current: boolean;
}

/** An in-progress update set (server/create-shapes.ts normalizeUpdateSets). */
interface WizardSet {
    id: string;
    name: string;
    isDefault: boolean;
    writable?: boolean;
    remembered: boolean;
}

type Start = 'new' | 'pull' | 'copy' | 'component';
type StepId = 'start' | 'instance' | 'app' | 'portal' | 'components' | 'look' | 'folder' | 'review';

/** Component kinds, as `rpf new component --kind` takes them. */
const KINDS = ['widget', 'primitive', 'block', 'layout', 'utility'] as const;
/** A component id (`<namespace>/<key>`), the shared id rules. */
const COMPONENT_ID = /^[a-z][a-z0-9_-]{0,39}\/[a-z][a-z0-9-]{0,79}$/;

/** The default folder of a component workspace: the app scope without its vendor prefix, plus -components. */
function componentFolder(scope: string): string {
    const base =
        scope
            .replace(/^x_[a-z0-9]+_/, '')
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'app';
    return `${base}-components`;
}

/**
 * An application's option in the picker: its label, the kind badge for the Global kinds and React Portal, the scope
 * name for scoped apps, and "current".
 * @param a the application row
 * @returns the option text
 */
function appOptionLabel(a: WizardApp): string {
    const badge = a.badge || kindBadge((a.kind || 'scoped') as AppKind);
    const hint = a.kind === 'scoped' || !a.kind ? a.scope : a.reactPortal ? 'React Portal itself' : badge;
    const label = a.kind === 'global-app' ? a.name || a.label : a.label || a.name;
    return `${label}${hint ? ` · ${hint}` : ''}${a.current ? ' · current' : ''}`;
}

interface Draft {
    start: Start;
    profile: string;
    /** The owning application's sys_id (`global` for plain Global). */
    app: string;
    /** The application's display label, for the steps that only show it (filled when the app is picked). */
    appText: string;
    /** The workspace's component namespace (required for global applications and plain Global). */
    namespace: string;
    namespaceTouched: boolean;
    setMode: 'existing' | 'new';
    setId: string;
    setName: string;
    name: string;
    slug: string;
    slugTouched: boolean;
    description: string;
    /** New: template or empty. Copy: the portal copied. Pull: the portal pulled. */
    sourceKind: 'template' | 'empty';
    template: string;
    portal: string;
    copyPages: boolean;
    layout: string;
    themeMode: 'keep' | 'pick' | 'color';
    themeKey: string;
    themeCopy: boolean;
    color: string;
    tint: 'neutral' | 'tinted';
    contrast: 'AA' | 'AAA';
    icon: string;
    folder: string;
    folderTouched: boolean;
    extras: { prettierrc: boolean; gitignore: boolean; readme: boolean; skills: boolean; git: boolean };
    /** Component start: existing components of the app to pull. */
    components: string[];
    /** Component start: a new component to scaffold ('' = none) and its kind. */
    newId: string;
    newKind: (typeof KINDS)[number];
}

const EMPTY: Draft = {
    start: 'new',
    profile: '',
    app: '',
    appText: '',
    namespace: '',
    namespaceTouched: false,
    setMode: 'existing',
    setId: '',
    setName: '',
    name: '',
    slug: '',
    slugTouched: false,
    description: '',
    sourceKind: 'template',
    template: '',
    portal: '',
    copyPages: false,
    layout: '',
    themeMode: 'keep',
    themeKey: '',
    themeCopy: false,
    color: '#2563eb',
    tint: 'neutral',
    contrast: 'AA',
    icon: '',
    folder: '',
    folderTouched: false,
    extras: { prettierrc: true, gitignore: true, readme: true, skills: true, git: true },
    components: [],
    newId: '',
    newKind: 'widget',
};

const STEP_LABEL: Record<StepId, string> = {
    start: 'Start from',
    components: 'Components',
    instance: 'Instance',
    app: 'App and update set',
    portal: 'Portal',
    look: 'Look and navigation',
    folder: 'Folder and extras',
    review: 'Review plan',
};

/** The steps a start goes through (Pull and Copy skip the look; the portal step means different things). */
function stepsFor(start: Start): StepId[] {
    if (start === 'component') return ['start', 'instance', 'app', 'components', 'folder', 'review'];
    return start === 'new'
        ? ['start', 'instance', 'app', 'portal', 'look', 'folder', 'review']
        : ['start', 'instance', 'app', 'portal', 'folder', 'review'];
}

/** A slug from a name, the CLI's rule (forge-core slugFromName): lowercase, dashes, 2-40 characters. */
function slugFromName(name: string): string {
    let s = name
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .substring(0, 40)
        .replace(/-+$/, '');
    if (s.length === 1) s += '-portal';
    return s;
}

/** The default name of a new update set: "<Portal name> (React Portal)" (forge-core defaultUpdateSetName). */
function newSetName(portalName: string): string {
    return `${portalName.trim() || 'Portal'} (React Portal)`.substring(0, 80);
}

/** "<code>: message" from the server → [code, message]. */
function splitCode(msg: string | undefined): [string, string] {
    const m = /^([a-z_]+): ([\s\S]*)$/.exec(msg || '');
    return m ? [m[1]!, m[2]!] : ['', msg || ''];
}

/** The fix for a refusal code at the Instance step (rpf init's refusals). */
const FIXES: Record<string, string> = {
    no_profile: 'Add or finish the instance profile in Settings › Instances.',
    forge_mcp_disabled: 'An admin turns Forge on in React Portal (x_312987_portal.forge.mcp.enabled).',
    forbidden: 'Ask for the React Portal designer or developer role.',
    incompatible: 'Upgrade React Portal on the instance.',
    helper_missing: 'Install or upgrade React Portal Global Helpers on the instance.',
    no_apps: 'You need author access to an application.',
};

/** The answers object rpf init takes (forge-core InitAnswers) for New and Copy. */
function answersOf(d: Draft): Record<string, any> {
    const a: Record<string, any> = {
        app: d.app,
        ...(d.namespace.trim() ? { namespace: d.namespace.trim() } : {}),
        // A new set left unnamed gets the house name from the portal name (rpf init's default).
        updateSet: d.setMode === 'new' ? { create: d.setName.trim() || newSetName(d.name) } : d.setId,
        name: d.name.trim(),
        slug: d.slug,
    };
    if (d.description.trim()) a.description = d.description.trim();
    if (d.start === 'copy') a.source = { kind: 'portal', portal: d.portal, pages: d.copyPages ? 'all' : 'none' };
    else
        a.source =
            d.sourceKind === 'empty'
                ? { kind: 'empty' }
                : { kind: 'template', ...(d.template ? { portal: d.template } : {}) };
    if (d.start === 'new') {
        if (d.layout) a.layout = d.layout;
        if (d.themeMode === 'pick' && d.themeKey) a.theme = { key: d.themeKey, ...(d.themeCopy ? { copy: true } : {}) };
        if (d.themeMode === 'keep' && d.themeCopy) a.theme = { copy: true };
        if (d.themeMode === 'color') a.theme = { color: d.color, tint: d.tint, contrast: d.contrast };
        if (d.icon.trim() && d.sourceKind !== 'empty') a.brand = { icon: d.icon.trim() };
    }
    return a;
}

/** Asked before the dialog closes: true lets it close (the wizard blurs a field or asks first otherwise). */
type CloseGuard = (reason: string) => boolean;

/** The dialog, mounted once in the shell and opened through `setUi({ newProject })`. */
export function NewProjectDialog() {
    const ui = useUi();
    const open = !!ui.newProject;
    const guard = React.useRef<CloseGuard | null>(null);
    return (
        <DialogRoot
            open={open}
            onOpenChange={(v, details) => {
                if (v) return;
                if (guard.current && !guard.current(String(details?.reason || ''))) {
                    details?.cancel();
                    return;
                }
                setUi({ newProject: '' });
            }}
        >
            {open && (
                <Wizard
                    key={ui.newProject}
                    preset={ui.newProject === 'choose' || !ui.newProject ? undefined : ui.newProject}
                    guard={guard}
                />
            )}
        </DialogRoot>
    );
}

/** The draft fields only the user fills (effects fill profile, app, set and folder): any change means answers. */
const ANSWER_KEYS: (keyof Draft)[] = [
    'name',
    'description',
    'setName',
    'namespaceTouched',
    'slugTouched',
    'folderTouched',
    'portal',
    'template',
    'layout',
    'themeMode',
    'themeKey',
    'color',
    'icon',
    'newId',
    'components',
    'sourceKind',
    'copyPages',
];

/**
 * Whether the user has entered answers worth asking about before discarding them.
 * @param d the draft
 */
function hasAnswers(d: Draft): boolean {
    return ANSWER_KEYS.some((k) => JSON.stringify(d[k]) !== JSON.stringify(EMPTY[k]));
}

/**
 * Whether an element is a field Escape should leave first: a text input, a text area, a select trigger, an editor.
 * @param el the focused element
 */
function isField(el: Element | null): boolean {
    if (!el) return false;
    if (el instanceof HTMLInputElement) return !['radio', 'checkbox', 'button', 'submit'].includes(el.type);
    return (
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement ||
        el.getAttribute('role') === 'combobox' ||
        (el as HTMLElement).isContentEditable
    );
}

/** The wizard body (remounted per open, so every open starts clean). */
function Wizard({ preset, guard }: { preset?: Start; guard: React.MutableRefObject<CloseGuard | null> }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const nav = useNavigate();
    const openSettings = useOpenSettings();
    const ctxQ = useQuery(trpc.wizard.context.queryOptions()) as unknown as {
        data?: { available: boolean; projectsHome: string };
    };
    const profilesQ = useQuery({ ...trpc.profiles.list.queryOptions(), retry: false });
    const [d, setD] = React.useState<Draft>({ ...EMPTY, start: preset || 'new' });
    const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));
    const steps = stepsFor(d.start);
    const [at, setAt] = React.useState<StepId>(preset ? 'instance' : 'start');
    const idx = steps.indexOf(at);
    const [jobId, setJobId] = React.useState('');
    const planMut = useMutation(trpc.wizard.plan.mutationOptions());
    const runMut = useMutation(trpc.wizard.run.mutationOptions());
    const pullMut = useMutation(trpc.wizard.pull.mutationOptions());
    const compMut = useMutation(trpc.wizard.startComponents.mutationOptions());
    const retryMut = useMutation(trpc.wizard.retryPull.mutationOptions());
    // One requestId per dialog: a retried "Create" after a dropped connection replays instead of creating twice.
    const requestId = React.useMemo(() => crypto.randomUUID(), []);

    // The default profile once the list arrives.
    const profiles = profilesQ.data?.profiles || [];
    React.useEffect(() => {
        if (!d.profile && profiles.length) set({ profile: profilesQ.data?.default || profiles[0]!.name });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [profiles.length]);

    const enabled = !!d.profile && ctxQ.data?.available !== false;
    const preQ = useQuery({
        ...trpc.wizard.preflight.queryOptions({ profile: d.profile }),
        enabled,
        retry: false,
        staleTime: 60_000,
    });
    // The create API returns plain records (Record<string, any>); keep them that way on the client.
    const pre = preQ as unknown as {
        data?: Record<string, any>;
        isLoading: boolean;
        error: { message: string } | null;
        refetch: () => void;
    };
    const sets = useQuery({
        ...trpc.wizard.updateSets.queryOptions({
            profile: d.profile,
            appId: d.app,
        }),
        enabled: enabled && !!d.app && !!pre.data,
    });
    const portals = useQuery({
        ...trpc.wizard.portals.queryOptions({ profile: d.profile }),
        enabled: enabled && !!pre.data,
    });

    // The open project's application, when the wizard was opened from a project: "the app I'm working in".
    const { projectId } = useParams({ strict: false }) as { projectId?: string };
    const projectInfo = useQuery({
        ...trpc.projects.info.queryOptions({ id: projectId || '' }),
        enabled: !!projectId,
    }) as unknown as { data?: { facts?: { scope?: string; appId?: string } | null }; isLoading: boolean };
    // By id: a global application's scope (`global`) is shared. Older hosts give the scope only.
    const projectScope = projectInfo.data?.facts?.appId || projectInfo.data?.facts?.scope || '';

    // Pick the app (pickApp) once the list and the open project's app are known.
    React.useEffect(() => {
        if (!pre.data || d.app || (projectId && projectInfo.isLoading)) return;
        const cur = pickApp(pre.data.apps as WizardApp[], projectScope, lastApp());
        if (cur) set({ app: cur.id || '' });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pre.data, projectScope, projectInfo.isLoading]);
    React.useEffect(() => {
        // Both Global kinds: Default sets are never offered (nor preselected).
        const kind = (pre.data?.apps || []).find((a: any) => a.id === d.app)?.kind;
        const list = offeredSets((sets.data || []) as WizardSet[], kind) as WizardSet[];
        if (!list.length) return;
        // The "new" set exists now (a create made it, then stopped): use it instead of creating it twice.
        const typed = d.setMode === 'new' ? d.setName.trim() || newSetName(d.name) : '';
        const made = typed ? list.find((s) => s.name === typed) : undefined;
        if (made) set({ setMode: 'existing', setId: made.id });
        else if (!list.some((s) => s.id === d.setId)) {
            const pick = pickSet(list, d.setName);
            if (pick) set({ setId: pick.id });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sets.data]);
    // A set made since the list was read (by this wizard's create, or elsewhere) shows up without reopening.
    React.useEffect(() => {
        if (at === 'app' && d.app && pre.data) sets.refetch();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [at, d.setMode]);

    const appRow = pre.data?.apps.find((a: any) => a.id === d.app) as WizardApp | undefined;
    const globalKind = appRow?.kind === 'global-app' || appRow?.kind === 'global';
    // A global application's namespace is suggested from its name until edited; plain Global has no suggestion.
    React.useEffect(() => {
        if (!appRow) return;
        const text = appRow.kind === 'scoped' ? `${appRow.label} (${appRow.scope})` : appRow.label;
        if (d.namespaceTouched) set({ appText: text });
        else set({ appText: text, namespace: appRow.kind === 'global-app' ? suggestNamespace(appRow) : '' });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [appRow?.id]);
    const componentsQ = useQuery({
        ...trpc.wizard.components.queryOptions({ profile: d.profile, appId: appRow?.id || '' }),
        enabled: enabled && d.start === 'component' && !!appRow && !appRow.reactPortal,
    }) as unknown as {
        data?: { uniqueId: string; name: string; kind: string }[];
        isLoading: boolean;
        error: { message: string } | null;
        refetch: () => Promise<unknown>;
    };

    // The slug follows the name until the user edits it; the folder follows the slug until edited.
    const slug =
        d.start === 'pull'
            ? d.portal
            : d.start === 'component'
              ? componentFolder(d.namespace || (globalKind ? '' : appRow?.scope || ''))
              : d.slug;
    const folderQ = useQuery({
        ...trpc.wizard.folder.queryOptions(
            d.folderTouched && d.folder ? { path: d.folder } : { slug: slug || 'portal' }
        ),
        enabled: !!ctxQ.data,
    });
    React.useEffect(() => {
        if (!d.folderTouched && folderQ.data) set({ folder: folderQ.data.folder });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [folderQ.data?.folder]);

    const job = useQuery({ ...trpc.wizard.job.queryOptions({ id: jobId }), enabled: !!jobId });
    // Progress arrives as `create` events (lib/live.ts invalidates the job query).
    // A run may have created an update set (even when the portal create then failed): read the sets again.
    React.useEffect(() => {
        if (job.data && job.data.state !== 'running') sets.refetch();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [job.data?.state]);
    React.useEffect(() => {
        if (job.data?.state === 'done' && job.data.projectId) {
            qc.invalidateQueries({ queryKey: trpc.projects.list.queryKey() });
            const id = job.data.projectId;
            const t = setTimeout(() => {
                setUi({ newProject: '' });
                nav({ to: '/p/$projectId', params: { projectId: id } });
            }, 700);
            return () => clearTimeout(t);
        }
    }, [job.data?.state, job.data?.projectId, nav, qc, trpc]);

    const [code, message] = splitCode(pre.error?.message);
    const slugRaw = useQuery({
        ...trpc.wizard.slug.queryOptions({ profile: d.profile, slug: d.slug }),
        enabled: enabled && !!pre.data && d.start !== 'pull' && /^[a-z0-9][a-z0-9-]{1,39}$/.test(d.slug),
        staleTime: 30_000,
    });
    const slugQ = slugRaw as unknown as { data?: Record<string, any>; isFetching: boolean };

    /** Why Next is disabled on the current step ('' when it can go on). */
    const blocker = (): string => {
        switch (at) {
            case 'instance':
                return !d.profile
                    ? 'Pick an instance'
                    : !pre.data
                      ? pre.isLoading
                          ? 'Checking…'
                          : 'The instance refused'
                      : '';
            case 'app':
                return !d.app
                    ? 'Pick an application'
                    : d.setMode === 'existing' && !d.setId
                      ? 'Pick an update set'
                      : globalKind && d.start !== 'pull' && !d.namespace.trim()
                        ? 'Pick a component namespace'
                        : d.namespace.trim() &&
                            appRow &&
                            namespaceProblemFor(d.namespace.trim(), appRow, pre.data?.apps || [])
                          ? 'Fix the namespace'
                          : '';
            case 'portal':
                if (d.start === 'pull') return d.portal ? '' : 'Pick a portal';
                if (d.start === 'copy' && !d.portal) return 'Pick a portal to copy';
                if (!d.name.trim()) return 'Name the portal';
                if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(d.slug))
                    return 'The slug needs 2-40 lowercase letters, digits or dashes';
                if (slugQ.data && !slugQ.data.available) return 'That slug is taken';
                return '';
            case 'components':
                if (!pre.data?.componentWorkspaces) return 'This instance has no component workspaces yet';
                if (appRow?.reactPortal) return "React Portal's own app can't hold a component workspace";
                if (d.newId && !COMPONENT_ID.test(d.newId)) return 'The new component needs <namespace>/<key>';
                if (d.newId && d.components.includes(d.newId)) return 'That component already exists';
                return d.components.length || d.newId ? '' : 'Pick a component or name a new one';
            case 'folder':
                return !d.folder
                    ? 'Pick a folder'
                    : folderQ.data && !folderQ.data.empty
                      ? 'The folder is not empty'
                      : '';
            default:
                return '';
        }
    };

    /** Moves to the next step; entering Review runs the dry run. */
    const next = () => {
        const n = steps[idx + 1];
        if (!n) return;
        if (n === 'review' && d.start !== 'pull' && d.start !== 'component')
            planMut.mutate({ profile: d.profile, answers: answersOf(d), folder: d.folder, extras: d.extras });
        setAt(n);
    };
    const back = () => idx > 0 && setAt(steps[idx - 1]!);

    /** "Create and open" (New, Copy) or "Pull and open" (Pull). */
    const go = async () => {
        if (d.start === 'component') {
            const r = await compMut.mutateAsync({
                profile: d.profile,
                app: appRow?.id || d.app,
                ...(d.namespace.trim() ? { namespace: d.namespace.trim() } : {}),
                components: d.components,
                newComponent: d.newId ? { id: d.newId, kind: d.newKind } : null,
                folder: d.folder,
                updateSet:
                    d.setMode === 'new'
                        ? { create: d.setName.trim() || `${appRow?.name || appRow?.label || d.app} components (rpf)` }
                        : d.setId,
                extras: d.extras,
            });
            setJobId(r.jobId);
            return;
        }
        if (d.start === 'pull') {
            const r = await pullMut.mutateAsync({
                profile: d.profile,
                portal: d.portal,
                folder: d.folder,
                updateSet: d.setId,
                extras: d.extras,
            });
            setJobId(r.jobId);
            return;
        }
        const hash = planMut.data?.plan?.hash;
        if (!hash) return;
        rememberApp(d.app);
        const r = await runMut.mutateAsync({
            profile: d.profile,
            answers: answersOf(d),
            folder: d.folder,
            extras: d.extras,
            planHash: hash,
            requestId,
        });
        setJobId(r.jobId);
    };

    const stop = blocker();
    const running = !!jobId;

    // Escape: the first one leaves the field (an open dropdown closes itself first); with answers entered, the next
    // asks before discarding them, and one more (or Discard) closes. A click outside asks the same way.
    const popupRef = React.useRef<HTMLDivElement>(null);
    const [confirmClose, setConfirmClose] = React.useState(false);
    guard.current = (reason) => {
        if (running) return true;
        if (reason === 'escape-key') {
            const el = document.activeElement;
            if (el && popupRef.current?.contains(el) && isField(el)) {
                (el as HTMLElement).blur();
                return false;
            }
        }
        if ((reason === 'escape-key' || reason === 'outside-press') && hasAnswers(d) && !confirmClose) {
            setConfirmClose(true);
            return false;
        }
        return true;
    };
    const reactPortalApp = appRow?.reactPortal;

    return (
        <D.Portal>
            <D.Backdrop className="fixed inset-0 z-50 bg-background/60 backdrop-blur-[4px] transition-opacity duration-200 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
            <D.Popup
                ref={popupRef}
                className="glass fixed top-1/2 left-1/2 z-50 flex h-[min(44rem,calc(100vh-2rem))] w-[calc(100vw-2rem)] max-w-5xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl shadow-[0_24px_64px_-24px_rgb(0_0_0/65%)] transition-[opacity,scale] duration-200 data-[ending-style]:scale-98 data-[ending-style]:opacity-0 data-[starting-style]:scale-98 data-[starting-style]:opacity-0"
            >
                <div className="flex h-12 shrink-0 items-center gap-2 border-b ps-5 pe-2">
                    <D.Title className="text-sm font-medium">New project</D.Title>
                    <D.Close
                        aria-label="Close (Esc)"
                        className="ms-auto inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                        <XIcon className="size-4" />
                    </D.Close>
                </div>
                <div className="flex min-h-0 flex-1">
                    <ol className="hidden w-56 shrink-0 flex-col gap-0.5 border-e bg-muted/20 p-3 sm:flex">
                        {steps.map((s, i) => {
                            const done = i < idx || (running && i <= idx);
                            const cur = s === at && !running;
                            return (
                                <li key={s}>
                                    <button
                                        type="button"
                                        disabled={running || i > idx}
                                        onClick={() => setAt(s)}
                                        className={cn(
                                            'flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-left text-sm',
                                            cur ? 'bg-accent font-medium' : 'text-muted-foreground',
                                            i <= idx && !running && 'hover:bg-accent/60'
                                        )}
                                    >
                                        <span
                                            className={cn(
                                                'flex size-5 shrink-0 items-center justify-center rounded-full border text-2xs tabular-nums',
                                                done && 'border-transparent bg-success/16 text-success-foreground',
                                                cur && 'border-primary bg-primary text-primary-foreground'
                                            )}
                                        >
                                            {done ? <CheckIcon className="size-3" /> : i + 1}
                                        </span>
                                        {STEP_LABEL[s]}
                                    </button>
                                </li>
                            );
                        })}
                    </ol>
                    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
                        {running ? (
                            <Progress
                                job={job.data}
                                onRetry={() => retryMut.mutate({ jobId })}
                                retrying={retryMut.isPending}
                                onBack={() => {
                                    setJobId('');
                                    setAt('review');
                                }}
                            />
                        ) : ctxQ.data?.available === false ? (
                            <Notice icon={InfoIcon} title="This rpf build can't create projects">
                                Run <code className="font-mono">rpf init</code> in a terminal, then open the folder.
                            </Notice>
                        ) : at === 'start' ? (
                            <StartStep
                                value={d.start}
                                onPick={(start) => {
                                    set({ start, portal: '' });
                                    setAt('instance');
                                }}
                            />
                        ) : at === 'instance' ? (
                            <InstanceStep
                                profiles={profiles}
                                profile={d.profile}
                                onProfile={(profile) => set({ profile, app: '', setId: '' })}
                                pre={pre.data}
                                loading={pre.isLoading && !!d.profile}
                                code={code}
                                message={message}
                                onAddInstance={() => openSettings('instances')}
                                onRetry={() => pre.refetch()}
                            />
                        ) : at === 'app' ? (
                            <AppStep
                                d={d}
                                set={set}
                                apps={
                                    d.start === 'component'
                                        ? (pre.data?.apps || []).filter((a: any) => !a.reactPortal)
                                        : pre.data?.apps || []
                                }
                                sets={sets.data || []}
                                loadingSets={sets.isLoading}
                                canCreateSets={d.start !== 'pull' && !!pre.data?.canCreateSets}
                            />
                        ) : at === 'portal' ? (
                            <PortalStep
                                d={d}
                                set={set}
                                portals={(portals.data || []) as WizardPortal[]}
                                loading={portals.isLoading}
                                slugCheck={slugQ.data}
                                slugChecking={slugQ.isFetching}
                            />
                        ) : at === 'components' ? (
                            <ComponentsStep
                                d={d}
                                set={set}
                                available={!!pre.data?.componentWorkspaces}
                                rows={componentsQ.data || []}
                                loading={componentsQ.isLoading}
                                error={componentsQ.error?.message}
                                onRetry={() => void componentsQ.refetch()}
                            />
                        ) : at === 'look' ? (
                            <LookStep d={d} set={set} profile={d.profile} />
                        ) : at === 'folder' ? (
                            <FolderStep d={d} set={set} free={folderQ.data} />
                        ) : d.start === 'component' ? (
                            <ComponentReview d={d} sets={(sets.data || []) as WizardSet[]} />
                        ) : (
                            <ReviewStep
                                d={d}
                                sets={(sets.data || []) as WizardSet[]}
                                plan={planMut.data}
                                error={planMut.error?.message}
                                planning={planMut.isPending}
                                reactPortalApp={!!reactPortalApp}
                                onReplan={() =>
                                    planMut.mutate({
                                        profile: d.profile,
                                        answers: answersOf(d),
                                        folder: d.folder,
                                        extras: d.extras,
                                    })
                                }
                            />
                        )}
                    </div>
                </div>
                {!running && confirmClose && (
                    <div
                        role="alertdialog"
                        aria-label="Discard your answers?"
                        className="flex shrink-0 items-center gap-2 border-t bg-warning/8 px-6 py-2 text-sm"
                    >
                        <TriangleAlertIcon className="size-4 shrink-0 text-warning-foreground" />
                        <span>Close the wizard and discard your answers?</span>
                        <div className="ms-auto flex gap-2">
                            <Button size="xs" variant="outline" autoFocus onClick={() => setConfirmClose(false)}>
                                Keep editing
                            </Button>
                            <Button size="xs" variant="destructive" onClick={() => setUi({ newProject: '' })}>
                                Discard
                            </Button>
                        </div>
                    </div>
                )}
                {!running && (
                    <div className="flex shrink-0 items-center gap-2 border-t bg-muted/72 px-6 py-3">
                        {stop && at !== 'start' && at !== 'review' && (
                            <span className="text-xs text-muted-foreground">{stop}</span>
                        )}
                        <div className="ms-auto flex gap-2">
                            {idx > 0 && (
                                <Button variant="outline" onClick={back}>
                                    Back
                                </Button>
                            )}
                            {at === 'review' ? (
                                <Button
                                    disabled={
                                        (d.start !== 'pull' && d.start !== 'component' && !planMut.data?.plan?.hash) ||
                                        planMut.isPending ||
                                        runMut.isPending ||
                                        pullMut.isPending ||
                                        compMut.isPending
                                    }
                                    onClick={go}
                                >
                                    {d.start === 'pull' || d.start === 'component'
                                        ? 'Pull and open'
                                        : 'Create and open'}
                                </Button>
                            ) : (
                                at !== 'start' && (
                                    <Button disabled={!!stop} onClick={next}>
                                        Next
                                    </Button>
                                )
                            )}
                        </div>
                    </div>
                )}
                {(runMut.error || pullMut.error) && !running && (
                    <div className="border-t px-6 py-2 text-xs text-destructive-foreground">
                        {splitCode((runMut.error || pullMut.error)?.message)[1]}
                    </div>
                )}
            </D.Popup>
        </D.Portal>
    );
}

/** A centered notice for states without a form. */
function Notice({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children?: React.ReactNode }) {
    return (
        <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
            <Icon className="size-6 text-muted-foreground" />
            <p className="text-sm font-medium">{title}</p>
            <div className="max-w-md text-xs text-muted-foreground">{children}</div>
        </div>
    );
}

/** A step heading. */
function StepTitle({ title, children }: { title: string; children?: React.ReactNode }) {
    return (
        <div className="mb-5">
            <h2 className="text-base font-semibold">{title}</h2>
            {children && <p className="mt-1 text-sm text-muted-foreground">{children}</p>}
        </div>
    );
}

/** Step 1: the three start cards. */
function StartStep({ value, onPick }: { value: Start; onPick: (s: Start) => void }) {
    const cards: { id: Start; icon: LucideIcon; title: string; body: string }[] = [
        {
            id: 'new',
            icon: SparklesIcon,
            title: 'New portal',
            body: 'A draft on the instance from a template or empty (rpf init).',
        },
        {
            id: 'pull',
            icon: DownloadIcon,
            title: 'Pull a portal',
            body: 'Work on an existing portal as files. Any portal, React Portal ones included.',
        },
        {
            id: 'copy',
            icon: CopyIcon,
            title: 'Copy a portal',
            body: 'A new draft copied from any portal, then pulled. Pages are optional.',
        },
        {
            id: 'component',
            icon: PuzzleIcon,
            title: 'Components',
            body: "Build widgets of your app without a portal, shown on a stage with any portal's theme.",
        },
    ];
    return (
        <>
            <StepTitle title="How do you want to start?" />
            <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-4">
                {cards.map((c) => (
                    <button
                        key={c.id}
                        type="button"
                        onClick={() => onPick(c.id)}
                        className={cn(
                            'flex flex-col items-start gap-2 rounded-xl border bg-card/40 p-4 text-left shadow-xs/5 outline-none transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring',
                            value === c.id && 'border-primary/60'
                        )}
                    >
                        <c.icon className="size-5 text-icon-muted" />
                        <span className="text-sm font-medium">{c.title}</span>
                        <span className="text-xs leading-relaxed text-muted-foreground">{c.body}</span>
                    </button>
                ))}
            </div>
        </>
    );
}

/** Step 2: the profile and the instance's preflight. */
function InstanceStep({
    profiles,
    profile,
    onProfile,
    pre,
    loading,
    code,
    message,
    onAddInstance,
    onRetry,
}: {
    profiles: { name: string; instance: string; kind: string; default: boolean }[];
    profile: string;
    onProfile: (p: string) => void;
    pre?: Record<string, any>;
    loading: boolean;
    code: string;
    message: string;
    onAddInstance: () => void;
    onRetry: () => void;
}) {
    return (
        <>
            <StepTitle title="Instance">The rpf profile the portal lives on. The CLI uses the same profiles.</StepTitle>
            {profiles.length === 0 ? (
                <div className="rounded-xl border border-dashed p-6 text-center">
                    <p className="text-sm font-medium">No instances yet</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                        Add the ServiceNow instance your portals live on.
                    </p>
                    <Button size="sm" className="mt-3" onClick={onAddInstance}>
                        Add an instance
                    </Button>
                </div>
            ) : (
                <div className="overflow-hidden rounded-xl border border-border/60 bg-card/40 shadow-xs/5">
                    {profiles.map((p) => (
                        <label
                            key={p.name}
                            className="flex cursor-pointer items-center gap-3 border-border/50 px-4 py-2.5 not-first:border-t hover:bg-accent/40"
                        >
                            <input
                                type="radio"
                                name="profile"
                                checked={profile === p.name}
                                onChange={() => onProfile(p.name)}
                                className={RADIO}
                            />
                            <span className="min-w-0 flex-1">
                                <span className="text-sm font-medium">{p.name}</span>
                                {p.default && <span className="ms-2 text-xs text-muted-foreground">default</span>}
                                <span className="block truncate font-mono text-xs text-muted-foreground">
                                    {p.instance.replace(/^https?:\/\//, '')}
                                </span>
                            </span>
                        </label>
                    ))}
                </div>
            )}
            {profile && (
                <div className="mt-4 rounded-lg border border-border/60 px-4 py-3 text-sm">
                    {loading ? (
                        <span className="inline-flex items-center gap-2 text-muted-foreground">
                            <Spinner size="sm" /> Checking {profile}…
                        </span>
                    ) : pre ? (
                        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                            <span className="inline-flex items-center gap-1.5 text-success-foreground">
                                <CheckIcon className="size-4" /> Forge on
                            </span>
                            <span className="text-muted-foreground">
                                as {pre.user} ·{' '}
                                {Object.keys(pre.capabilities || {})
                                    .filter((k) => pre.capabilities[k])
                                    .join(', ')}
                                {pre.reactPortal ? ` · React Portal ${pre.reactPortal}` : ''}
                            </span>
                            {pre.warning && (
                                <span className="basis-full text-xs text-warning-foreground">{pre.warning}</span>
                            )}
                        </span>
                    ) : message ? (
                        <div className="flex gap-2">
                            <CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive-foreground" />
                            <div>
                                <p className="text-destructive-foreground">{message}</p>
                                {FIXES[code] && <p className="mt-1 text-xs text-muted-foreground">{FIXES[code]}</p>}
                                <div className="mt-2 flex gap-2">
                                    <Button size="xs" variant="outline" onClick={onRetry}>
                                        Check again
                                    </Button>
                                    {code === 'no_profile' && (
                                        <Button size="xs" variant="outline" onClick={onAddInstance}>
                                            Open Instances
                                        </Button>
                                    )}
                                </div>
                            </div>
                        </div>
                    ) : null}
                </div>
            )}
        </>
    );
}

/** Step 3: the owning application and the update set (existing, or new for New and Copy). */
function AppStep({
    d,
    set,
    apps,
    sets,
    loadingSets,
    canCreateSets,
}: {
    d: Draft;
    set: (p: Partial<Draft>) => void;
    apps: WizardApp[];
    sets: WizardSet[];
    loadingSets: boolean;
    canCreateSets: boolean;
}) {
    const app = apps.find((a) => a.id === d.app);
    const globalKind = app?.kind === 'global-app' || app?.kind === 'global';
    // Both Global kinds: no Default set is offered (a global app has none; Global Default is refused for writes).
    const offered = offeredSets(sets, app?.kind) as WizardSet[];
    const nsProblem = d.namespace.trim() && app ? namespaceProblemFor(d.namespace.trim(), app, apps) : '';
    // The instance refuses a new update set in React Portal itself (create_update_set, authoring.ts), so don't offer one.
    const newSetOk = canCreateSets && !app?.reactPortal;
    return (
        <>
            <StepTitle title="App and update set">
                {d.start === 'pull'
                    ? 'Pushes from the folder write into this update set.'
                    : 'The application that owns the portal, and the update set that captures it.'}
            </StepTitle>
            <div className="grid gap-5">
                <Field label="Application">
                    <Select
                        aria-label="Application"
                        value={d.app}
                        onChange={(v) =>
                            set({
                                app: v,
                                setId: '',
                                namespaceTouched: false,
                                ...(apps.find((a) => a.id === v)?.reactPortal ? { setMode: 'existing' } : {}),
                            })
                        }
                        options={apps.map((a) => ({
                            value: a.id,
                            label: appOptionLabel(a),
                        }))}
                    />
                </Field>
                {globalKind && d.start !== 'pull' && (
                    <Field label="Component namespace">
                        <Input
                            size="compact"
                            className="w-80"
                            aria-label="Component namespace"
                            placeholder={app?.kind === 'global' ? 'hr-portal' : suggestNamespace(app!) || 'hr-portal'}
                            value={d.namespace}
                            maxLength={40}
                            onChange={(e) => set({ namespace: e.target.value.trim(), namespaceTouched: true })}
                        />
                        <span
                            className={cn(
                                'text-xs',
                                nsProblem ? 'text-destructive-foreground' : 'text-muted-foreground'
                            )}
                        >
                            {nsProblem ||
                                `${app?.label} has no unique scope name: new components are <namespace>/<key>. Server scripts here run as ES5.`}
                        </span>
                    </Field>
                )}
                {app?.reactPortal && (
                    <p className="flex gap-2 text-xs text-warning-foreground">
                        <TriangleAlertIcon className="size-4 shrink-0" />
                        React Portal itself owns these records: a React Portal upgrade may change them.
                    </p>
                )}
                <div className="grid gap-2">
                    <span className="text-xs font-medium">Update set</span>
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                        <label className="flex items-center gap-2">
                            <input
                                type="radio"
                                className={RADIO}
                                checked={d.setMode === 'existing'}
                                onChange={() => set({ setMode: 'existing' })}
                            />
                            An in-progress set
                        </label>
                        <Select
                            aria-label="Update set"
                            className="w-auto min-w-64"
                            disabled={d.setMode !== 'existing'}
                            value={d.setId}
                            onChange={(v) => set({ setId: v })}
                            placeholder={loadingSets ? 'Loading…' : 'Choose a set'}
                            options={offered.map((s) => ({
                                value: s.id,
                                label: `${s.name}${s.isDefault ? ' (default)' : ''}${s.remembered ? ' · yours' : ''}`,
                            }))}
                        />
                    </div>
                    {newSetOk && (
                        <div className="flex flex-wrap items-center gap-2 text-sm">
                            <label className="flex items-center gap-2">
                                <input
                                    type="radio"
                                    className={RADIO}
                                    checked={d.setMode === 'new'}
                                    onChange={() => set({ setMode: 'new' })}
                                />
                                A new set
                            </label>
                            <Input
                                size="compact"
                                className="w-80"
                                disabled={d.setMode !== 'new'}
                                aria-label="New update set name"
                                placeholder={newSetName(d.name || 'Portal name')}
                                value={d.setName}
                                maxLength={80}
                                onChange={(e) => set({ setName: e.target.value })}
                            />
                        </div>
                    )}
                </div>
            </div>
        </>
    );
}

/** Step 4: the portal pulled (Pull), copied (Copy), or the new portal's name, slug and source (New). */
function PortalStep({
    d,
    set,
    portals,
    loading,
    slugCheck,
    slugChecking,
}: {
    d: Draft;
    set: (p: Partial<Draft>) => void;
    portals: WizardPortal[];
    loading: boolean;
    slugCheck?: Record<string, any>;
    slugChecking: boolean;
}) {
    const [q, setQ] = React.useState('');
    const templates = portals.filter((p) => p.isTemplate);
    const pickable = (d.start === 'pull' ? portals.filter((p) => !p.isTemplate) : portals).filter(
        (p) => !q || `${p.slug} ${p.name}`.toLowerCase().includes(q.toLowerCase())
    );
    const nameFields = d.start !== 'pull' && (
        <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Portal name">
                <Input
                    autoFocus
                    placeholder="HR Portal"
                    value={d.name}
                    maxLength={100}
                    onChange={(e) =>
                        set({ name: e.target.value, ...(d.slugTouched ? {} : { slug: slugFromName(e.target.value) }) })
                    }
                />
            </Field>
            <Field
                label="Slug"
                description={
                    slugChecking ? (
                        'Checking…'
                    ) : slugCheck && !slugCheck.available ? (
                        <span className="text-destructive-foreground">
                            Taken by {slugCheck.takenBy?.name || 'another portal'}
                            {slugCheck.suggestion && (
                                <>
                                    {' · '}
                                    <button
                                        type="button"
                                        className="underline"
                                        onClick={() => set({ slug: slugCheck.suggestion, slugTouched: true })}
                                    >
                                        use {slugCheck.suggestion}
                                    </button>
                                </>
                            )}
                        </span>
                    ) : slugCheck?.available ? (
                        <span className="text-success-foreground">Available · /x/312987/portal/site/{d.slug}</span>
                    ) : (
                        'The URL: lowercase letters, digits and dashes'
                    )
                }
            >
                <Input
                    mono
                    value={d.slug}
                    onChange={(e) => set({ slug: e.target.value.toLowerCase(), slugTouched: true })}
                    aria-invalid={(slugCheck && !slugCheck.available) || undefined}
                />
            </Field>
            <Field label="Description (optional)" className="sm:col-span-2">
                <Textarea
                    rows={2}
                    value={d.description}
                    maxLength={1000}
                    onChange={(e) => set({ description: e.target.value })}
                />
            </Field>
        </div>
    );
    const list = (
        <>
            <div className="relative mb-2">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 z-10 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                    size="compact"
                    className="[&_input]:ps-7.5"
                    placeholder="Search portals"
                    aria-label="Search portals"
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                />
            </div>
            <div className="max-h-72 overflow-y-auto rounded-xl border border-border/60 bg-card/40 shadow-xs/5">
                {loading && (
                    // The portal rows: a radio, a name and a slug.
                    <SkeletonRows count={5} detail rowClassName="h-9 px-4" label="Reading portals…" />
                )}
                {pickable.map((p) => (
                    <label
                        key={p.slug}
                        className="flex cursor-pointer items-center gap-3 border-border/50 px-4 py-2 not-first:border-t hover:bg-accent/40"
                    >
                        <input
                            type="radio"
                            className={RADIO}
                            name="portal"
                            checked={d.portal === p.slug}
                            onChange={() => set({ portal: p.slug })}
                        />
                        <span className="w-32 shrink-0 truncate font-mono text-xs">{p.slug}</span>
                        <span className="min-w-0 flex-1 truncate text-sm">{p.name}</span>
                        <span className="shrink-0 text-xs text-muted-foreground" title={p.appName || undefined}>
                            {p.appLabel || p.app || 'no application'} ·{' '}
                            {p.isTemplate ? 'template' : p.active ? 'live' : 'draft'} · {p.pageCount} pages
                        </span>
                        {p.reactPortal && <Badge variant="info">React Portal</Badge>}
                    </label>
                ))}
            </div>
            {portals.find((p) => p.slug === d.portal)?.reactPortal && (
                <p className="mt-2 flex gap-2 text-xs text-info-foreground">
                    <InfoIcon className="size-4 shrink-0" />
                    React Portal owns {d.portal}: a React Portal upgrade may change these records.
                </p>
            )}
        </>
    );
    if (d.start === 'pull')
        return (
            <>
                <StepTitle title="Portal">
                    The portal to work on as files. Nothing on the instance changes until you push.
                </StepTitle>
                {list}
            </>
        );
    if (d.start === 'copy')
        return (
            <>
                <StepTitle title="Portal">
                    A new draft copied from another portal: its layout, theme, chrome, panels and menus.
                </StepTitle>
                {list}
                <label className="mt-3 flex items-center gap-2 text-sm">
                    <Checkbox checked={d.copyPages} onCheckedChange={(v) => set({ copyPages: !!v })} /> Copy its pages
                    too
                </label>
                <div className="mt-5">{nameFields}</div>
            </>
        );
    return (
        <>
            <StepTitle title="Portal">The new draft's name, its URL slug, and what it starts from.</StepTitle>
            {nameFields}
            <div className="mt-5 grid gap-2">
                <span className="text-xs font-medium">Start from</span>
                <label className="flex items-center gap-2 text-sm">
                    <input
                        type="radio"
                        className={RADIO}
                        checked={d.sourceKind === 'template'}
                        onChange={() => set({ sourceKind: 'template' })}
                    />
                    A template
                    <Select
                        aria-label="Template"
                        className="w-auto min-w-56"
                        disabled={d.sourceKind !== 'template'}
                        value={d.template}
                        onChange={(v) => set({ template: v })}
                        options={templateOptions(templates)}
                    />
                </label>
                <label className="flex items-center gap-2 text-sm">
                    <input
                        type="radio"
                        className={RADIO}
                        checked={d.sourceKind === 'empty'}
                        onChange={() => set({ sourceKind: 'empty' })}
                    />
                    Empty: a layout, one empty Home page, empty menus
                </label>
            </div>
        </>
    );
}

/** Step 5 (New): layout, theme (keep, a theme, or generated from a brand color with its contrast report), icon. */
function LookStep({ d, set, profile }: { d: Draft; set: (p: Partial<Draft>) => void; profile: string }) {
    const trpc = useTRPC();
    const layouts = useQuery(trpc.wizard.layouts.queryOptions({ profile }));
    const themes = useQuery({ ...trpc.wizard.themes.queryOptions({ profile }), enabled: d.themeMode === 'pick' });
    const validColor = /^#[0-9a-f]{6}$/i.test(d.color);
    const brand = useQuery({
        ...trpc.wizard.brandTheme.queryOptions({ color: d.color, tint: d.tint, contrast: d.contrast }),
        enabled: d.themeMode === 'color' && validColor,
    });
    const radio = (mode: Draft['themeMode'], label: string) => (
        <label className="flex items-center gap-2 text-sm">
            <input
                type="radio"
                className={RADIO}
                checked={d.themeMode === mode}
                onChange={() => set({ themeMode: mode })}
            />
            {label}
        </label>
    );
    return (
        <>
            <StepTitle title="Look and navigation">
                Menus and panels come from the source as they are; change them in Studio later.
            </StepTitle>
            <div className="grid gap-6">
                <Field label="Layout">
                    <Select
                        aria-label="Layout"
                        className="max-w-sm"
                        value={d.layout}
                        onChange={(v) => set({ layout: v })}
                        options={[
                            { value: '', label: "The source's layout" },
                            ...(layouts.data || []).map((l: any) => ({
                                value: String(l.uniqueId),
                                label: `${l.name} (${l.uniqueId})`,
                            })),
                        ]}
                    />
                </Field>
                <div className="grid gap-2">
                    <span className="text-xs font-medium">Theme</span>
                    {radio('keep', d.sourceKind === 'empty' ? 'Starter (the default)' : "Keep the source's theme")}
                    {radio('pick', 'A theme or preset')}
                    {d.themeMode === 'pick' && (
                        <div className="ms-6 flex flex-wrap gap-2">
                            {(themes.data || []).map((t: any) => (
                                <button
                                    key={t.key}
                                    type="button"
                                    onClick={() => set({ themeKey: t.key })}
                                    className={cn(
                                        'inline-flex h-8 items-center gap-2 rounded-lg border px-2.5 text-sm',
                                        d.themeKey === t.key ? 'border-primary bg-accent' : 'hover:bg-accent/50'
                                    )}
                                >
                                    <span
                                        className="size-3 rounded-full"
                                        style={{ backgroundColor: t.tokens?.light?.primary }}
                                    />
                                    {t.name}
                                </button>
                            ))}
                        </div>
                    )}
                    {radio('color', 'From a brand color (contrast-safe light and dark tokens, made here)')}
                    {d.themeMode === 'color' && (
                        <div className="ms-6 grid gap-3">
                            <div className="flex flex-wrap items-center gap-2">
                                <input
                                    type="color"
                                    aria-label="Brand color"
                                    value={validColor ? d.color : '#2563eb'}
                                    onChange={(e) => set({ color: e.target.value })}
                                    className="size-8 cursor-pointer rounded-md border border-input bg-transparent"
                                />
                                <Input
                                    size="compact"
                                    mono
                                    className="w-28"
                                    value={d.color}
                                    onChange={(e) => set({ color: e.target.value })}
                                    aria-label="Brand color hex"
                                />
                                <Select
                                    aria-label="Neutrals"
                                    size="xs"
                                    className="w-auto"
                                    value={d.tint}
                                    onChange={(v) => set({ tint: v as Draft['tint'] })}
                                    options={[
                                        { value: 'neutral', label: 'Neutral grays' },
                                        { value: 'tinted', label: 'Tinted with the brand color' },
                                    ]}
                                />
                                <Select
                                    aria-label="Contrast target"
                                    size="xs"
                                    className="w-auto"
                                    value={d.contrast}
                                    onChange={(v) => set({ contrast: v as Draft['contrast'] })}
                                    options={[
                                        { value: 'AA', label: 'AA (4.5:1 text)' },
                                        { value: 'AAA', label: 'AAA (7:1 text)' },
                                    ]}
                                />
                            </div>
                            <ThemePreview
                                tokens={brand.data?.tokens}
                                contrast={brand.data?.contrast}
                                error={brand.error?.message}
                                loading={brand.isFetching}
                            />
                        </div>
                    )}
                    {d.themeMode !== 'color' && (
                        <label className="mt-1 flex items-center gap-2 text-sm">
                            <Checkbox checked={d.themeCopy} onCheckedChange={(v) => set({ themeCopy: !!v })} /> Make an
                            editable copy of the theme for this portal
                        </label>
                    )}
                </div>
                {d.sourceKind !== 'empty' && (
                    <Field
                        label="Brand icon (optional)"
                        description="A Lucide icon name for the sidebar, such as briefcase."
                    >
                        <Input
                            size="compact"
                            mono
                            className="w-56"
                            value={d.icon}
                            onChange={(e) => set({ icon: e.target.value.toLowerCase() })}
                        />
                    </Field>
                )}
            </div>
        </>
    );
}

/** The generated theme's swatches in light and dark, and the pairs under the contrast target. */
function ThemePreview({
    tokens,
    contrast,
    error,
    loading,
}: {
    tokens?: Record<string, any>;
    contrast?: string[];
    error?: string;
    loading: boolean;
}) {
    if (error) return <p className="text-xs text-destructive-foreground">{splitCode(error)[1]}</p>;
    if (!tokens) return loading ? <Spinner size="sm" muted /> : null;
    const keys = ['primary', 'secondary', 'accent', 'background', 'foreground', 'muted'];
    return (
        <div className="grid gap-2">
            {(['light', 'dark'] as const).map((mode) => (
                <div key={mode} className="flex items-center gap-2">
                    <span className="w-10 text-xs text-muted-foreground">{mode}</span>
                    {keys
                        .filter((k) => tokens[mode]?.[k])
                        .map((k) => (
                            <span
                                key={k}
                                title={`${k} ${tokens[mode][k]}`}
                                className="size-6 rounded-md border border-border/60"
                                style={{ backgroundColor: tokens[mode][k] }}
                            />
                        ))}
                </div>
            ))}
            {contrast && contrast.length > 0 ? (
                <ul className="text-xs text-warning-foreground">
                    {contrast.map((c) => (
                        <li key={c}>Below target: {c}</li>
                    ))}
                </ul>
            ) : (
                <p className="text-xs text-success-foreground">Contrast ok</p>
            )}
        </div>
    );
}

/** Step 6: the local folder (empty or new) and the extras. */
/** Component start: the app's components to pull, and an optional new one to scaffold. */
function ComponentsStep({
    d,
    set,
    available,
    rows,
    loading,
    error,
    onRetry,
}: {
    d: Draft;
    set: (p: Partial<Draft>) => void;
    available: boolean;
    rows: { uniqueId: string; name: string; kind: string }[];
    loading: boolean;
    error?: string;
    /** Reads the components again after a failure. */
    onRetry?: () => void;
}) {
    if (!available)
        return (
            <Notice icon={InfoIcon} title="No component workspaces on this instance yet">
                Component workspaces need React Portal 1.73.0 or newer on the instance.
            </Notice>
        );
    const toggle = (uid: string, on: boolean) =>
        set({ components: on ? d.components.concat(uid).sort() : d.components.filter((x) => x !== uid) });
    return (
        <>
            <StepTitle title="Components">
                Pull existing components of {d.appText || d.app || 'the application'}, start a new one, or both. More
                can be added later (rpf pull --component, rpf new component).
            </StepTitle>
            <div className="grid gap-1.5">
                <span className="text-xs font-medium">Existing components</span>
                {loading ? (
                    <div className="rounded-lg border bg-card/40 p-2">
                        <SkeletonRows count={4} rowClassName="h-6 px-0" label="Reading the application's components…" />
                    </div>
                ) : error ? (
                    <LoadError compact title={error} error={error} onRetry={onRetry} className="px-0" />
                ) : !rows.length ? (
                    <span className="text-xs text-muted-foreground">This application has no components yet.</span>
                ) : (
                    <div className="grid max-h-56 gap-1 overflow-y-auto rounded-lg border bg-card/40 p-2">
                        {rows.map((r) => (
                            <label key={r.uniqueId} className="flex items-center gap-2 text-sm">
                                <Checkbox
                                    checked={d.components.includes(r.uniqueId)}
                                    onCheckedChange={(v) => toggle(r.uniqueId, !!v)}
                                />
                                {r.name}
                                <span className="font-mono text-xs text-muted-foreground">{r.uniqueId}</span>
                                <Badge>{r.kind}</Badge>
                            </label>
                        ))}
                    </div>
                )}
            </div>
            <div className="mt-5 grid gap-3 md:grid-cols-[1fr_12rem]">
                <Field
                    label="New component (optional)"
                    description="<namespace>/<key>, e.g. the app scope as namespace"
                >
                    <Input
                        mono
                        value={d.newId}
                        placeholder={`${d.namespace || 'x_acme_app'}/my-widget`}
                        onChange={(e) => set({ newId: e.target.value.trim() })}
                        aria-label="New component id"
                    />
                </Field>
                <Field label="Kind">
                    <Select
                        value={d.newKind}
                        onChange={(v) => set({ newKind: v as Draft['newKind'] })}
                        options={KINDS.map((k) => ({ value: k, label: k }))}
                        aria-label="Kind"
                    />
                </Field>
            </div>
        </>
    );
}

/** Component start: what "Pull and open" does (no dry run: the only instance write is a new update set). */
function ComponentReview({ d, sets }: { d: Draft; sets: WizardSet[] }) {
    const setName =
        d.setMode === 'new'
            ? d.setName.trim() || `${d.appText || d.app} components (rpf)`
            : sets.find((s) => s.id === d.setId)?.name;
    const app = d.appText || d.app;
    const items: string[] = [];
    if (d.setMode === 'new') items.push(`Create the update set "${setName}" in ${app}`);
    items.push(
        `A component workspace for ${app} in ${d.folder}${d.namespace ? ` (namespace ${d.namespace})` : ''}; pushes write into "${setName}"`
    );
    if (d.components.length) items.push(`Pull ${d.components.join(', ')}`);
    if (d.newId) items.push(`Scaffold ${d.newId} (${d.newKind}); rpf push creates it on the instance`);
    items.push("The preview shows the component stage: options, URL params, any portal's theme, light / dark, widths");
    return (
        <>
            <StepTitle title="Review">Nothing else is written to the instance until you push.</StepTitle>
            <ul className="grid gap-1.5 text-sm">
                {items.map((t) => (
                    <li key={t} className="flex gap-2">
                        <CheckIcon className="mt-0.5 size-4 shrink-0 text-icon-muted" />
                        {t}
                    </li>
                ))}
            </ul>
        </>
    );
}

function FolderStep({
    d,
    set,
    free,
}: {
    d: Draft;
    set: (p: Partial<Draft>) => void;
    free?: { folder: string; empty: boolean; inRepo: boolean };
}) {
    const box = (k: keyof Draft['extras'], label: string, hint: string) => (
        <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={d.extras[k]} onCheckedChange={(v) => set({ extras: { ...d.extras, [k]: !!v } })} />
            {label} <span className="text-xs text-muted-foreground">{hint}</span>
        </label>
    );
    return (
        <>
            <StepTitle title="Folder and extras">
                The portal is pulled into this folder; it must be empty or new.
            </StepTitle>
            <Field
                label="Folder"
                description={
                    free && !free.empty ? (
                        <span className="text-destructive-foreground">
                            This folder has files: pick an empty or new one.
                        </span>
                    ) : (
                        'The projects folder is set in Settings › Projects.'
                    )
                }
            >
                <Input
                    mono
                    value={d.folder}
                    onChange={(e) => set({ folder: e.target.value, folderTouched: true })}
                    aria-label="Folder"
                />
            </Field>
            <div className="mt-5 grid gap-2">
                <span className="text-xs font-medium">Also write</span>
                {box('prettierrc', '.prettierrc.json', "React Portal's code style")}
                {box('gitignore', '.gitignore', '.forge/ (the local base copy)')}
                {box('readme', 'README.md', 'the next commands')}
                {box('skills', 'Agent skills', '.claude/skills')}
                {!free?.inRepo && box('git', 'git init', 'not inside a repository')}
            </div>
        </>
    );
}

/** Step 7: the dry-run plan from the instance (or, for Pull, what the pull does). */
function ReviewStep({
    d,
    sets,
    plan,
    error,
    planning,
    reactPortalApp,
    onReplan,
}: {
    d: Draft;
    sets: WizardSet[];
    plan?: Record<string, any>;
    error?: string;
    planning: boolean;
    reactPortalApp: boolean;
    onReplan: () => void;
}) {
    if (d.start === 'pull')
        return (
            <>
                <StepTitle title="Review">
                    Read-only on the instance: nothing changes there until your first push.
                </StepTitle>
                <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
                    <dt className="text-muted-foreground">Portal</dt>
                    <dd className="font-mono">{d.portal}</dd>
                    <dt className="text-muted-foreground">App</dt>
                    <dd>{d.appText || d.app}</dd>
                    <dt className="text-muted-foreground">Pushes go to</dt>
                    <dd>update set “{sets.find((s) => s.id === d.setId)?.name || d.setId}”</dd>
                    <dt className="text-muted-foreground">Folder</dt>
                    <dd className="font-mono text-xs break-all">{d.folder}</dd>
                    <dt className="text-muted-foreground">Then</dt>
                    <dd>
                        {Object.entries(d.extras)
                            .filter(([, v]) => v)
                            .map(([k]) => k)
                            .join(', ') || 'nothing else'}
                    </dd>
                </dl>
            </>
        );
    return (
        <>
            <StepTitle title="Plan">The instance's dry run. Create runs exactly this plan.</StepTitle>
            {planning ? (
                <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
                    <Spinner size="sm" /> Planning on the instance…
                </span>
            ) : error ? (
                <div className="flex gap-2 text-sm">
                    <CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive-foreground" />
                    <div>
                        <p className="text-destructive-foreground">{splitCode(error)[1]}</p>
                        <Button size="xs" variant="outline" className="mt-2" onClick={onReplan}>
                            Plan again
                        </Button>
                    </div>
                </div>
            ) : plan ? (
                <div className="grid gap-4 text-sm">
                    <p className="font-medium">{plan.plan?.summary}</p>
                    <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 gap-y-1.5">
                        <dt className="text-muted-foreground">Application</dt>
                        <dd>
                            {plan.app?.label || plan.app?.name}
                            {plan.app?.kind === 'scoped' && ` (${plan.app?.scope})`}
                            {plan.namespace && (
                                <span className="text-muted-foreground"> · namespace {plan.namespace}</span>
                            )}
                        </dd>
                        {plan.dependency && (
                            <>
                                <dt className="text-muted-foreground">Dependency</dt>
                                <dd>{plan.dependency}</dd>
                            </>
                        )}
                        <dt className="text-muted-foreground">Update set</dt>
                        <dd>
                            “{plan.updateSet?.name}” {plan.updateSet?.isNew && <Badge variant="warning">new</Badge>}
                        </dd>
                        <dt className="text-muted-foreground">Creates</dt>
                        <dd>
                            {(plan.counts || []).map(([t, n]: [string, number]) => countLabel(n, t)).join(' · ') ||
                                'nothing'}
                        </dd>
                        <dt className="text-muted-foreground">Then</dt>
                        <dd>{(plan.local || []).join(' · ')}</dd>
                        <dt className="text-muted-foreground">planHash</dt>
                        <dd className="font-mono text-xs">{plan.plan?.hash}</dd>
                    </dl>
                    {(plan.plan?.warnings || []).length > 0 && (
                        <ul className="grid gap-1 text-xs text-warning-foreground">
                            {plan.plan.warnings.map((w: string) => (
                                <li key={w} className="flex gap-1.5">
                                    <TriangleAlertIcon className="size-3.5 shrink-0" /> {w}
                                </li>
                            ))}
                        </ul>
                    )}
                    {/* The instance's plan already warns about React Portal ownership (authoring.ts); don't say it twice. */}
                    {reactPortalApp &&
                        !(plan.plan?.warnings || []).some((w: string) => /React Portal itself owns/.test(w)) && (
                            <p className="text-xs text-info-foreground">
                                React Portal owns these records: a React Portal upgrade may change them.
                            </p>
                        )}
                    {(plan.contrast || []).length > 0 && (
                        <p className="text-xs text-warning-foreground">
                            Theme contrast: {plan.contrast.length} pair(s) below target.
                        </p>
                    )}
                    <p className="text-xs text-muted-foreground">
                        The portal is created as a draft. Publish it in Studio when it is ready; Forge never publishes.
                    </p>
                </div>
            ) : null}
        </>
    );
}

/** The progress log that replaces the step body while a run goes. */
function Progress({
    job,
    onRetry,
    retrying,
    onBack,
}: {
    job?: { state: string; log: string[]; error?: string; result?: Record<string, any> };
    onRetry: () => void;
    retrying: boolean;
    onBack: () => void;
}) {
    const state = job?.state || 'running';
    return (
        <>
            <StepTitle
                title={
                    state === 'done'
                        ? 'Done'
                        : state === 'running'
                          ? 'Working…'
                          : state === 'pull_failed'
                            ? 'The draft exists; the pull failed'
                            : 'Stopped'
                }
            />
            <ol className="grid gap-1.5 font-mono text-xs">
                {(job?.log || []).map((l, i, all) => {
                    // The last line of a stopped run is its error.
                    const bad = i === all.length - 1 && (state === 'failed' || state === 'pull_failed');
                    return (
                        <li key={i} className={cn('flex gap-2', bad && 'text-destructive-foreground')}>
                            {bad ? (
                                <CircleAlertIcon className="mt-0.5 size-3 shrink-0" />
                            ) : (
                                <CheckIcon className="mt-0.5 size-3 shrink-0 text-success-foreground" />
                            )}
                            <span className="break-all">{l}</span>
                        </li>
                    );
                })}
                {state === 'running' && (
                    <li className="flex items-center gap-2 text-muted-foreground">
                        <Spinner size="xs" /> working
                    </li>
                )}
            </ol>
            {state === 'done' && <p className="mt-4 text-sm text-success-foreground">Opening the project…</p>}
            {state === 'pull_failed' && (
                <div className="mt-4 flex items-center gap-2">
                    <Button size="sm" disabled={retrying} onClick={onRetry}>
                        Retry pull
                    </Button>
                    {job?.result?.studioUrl && (
                        <a
                            className="text-xs underline"
                            href={job.result.studioUrl}
                            target="_blank"
                            rel="noreferrer noopener"
                        >
                            Open the draft in Studio
                        </a>
                    )}
                </div>
            )}
            {state === 'failed' && (
                <div className="mt-4">
                    <p className="text-sm text-destructive-foreground">{splitCode(job?.error)[1]}</p>
                    <Button size="sm" variant="outline" className="mt-2" onClick={onBack}>
                        Back to the plan
                    </Button>
                </div>
            )}
        </>
    );
}
