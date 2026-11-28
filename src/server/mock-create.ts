import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CreateApi, CreateExtras } from './core.ts';

/**
 * A scripted stand-in for the new-project wizard's instance side (`ForgeCore.create`), for building and testing the
 * wizard with no instance (source runs with FORGE_DEV_MOCK=1 and FORGE_DEV_MOCK_CREATE=1, and the tests). It answers
 * with the shapes of the real Forge API (`/status`, `/apps`, `/update-sets`, `/portals`, `/write/create_portal`'s
 * dry-run plan) and "creates" by writing a small workspace folder, so the new project opens like a pulled one.
 *
 * Scripted cases: the profile `off` is refused as Forge-off, `noaccess` without design access; a portal name
 * containing "fail pull" makes the first pull fail (the draft exists, Retry pull works).
 */

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

const APPS = [
    { id: 'a1', scope: 'x_acme_crm', name: 'Acme CRM', version: '2.4.0', current: true },
    { id: 'a2', scope: 'x_acme_hr', name: 'HR Service Delivery', version: '1.1.0' },
    { id: 'a3', scope: 'x_312987_portal', name: 'React Portal', version: '1.69.0', reactPortal: true },
];

const SETS: Record<string, any[]> = {
    a1: [
        { id: 's1', name: 'Acme portal (React Portal)', isDefault: false, remembered: true, createdBy: 'dana.reyes' },
        { id: 's2', name: 'Default', isDefault: true, createdBy: 'system' },
    ],
    a2: [{ id: 's3', name: 'Default', isDefault: true, createdBy: 'system' }],
    a3: [{ id: 's4', name: 'Default', isDefault: true, createdBy: 'system' }],
};

const PORTALS = [
    {
        id: 'p1',
        slug: 'starter',
        name: 'Starter',
        isTemplate: true,
        isDefaultTemplate: true,
        active: true,
        pageCount: 6,
        app: 'x_312987_portal',
    },
    {
        id: 'p2',
        slug: 'intranet',
        name: 'Intranet',
        isTemplate: true,
        active: true,
        pageCount: 11,
        app: 'x_312987_portal',
    },
    { id: 'p3', slug: 'acme', name: 'Acme Sales', active: true, pageCount: 14, app: 'x_acme_crm' },
    {
        id: 'p4',
        slug: 'sp',
        name: 'Service Portal',
        active: true,
        pageCount: 9,
        app: 'x_312987_portal',
        reactPortal: true,
    },
    { id: 'p5', slug: 'hr', name: 'HR Portal', active: false, pageCount: 4, app: 'x_acme_hr' },
];

const THEMES = [
    { key: 'starter', name: 'Starter', active: true, tokens: { light: { primary: '#2563eb' } } },
    { key: 'slate', name: 'Slate', active: true, tokens: { light: { primary: '#475569' } } },
    { key: 'emerald', name: 'Emerald', active: true, tokens: { light: { primary: '#059669' } } },
];

