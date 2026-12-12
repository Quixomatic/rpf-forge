import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CreateApi, CreateExtras } from './core.ts';
import {
    ambiguousMessage,
    findApp,
    isGlobalKind,
    manifestApp,
    setRefusal,
    suggestNamespace,
    withKind,
} from '@quixomatic/rpf-core/apps.ts';

/**
 * A scripted stand-in for the new-project wizard's instance side (`ForgeCore.create`), for building and testing the
 * wizard with no instance (source runs with FORGE_DEV_MOCK=1 and FORGE_DEV_MOCK_CREATE=1, and the tests). It answers
 * with exactly what rpf's forge-create hands over: the real Forge API's records passed through (`/status`, `/apps`,
 * `/update-sets`, `/portals`, `/portal`, `/themes`, `/components?kind=layout`, `/portals/slug-available`, and
 * `/write/create_portal`'s dry-run plan), checked against a live instance. In particular `app` is the instance's
 * `{ id, scope, name }` object and portals carry no `reactPortal` flag: the wizard's server normalizes both
 * (create-shapes.ts), and the mock must not hide a shape the real engine sends. "Creating" writes a small workspace
 * folder, so the new project opens like a pulled one.
 *
 * Scripted cases: the profile `off` is refused as Forge-off, `noaccess` without design access; a portal name
 * containing "fail pull" makes the first pull fail (the draft exists, Retry pull works).
 *
 * Every kind of owner is listed, as a newer instance sends them (`kind` and `label` on each row): scoped apps, React
 * Portal, two global applications that share the scope name `global` (pick by id), and plain Global (`global`). The
 * Global kinds' Default sets come back `writable: false`, and their plans carry the dependency on React Portal.
 */

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `GET /apps?list=authoring` rows (forge/authoring.ts authoringApps). */
const APPS = [
    {
        id: 'a1',
        scope: 'x_acme_crm',
        name: 'Acme CRM',
        version: '2.4.0',
        reactPortal: false,
        current: true,
        canAuthor: true,
    },
    {
        id: 'a2',
        scope: 'x_acme_hr',
        name: 'HR Service Delivery',
        version: '1.1.0',
        reactPortal: false,
        current: false,
        canAuthor: true,
    },
    {
        id: 'a3',
        scope: 'x_312987_portal',
        name: 'React Portal',
        version: '1.69.0',
        reactPortal: true,
        current: false,
        canAuthor: true,
    },
    // Two global applications: the same scope name `global`, told apart by sys_id.
    {
        id: 'g1',
        scope: 'global',
        name: 'HR Portal',
        version: '1.0.0',
        reactPortal: false,
        current: false,
        canAuthor: true,
    },
    {
        id: 'g2',
        scope: 'global',
        name: 'Facilities',
        version: '1.0.0',
        reactPortal: false,
        current: false,
        canAuthor: true,
    },
    // Plain Global: no application (id `global`).
    {
        id: 'global',
        scope: 'global',
        name: 'Global',
        version: '',
        reactPortal: false,
        current: false,
        canAuthor: true,
    },
].map((a) => withKind(a));

/** The `{ id, scope, name }` a record's owning application comes as (security/scope.ts appOf). */
function appRef(id: string): { id: string; scope: string; name: string } {
    const a = APPS.find((x) => x.id === id)!;
    return { id: a.id, scope: a.scope, name: a.name };
}

/** A `GET /update-sets` row (forge/authoring.ts UpdateSetRow). */
function setRow(id: string, name: string, isDefault: boolean, createdBy: string, remembered = false) {
    return {
        id,
        name,
        isDefault,
        writable: true,
        createdBy,
        createdOn: '2026-11-02 14:20:11',
        current: false,
        remembered,
    };
}

/**
 * Global Default as the instance lists it for both Global kinds: a Default set marked not writable.
 * @param id the row id
 * @returns the set row
 */
function globalDefault(id: string) {
    return { ...setRow(id, 'Default', true, 'system', true), writable: false };
}

const SETS: Record<string, ReturnType<typeof setRow>[]> = {
    a1: [
        setRow('s1', 'Acme portal (React Portal)', false, 'dana.reyes', true),
        setRow('s2', 'Default', true, 'system'),
    ],
    a2: [setRow('s3', 'Default', true, 'system')],
    a3: [setRow('s4', 'Default', true, 'system')],
    g1: [globalDefault('s5'), setRow('s6', 'HR Portal work', false, 'dana.reyes')],
    g2: [globalDefault('s7')],
    global: [globalDefault('s8'), setRow('s9', 'Global portal work', false, 'dana.reyes')],
};