const LAYOUTS = [
    { uniqueId: 'rp/app-shell', name: 'App shell', id: 'l1' },
    { uniqueId: 'rp/top-nav', name: 'Top navigation', id: 'l2' },
];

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
    extras: CreateExtras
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
                instances: {
                    'mock.service-now.com': {
                        url,
                        app: { scope: app.scope, id: app.id, name: app.name },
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
        writeFileSync(join(folder, '.gitignore'), '.forge/\nnode_modules/\n');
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
                apps: APPS,
            };
        },
        updateSets: async (_p, appId) => SETS[appId] || [],
        portals: async () => PORTALS,
        portal: async (_p, ref) => {
            const p = PORTALS.find((x) => x.id === ref || x.slug === ref);
            const n = p?.pageCount || 0;
            return {
                portal: { slug: p?.slug, roles: [] },
                themeInfo: { name: 'Starter' },
                pages: Array.from({ length: n }, (_, i) => ({
                    route: i === 0 ? 'home' : `page-${i}`,
                    title: i === 0 ? 'Home' : `Page ${i}`,
                    active: true,
                })),
            };
        },
        themes: async () => THEMES,
        layouts: async () => LAYOUTS,
        slugAvailable: async (_p, slug) => {
            const taken = PORTALS.find((p) => p.slug === slug);
            return taken
                ? { available: false, takenBy: { name: taken.name, active: taken.active }, suggestion: `${slug}-2` }
                : { available: true };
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
            const app = APPS.find((x) => x.scope === a.app || x.id === a.app);
            if (!app)
                throw Object.assign(new Error(`${a.app} is not an application you can author in`), {
                    code: 'bad_answers',
                });
            const slug = a.slug || slugFromName(a.name);
            const isNew = typeof a.updateSet === 'object';
            const set = isNew
                ? { id: '', name: a.updateSet.create, isNew: true }
                : { ...(SETS[app.id] || []).find((s) => s.id === a.updateSet || s.name === a.updateSet), isNew: false };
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
            const warnings = [
                `Created in update set "${set.name}" of ${app.scope}`,
                'The portal is created as a draft: publish it in Studio',
            ];
            if (app.reactPortal)
                warnings.push('React Portal owns this portal: a React Portal upgrade may change these records');
            const local = [`pull ${slug} into ${opt.folder}`];
            if (opt.extras.prettierrc) local.push('write .prettierrc.json');
            if (opt.extras.gitignore) local.push('write .gitignore');
            if (opt.extras.readme) local.push('write README.md');
            if (opt.extras.git) local.push('git init');
            if (opt.extras.skills) local.push('install the agent skills (.claude/skills)');
            return {
                instance: 'https://mock.service-now.com',
                app: { id: app.id, scope: app.scope, name: app.name, reactPortal: !!app.reactPortal },
                updateSet: set,
                plan: {
                    summary: `Create the draft portal ${slug} ("${a.name}")`,
                    creates,
                    updates: [],
                    warnings,
                    hash: `7c19e0a4b2d3f581${slug.length.toString(16)}`.slice(0, 16),
                },
                counts: Object.entries(counts),
                updateSetPlan: isNew ? { summary: `Create update set "${set.name}" in ${app.scope}` } : null,
                contrast: [],
                local,
            };
        },
        create: async (profile, a, opt, step) => {
            gate(profile);
            const app = APPS.find((x) => x.scope === a.app || x.id === a.app)!;
            const slug = a.slug || slugFromName(a.name);
            let set: { id: string; name: string };
            if (typeof a.updateSet === 'object') {
                step(`Creating the update set "${a.updateSet.create}"`);
                await delay(stepMs);
                set = { id: 's-new', name: a.updateSet.create };
            } else
                set = (SETS[app.id] || []).find((s) => s.id === a.updateSet || s.name === a.updateSet) || {
                    id: 's2',
                    name: 'Default',
                };
            step(`Creating ${slug} on mock.service-now.com`);
            await delay(stepMs * 2);
            step(`Pulling ${slug} into ${opt.folder}`);
            await delay(stepMs);
            const key = `${opt.folder}`;
            if (/fail pull/i.test(String(a.name)) && !failedOnce.has(key)) {
                failedOnce.add(key);
                return {
                    slug,
                    created: { id: `p-${slug}` },
                    updateSet: set,
                    studioUrl: `https://mock.service-now.com/studio/portals/${slug}`,
                    folder: opt.folder,
                    pull: null,
                    files: [],
                    pullError: 'GET /workspace/snapshot timed out after 30 s',
                };
            }
            mkdirSync(dirname(opt.folder), { recursive: true });
            const files = writeWorkspace(opt.folder, slug, a.name, app, set, opt.extras);
            for (const f of files) step(`wrote ${f}`);
            return {
                slug,
                created: { id: `p-${slug}` },
                updateSet: set,
                studioUrl: `https://mock.service-now.com/studio/portals/${slug}`,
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
            const portal = PORTALS.find((p) => p.slug === opt.portal || p.id === opt.portal) || {
                slug: opt.portal,
                name: opt.portal,
                app: 'x_acme_crm',
            };
            const app = APPS.find((x) => x.scope === portal.app) || APPS[0]!;
            step(`Pulling ${portal.slug} into ${opt.folder}`);
            await delay(stepMs * 2);
            const set = (SETS[app.id] || []).find((s) => s.id === opt.updateSet || s.name === opt.updateSet) || {
                id: opt.updateSet,
                name: opt.updateSet,
            };
            const files = writeWorkspace(opt.folder, portal.slug, portal.name, app, set, opt.extras);
            for (const f of files) step(`wrote ${f}`);
            return { folder: opt.folder, pull: { mode: 'fresh', written: 12 }, files };
        },
    };
}