/**
 * The dependency on React Portal a create plans for an app (none for plain Global and React Portal itself).
 * @param app the owning app
 * @returns the planned dependency, or undefined
 */
function plannedDependencyFor(app: (typeof APPS)[number]) {
    if (app.kind !== 'scoped' && app.kind !== 'global-app') return undefined;
    return { action: 'create', appId: app.id, appLabel: app.label, minVersion: '1.95.0' };
}

/** A `GET /portals` row (registry/catalog.ts listPortals): `app` is an object, and there is no `reactPortal`. */
function portalRow(
    id: string,
    slug: string,
    name: string,
    appId: string,
    o: { active: boolean; isTemplate?: boolean; isDefaultTemplate?: boolean; pageCount: number }
) {
    return {
        id,
        slug,
        name,
        description: '',
        app: appRef(appId),
        active: o.active,
        isDefault: false,
        isTemplate: !!o.isTemplate,
        isDefaultTemplate: !!o.isDefaultTemplate,
        origin: null,
        pageCount: o.pageCount,
        themeInfo: { key: 'starter', name: 'Starter' },
        brand: { icon: 'layout-dashboard', logo: '' },
        composition: {
            pages: o.pageCount,
            placements: o.pageCount * 3,
            panels: 1,
            menuItems: 5,
            variants: 0,
            components: 6,
        },
        updatedOn: '2026-11-20 09:12:44',
        theme: 't1',
        defaultLayout: 'l1',
        release: null,
    };
}

const PORTALS = [
    portalRow('p1', 'starter', 'Starter', 'a3', {
        active: true,
        isTemplate: true,
        isDefaultTemplate: true,
        pageCount: 6,
    }),
    portalRow('p2', 'intranet', 'Intranet', 'a3', { active: true, isTemplate: true, pageCount: 11 }),
    portalRow('p3', 'acme', 'Acme Sales', 'a1', { active: true, pageCount: 14 }),
    portalRow('p4', 'sp', 'Service Portal', 'a3', { active: true, pageCount: 9 }),
    portalRow('p5', 'hr', 'HR Portal', 'a2', { active: false, pageCount: 4 }),
];

/** A `GET /themes` row (registry/catalog.ts listThemes), as forge-create keeps it (the active ones). */
function themeRow(id: string, key: string, name: string, primary: string) {
    return {
        id,
        key,
        name,
        active: true,
        revision: 1,
        app: appRef('a3'),
        build: null,
        description: '',
        source: 'preset',
        presetGroup: 'Core',
        order: 100,
        tokens: { light: { primary }, dark: { primary } },
        usedBy: [],
        updatedOn: '2026-11-20 09:12:44',
    };
}

const THEMES = [
    themeRow('t1', 'starter', 'Starter', '#2563eb'),
    themeRow('t2', 'slate', 'Slate', '#475569'),
    themeRow('t3', 'emerald', 'Emerald', 'oklch(0.6 0.15 160)'),
];

/** A `GET /components?kind=layout` row (forge/services.ts searchComponents). */
function layoutRow(id: string, uniqueId: string, name: string) {
    return {
        id,
        uniqueId,
        name,
        kind: 'layout',
        description: '',
        placeable: false,
        optionKeys: [],
        buildState: 'built',
    };
}

const LAYOUTS = [layoutRow('l1', 'rp/app-shell', 'App shell'), layoutRow('l2', 'rp/top-nav', 'Top navigation')];

/** A slug from a name, as forge-core's slugFromName does it. */
function slugFromName(name: string): string {
    let s = String(name || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .substring(0, 40)
        .replace(/-+$/, '');
    if (s.length === 1) s += '-portal';
    return s;
}

/** Refuses like the real preflight, by profile name. */
function gate(profile: string): void {
    if (profile === 'off')
        throw Object.assign(
            new Error('Forge is off on off.service-now.com (x_312987_portal.forge.mcp.enabled is not true)'),
            {
                code: 'forge_mcp_disabled',
            }
        );
    if (profile === 'noaccess')
        throw Object.assign(new Error('dana.reyes has no React Portal design access (designer or developer role)'), {
            code: 'forbidden',
        });
}

/** Writes a minimal pulled workspace (manifest, portal.mjs, one component) and the extras. */
function writeWorkspace(
    folder: string,
    slug: string,
    name: string,
    app: (typeof APPS)[number],
    set: { id: string; name: string },
    extras: CreateExtras,
    namespace?: string
): string[] {
    mkdirSync(join(folder, 'components', slug, 'hero'), { recursive: true });
    const url = 'https://mock.service-now.com';
    writeFileSync(
        join(folder, 'forge.workspace.json'),
        JSON.stringify(
            {
                format: 1,
                ignore: [],
                images: [],
                ...(namespace ? { namespace } : {}),
                instances: {
                    'mock.service-now.com': {
                        url,
                        app: manifestApp(app),
                        updateSet: set,
                        portal: { slug, id: `p-${slug}` },
                        reactPortal: '1.69.0',
                        syncedAt: new Date().toISOString(),
                        syncedBy: 'forge (mock)',
                        user: 'dana.reyes',
                        schemaHash: 'mock',
                        records: {},
                        images: {},
                        dependencies: {},
                    },
                },
            },
            null,
            4
        ) + '\n'
    );
    writeFileSync(join(folder, 'portal.mjs'), `export default { slug: '${slug}', name: ${JSON.stringify(name)} };\n`);
    writeFileSync(
        join(folder, 'components', slug, 'hero', 'main.tsx'),
        'export default function Hero() {\n    return <section className="p-8 text-2xl font-semibold">Welcome</section>;\n}\n'
    );
    const files: string[] = [];
    if (extras.prettierrc) {
        writeFileSync(
            join(folder, '.prettierrc.json'),
            JSON.stringify({ semi: true, singleQuote: true, tabWidth: 4, printWidth: 120 }, null, 4) + '\n'
        );
        files.push('.prettierrc.json');
    }
    if (extras.gitignore) {
        writeFileSync(join(folder, '.gitignore'), '.forge/\nnode_modules/\n.plans/\nreferences/\n');
        files.push('.gitignore');
    }
    if (extras.readme) {
        writeFileSync(join(folder, 'README.md'), `# ${name}\n\nA React Portal workspace (mock).\n`);
        files.push('README.md');
    }
    return files;
}

/**
 * The mock create API.
 * @param o.stepMs delay between progress steps (tests use 0)
 */
export function mockCreateEngine(o: { stepMs?: number } = {}): CreateApi {
    const stepMs = o.stepMs ?? 350;
    const failedOnce = new Set<string>();
    const isEmpty = (dir: string) => !existsSync(dir) || readdirSync(dir).length === 0;
    return {
        preflight: async (profile) => {
            gate(profile);
            await delay(stepMs);
            return {
                instance: 'https://mock.service-now.com',
                user: 'dana.reyes',
                reactPortal: '1.69.0',
                capabilities: { author: true, design: true, publish: false },
                warning: '',
                canCreateSets: true,
                componentWorkspaces: true,
                apps: APPS,
            };
        },
        updateSets: async (_p, appId) => SETS[appId] || [],
        portals: async () => PORTALS,
        // GET /portal?ref= (forge/api.ts portalRoute): the portal record (app as an object), pages, panels, menus.
        portal: async (_p, ref) => {
            const p = PORTALS.find((x) => x.id === ref || x.slug === ref);
            if (!p) throw Object.assign(new Error(`No portal "${ref}"`), { code: 'not_found' });
            return {
                portal: {
                    id: p.id,
                    slug: p.slug,
                    name: p.name,
                    active: p.active,
                    isDefault: false,
                    isTemplate: p.isTemplate,
                    description: '',
                    roles: [],
                    theme: p.theme,
                    defaultLayout: p.defaultLayout,
                    homePage: `${p.id}-pg0`,
                    navigation: [],
                    settings: {},
                    app: p.app,
                },
                pages: Array.from({ length: p.pageCount }, (_, i) => ({
                    id: `${p.id}-pg${i}`,
                    name: i === 0 ? 'Home' : `Page ${i}`,
                    title: i === 0 ? 'Home' : `Page ${i}`,
                    route: i === 0 ? 'home' : `page-${i}`,
                    order: i * 100,
                    active: true,
                    portalId: p.id,
                })),
                panels: [],
                variants: [],
                portalPlacements: {},
                layouts: LAYOUTS.map((l) => ({ id: l.id, uniqueId: l.uniqueId, name: l.name, regions: [] })),
                menus: [],
            };
        },
        themes: async () => THEMES,
        layouts: async () => LAYOUTS,
        slugAvailable: async (_p, slug) => {
            const taken = PORTALS.find((p) => p.slug === slug);
            return taken
                ? {
                      slug,
                      available: false,
                      reason: 'taken',
                      takenBy: { id: taken.id, name: taken.name, active: taken.active },
                      suggestion: `${slug}-2`,
                  }
                : { slug, available: true };
        },
        brandTheme: async (th) => {
            if (!/^#[0-9a-f]{6}$/i.test(String(th.color || ''))) throw new Error('Use a hex color such as #2563eb');
            const low = /^#(?:[0-3][0-9a-f]){3}$/i.test(th.color) && th.contrast === 'AAA';
            return {
                tokens: { light: { primary: th.color }, dark: { primary: th.color } },
                contrast: low ? ['primary-foreground on primary: 5.1 (AAA needs 7)'] : [],
            };
        },
        defaults: (folder) => ({ empty: isEmpty(folder), inRepo: false }),
        slugFromName,
        plan: async (profile, a, opt) => {
            gate(profile);
            if (!isEmpty(opt.folder))
                throw Object.assign(new Error(`${opt.folder} is not empty: pick an empty or new folder`), {
                    code: 'folder_not_empty',
                });
            await delay(stepMs);
            const found = findApp(APPS, String(a.app || ''));
            if (found.ambiguous)
                throw Object.assign(new Error(ambiguousMessage(a.app, found.ambiguous)), { code: 'ambiguous_app' });
            const app = found.app;
            if (!app)
                throw Object.assign(new Error(`${a.app} is not an application you can author in`), {
                    code: 'bad_answers',
                });
            if (isGlobalKind(app) && !String(a.namespace || '').trim())
                throw Object.assign(
                    new Error(`${app.label} has no unique scope name: pick a component namespace for the workspace`),
                    { code: 'bad_answers' }
                );
            const slug = a.slug || slugFromName(a.name);
            const isNew = typeof a.updateSet === 'object';
            // create_update_set refuses React Portal itself (forge/authoring.ts authoringApp(…, false)).
            if (isNew && app.reactPortal)
                throw Object.assign(new Error(`${app.name} is React Portal itself: pick another application`), {
                    code: 'wrong_scope',
                });
            const set = isNew
                ? { id: '', name: a.updateSet.create, isNew: true }
                : { ...(SETS[app.id] || []).find((s) => s.id === a.updateSet || s.name === a.updateSet), isNew: false };
            if (!isNew && setRefusal(set as { isDefault?: boolean; name?: string }, app))
                throw Object.assign(new Error(setRefusal(set as { name?: string }, app)), { code: 'bad_answers' });
            const kind = a.source?.kind || 'template';
            const pages =
                kind === 'empty'
                    ? 1
                    : kind === 'template'
                      ? 6
                      : Array.isArray(a.source?.pages)
                        ? a.source.pages.length
                        : a.source?.pages === 'all'
                          ? 9
                          : 0;
            const creates = [
                { table: 'x_312987_portal_portal', display: slug },
                ...Array.from({ length: pages }, (_, i) => ({
                    table: 'x_312987_portal_page',
                    display: `page ${i + 1}`,
                })),
                { table: 'x_312987_portal_menu', display: 'Main' },
                { table: 'x_312987_portal_menu', display: 'Footer' },
                ...(a.theme?.color || a.theme?.copy
                    ? [{ table: 'x_312987_portal_theme', display: `${a.name} theme` }]
                    : []),
            ];
            const counts: Record<string, number> = {};
            for (const c of creates)
                counts[c.table.replace(/^x_312987_portal_/, '')] =
                    (counts[c.table.replace(/^x_312987_portal_/, '')] || 0) + 1;
            // The real warnings (forge/authoring.ts writeCreatePortalIn), with forge-create's new-set rewording.
            const warnings = [
                `Created in ${app.name}, ${isNew ? 'the new ' : ''}update set "${set.name}". Your application picker is switched for this request only and restored at its end.`,
            ];
            if (app.reactPortal)
                warnings.push(
                    'React Portal itself owns this portal: its records belong to React Portal (reconcile your edits after upgrades)'
                );
            const local = [`pull ${slug} into ${opt.folder}`];
            if (opt.extras.prettierrc) local.push('write .prettierrc.json');
            if (opt.extras.gitignore) local.push('write .gitignore');
            if (opt.extras.readme) local.push('write README.md');
            if (opt.extras.git) local.push('git init');
            if (opt.extras.skills) local.push('install the agent skills (.claude/skills)');
            const dependency = plannedDependencyFor(app);
            return {
                instance: 'https://mock.service-now.com',
                app: {
                    id: app.id,
                    scope: app.scope,
                    name: app.name,
                    kind: app.kind,
                    label: app.label,
                    reactPortal: !!app.reactPortal,
                },
                namespace: String(a.namespace || ''),
                updateSet: set,
                ...(dependency ? { dependency } : {}),
                plan: {
                    op: 'create_portal',
                    summary: `Create portal ${slug} ("${a.name}") as an inactive draft in ${app.name}`,
                    creates,
                    updates: [],
                    deactivates: [],
                    warnings,
                    hash: `7c19e0a4b2d3f581${slug.length.toString(16)}`.slice(0, 16),
                    target: { app: appRef(app.id), updateSet: { id: set.id || 's-preview', name: set.name } },
                    ...(dependency ? { dependency } : {}),
                },
                counts: Object.entries(counts),
                updateSetPlan: isNew
                    ? {
                          op: 'create_update_set',
                          summary: `Create the update set "${set.name}" in ${app.name}`,
                          creates: [{ table: 'sys_update_set', display: set.name }],
                          updates: [],
                          deactivates: [],
                          warnings: [],
                      }
                    : null,
                contrast: [],
                local,
            };
        },
        create: async (profile, a, opt, step) => {
            gate(profile);
            const app = findApp(APPS, String(a.app || '')).app!;
            const slug = a.slug || slugFromName(a.name);
            let set: { id: string; name: string };
            if (typeof a.updateSet === 'object') {
                step(`Creating the update set "${a.updateSet.create}"`);
                await delay(stepMs);
                set = { id: 's-new', name: a.updateSet.create };
                // The instance lists it from now on (the wizard reads the sets again after a run).
                if (!(SETS[app.id] || []).some((s) => s.name === set.name))
                    SETS[app.id] = (SETS[app.id] || []).concat({
                        ...setRow(set.id, set.name, false, 'you'),
                        createdOn: '2026-11-29 05:01:02',
                    });
            } else
                set = (SETS[app.id] || []).find((s) => s.id === a.updateSet || s.name === a.updateSet) || {
                    id: 's2',
                    name: 'Default',
                };
            step(`Creating ${slug} on mock.service-now.com`);
            await delay(stepMs * 2);
            // create_portal's result (design/portal-create-service.ts portalSummary + authoring.ts session/target).
            const created = {
                id: `p-${slug}`,
                slug,
                name: a.name,
                active: false,
                homePage: `p-${slug}-pg0`,
                session: 'x_acme_crm → x_acme_crm; restored',
                target: { app: appRef(app.id), updateSet: set },
            };
            step(`Pulling ${slug} into ${opt.folder}`);
            await delay(stepMs);
            const key = `${opt.folder}`;
            if (/fail pull/i.test(String(a.name)) && !failedOnce.has(key)) {
                failedOnce.add(key);
                return {
                    slug,
                    created,
                    updateSet: set,
                    studioUrl: `https://mock.service-now.com/x/312987/portal/studio/params/view/pages/id/p-${slug}`,
                    folder: opt.folder,
                    pull: null,
                    files: [],
                    pullError: 'GET /workspace/snapshot timed out after 30 s',
                };
            }
            mkdirSync(dirname(opt.folder), { recursive: true });
            const files = writeWorkspace(opt.folder, slug, a.name, app, set, opt.extras, a.namespace);
            for (const f of files) step(`wrote ${f}`);
            return {
                slug,
                created,
                updateSet: set,
                studioUrl: `https://mock.service-now.com/x/312987/portal/studio/params/view/pages/id/p-${slug}`,
                folder: opt.folder,
                pull: { mode: 'fresh', written: 12 },
                files,
            };
        },
        pull: async (profile, opt, step) => {
            gate(profile);
            if (!opt.retry && !isEmpty(opt.folder))
                throw Object.assign(new Error(`${opt.folder} is not empty: pick an empty or new folder`), {
                    code: 'folder_not_empty',
                });
            const portal = PORTALS.find((p) => p.slug === opt.portal || p.id === opt.portal);
            const slug = portal ? portal.slug : opt.portal;
            // The portal's owning app is an object, as on the instance; an unknown portal lands in Acme CRM.
            const app = APPS.find((x) => x.id === portal?.app.id) || APPS[0]!;
            step(`Pulling ${slug} into ${opt.folder}`);
            await delay(stepMs * 2);
            const set = (SETS[app.id] || []).find((s) => s.id === opt.updateSet || s.name === opt.updateSet) || {
                id: opt.updateSet,
                name: opt.updateSet,
            };
            const files = writeWorkspace(opt.folder, slug, portal ? portal.name : slug, app, set, opt.extras);
            for (const f of files) step(`wrote ${f}`);
            return { folder: opt.folder, pull: { mode: 'fresh', written: 12 }, files };
        },
        // The components of an app (Table API rows on the instance): a few per mock app.
        components: async (_p, appId) => {
            const app = APPS.find((x) => x.id === appId);
            if (!app) return [];
            // A global application's components use a namespace of their own (its scope name `global` is restricted).
            const ns = isGlobalKind(app) ? suggestNamespace(app) || 'globalns' : app.scope;
            return [
                { uniqueId: `${ns}/order-card`, name: 'Order card', kind: 'widget' },
                { uniqueId: `${ns}/status-pill`, name: 'Status pill', kind: 'primitive' },
            ];
        },
        componentWorkspace: async (profile, opt, step) => {
            gate(profile);
            if (!isEmpty(opt.folder))
                throw Object.assign(new Error(`${opt.folder} is not empty: pick an empty or new folder`), {
                    code: 'folder_not_empty',
                });
            const app = findApp(APPS, opt.app).app;
            if (!app || app.reactPortal)
                throw Object.assign(new Error('Component workspaces need an application other than React Portal'), {
                    code: 'workspace_refused',
                });
            if (isGlobalKind(app) && !opt.namespace)
                throw Object.assign(
                    new Error(`${app.label} has no unique scope name: pick a component namespace for the workspace`),
                    { code: 'bad_answers' }
                );
            let set: { id: string; name: string };
            if (typeof opt.updateSet === 'object') {
                step(`Creating the update set "${opt.updateSet.create}"`);
                await delay(stepMs);
                set = { id: 'set-new', name: opt.updateSet.create };
            } else
                set = (SETS[app.id] || []).find((s) => s.id === opt.updateSet) || {
                    id: String(opt.updateSet),
                    name: String(opt.updateSet),
                };
            step(`Pulling ${opt.components.join(', ') || 'no components'} into ${opt.folder}`);
            await delay(stepMs);
            const uids = opt.components.concat(opt.newComponent ? [opt.newComponent.id] : []);
            mkdirSync(opt.folder, { recursive: true });
            writeFileSync(
                join(opt.folder, 'forge.workspace.json'),
                JSON.stringify(
                    {
                        format: 1,
                        kind: 'component',
                        ignore: [],
                        images: [],
                        ...(opt.namespace ? { namespace: opt.namespace } : {}),
                        instances: {
                            'mock.service-now.com': {
                                url: 'https://mock.service-now.com',
                                app: manifestApp(app),
                                updateSet: set,
                                portal: { slug: '', id: '' },
                                components: uids.slice().sort(),
                                reactPortal: '1.73.0',
                                syncedAt: new Date().toISOString(),
                                syncedBy: 'forge (mock)',
                                user: 'dana.reyes',
                                schemaHash: 'mock',
                                records: {},
                                images: {},
                                dependencies: {},
                            },
                        },
                    },
                    null,
                    4
                ) + '\n'
            );
            const files = ['forge.workspace.json'];
            for (const uid of uids) {
                const [ns = '', key = ''] = uid.split('/');
                const dir = join(opt.folder, 'components', '@' + ns, key);
                mkdirSync(dir, { recursive: true });
                writeFileSync(
                    join(dir, 'component.json'),
                    JSON.stringify({ name: key, kind: 'widget' }, null, 4) + '\n'
                );
                writeFileSync(
                    join(dir, 'main.tsx'),
                    `export default function C() {\n    return <div>${key}</div>;\n}\n`
                );
                files.push(`components/@${ns}/${key}/`);
            }
            for (const f of files) step(`wrote ${f}`);
            return {
                kind: 'component',
                folder: opt.folder,
                app: { id: app.id, scope: app.scope },
                updateSet: set,
                files,
            };
        },
    };
}
