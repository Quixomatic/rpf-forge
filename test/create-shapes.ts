/**
 * The new-project wizard's data layer against the REAL Forge API shapes (no instance): rpf's forge-create (the engine
 * `rpf forge` injects) talks to a fake instance that answers like a real instance does, and the wizard's tRPC routes hand
 * the client what it renders. Guards the 0.3.0 crash: `GET /portals` sends `app` as `{ id, scope, name }` with no
 * `reactPortal`, and the portal step rendered the object (React error #31). The fixtures below were checked against
 * the routes in src/server/forge/api.ts, registry/catalog.ts, forge/authoring.ts and design/* and a live read-only
 * probe of the dev instance; mock-create.ts answers in the same shapes.
 *
 *   bun run test/create-shapes.ts
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { startForge, type ForgeCore } from '#src/server/index.ts';
import {
    appFields,
    normalizeApps,
    normalizePlan,
    normalizePortals,
    normalizeSlug,
    normalizeThemes,
    normalizeUpdateSets,
    REACT_PORTAL_SCOPE,
} from '#src/server/create-shapes.ts';
import { mockCreateEngine } from '#src/server/mock-create.ts';

let failed = 0;
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(
        `${cond ? 'ok  ' : 'FAIL'}  ${name}${!cond && extra ? `  (${JSON.stringify(extra).slice(0, 600)}` + ')' : ''}`
    );
};

/* ---------------- fixtures: what the Forge routes return ---------------- */

const RP = { id: '3947d92c83901310e8fbc9a6feaad3f7', scope: REACT_PORTAL_SCOPE, name: 'React Portal' };
const CRM = { id: 'd0076b600fd90200cfaf059ce1050ef9', scope: 'x_saw_crm', name: 'SalesWon - CRM' };
const HR = { id: 'c'.repeat(32), scope: 'x_acme_hr', name: 'HR' };

/** GET /status (forge/api.ts statusRoute). */
const STATUS = {
    enabled: true,
    user: 'dev.user',
    capabilities: { author: true, design: true, publish: false },
    instance: 'https://dev.example.com',
    reactPortal: '1.70.0',
    forgeApi: 1,
    globalHelpers: '1.7.0',
    client: { name: 'rpforge', version: '0.3.1' },
};

/** GET /apps?list=authoring (forge/authoring.ts authoringApps). */
const APPS = {
    admin: true,
    apps: [
        { ...HR, version: '1.0.0', reactPortal: false, current: true, canAuthor: true },
        { ...CRM, version: '2.0.0', reactPortal: false, current: false, canAuthor: true },
        { ...RP, version: '1.70.0', reactPortal: true, current: false, canAuthor: true },
    ],
};

/** GET /update-sets?app= (forge/authoring.ts updateSets): `{ app, sets }`. */
const SETS = {
    app: HR,
    sets: [
        {
            id: 'a'.repeat(32),
            name: 'Default',
            isDefault: true,
            createdBy: 'admin',
            createdOn: '2026-01-01 00:00:00',
            current: false,
            remembered: false,
        },
        {
            id: 'b'.repeat(32),
            name: 'HR portal (React Portal)',
            isDefault: false,
            createdBy: 'dev.user',
            createdOn: '2026-11-01 10:00:00',
            current: true,
            remembered: true,
        },
    ],
};

/** A GET /portals row (registry/catalog.ts listPortals): app is an object, nested objects, no reactPortal. */
function portalRow(slug: string, app: Record<string, string> | null, o: Record<string, unknown> = {}) {
    return {
        id: slug.padEnd(32, '0'),
        slug,
        name: slug.toUpperCase(),
        description: '',
        app,
        active: true,
        isDefault: false,
        isTemplate: false,
        isDefaultTemplate: false,
        origin: null,
        pageCount: 3,
        themeInfo: { key: 'starter', name: 'Starter' },
        brand: { icon: 'house', logo: '' },
        composition: { pages: 3, placements: 9, panels: 1, menuItems: 4, variants: 0, components: 5 },
        updatedOn: '2026-11-20 09:12:44',
        theme: 't'.repeat(32),
        defaultLayout: 'l'.repeat(32),
        release: { id: 'r'.repeat(32), portal: slug, revision: 2, manifestHash: 'h', processedAt: '', problems: [] },
        ...o,
    };
}
const PORTALS = [
    portalRow('app', RP, { isTemplate: true, isDefaultTemplate: true }),
    portalRow('docs-template', RP, { isTemplate: true }),
    portalRow('saleswon', CRM),
    portalRow('orphan', null, { active: false }),
];

/** GET /themes (registry/catalog.ts listThemes): every theme, inactive too, app as an object. */
const THEMES = [
    {
        id: '1'.repeat(32),
        key: 'amethyst-haze',
        name: 'Amethyst Haze',
        active: true,
        revision: 1,
        app: RP,
        build: { id: 'x', state: 'built', builtRevision: 1, pendingRevision: 0, inputHash: 'h' },
        description: '',
        source: 'preset',
        presetGroup: 'Core',
        order: 100,
        tokens: { light: { primary: 'oklch(0.61 0.08 300)' }, dark: { primary: 'oklch(0.7 0.08 300)' } },
        usedBy: [{ id: 'p', slug: 'app', name: 'App', active: true }],
        updatedOn: '',
    },
    { id: '2'.repeat(32), key: 'flat', name: 'Flat', active: true, app: RP, tokens: { primary: '#123456' } },
    { id: '3'.repeat(32), key: 'old', name: 'Old', active: false, app: RP, tokens: {} },
];

/** GET /components?kind=layout (forge/services.ts searchComponents). */
const LAYOUTS = [
    {
        id: 'l'.repeat(32),
        uniqueId: 'rp/app-shell',
        name: 'App shell',
        kind: 'layout',
        description: '',
        placeable: false,
        optionKeys: ['frame'],
        buildState: 'built',
    },
];

/** GET /portal?ref= (forge/api.ts portalRoute). */
const PORTAL_DETAIL = {
    portal: { id: 'p'.repeat(32), slug: 'app', name: 'App', active: true, roles: [], settings: {}, app: RP },
    pages: [{ id: 'g', name: 'Home', title: 'Home', route: 'home', order: 0, active: true, access: {} }],
    panels: [],
    variants: [],
    portalPlacements: { header: [] },
    layouts: [{ id: 'l', uniqueId: 'rp/app-shell', name: 'App shell', regions: [] }],
    menus: [],
};

/** POST /write/create_portal { dryRun: true } (design/plan.ts WriteResult; authoring.ts adds target + warnings). */
function createPortalDry(body: any) {
    const app = APPS.apps.find((a) => a.scope === body.app || a.id === body.app)!;
    return {
        dryRun: true,
        plan: {
            op: 'create_portal',
            summary: `Create portal ${body.slug} ("${body.name}") as an inactive draft in ${app.name}`,
            creates: [
                { table: 'x_312987_portal_portal', display: body.slug, fields: { slug: body.slug, active: false } },
                { table: 'x_312987_portal_page', display: 'home', fields: { route_pattern: 'home' } },
            ],
            updates: [],
            deactivates: [],
            warnings: [
                `Created in ${app.name}, update set "Default". Your application picker is switched for this request only and restored at its end.`,
            ],
            hash: '0123456789abcdef',
            target: { app: { id: app.id, scope: app.scope, name: app.name }, updateSet: { id: 'a', name: 'Default' } },
        },
    };
}

/* ---------------- 1. the normalizers alone ---------------- */

ok(
    'appFields: the API object',
    JSON.stringify(appFields(CRM)) ===
        JSON.stringify({ app: 'x_saw_crm', appId: CRM.id, appName: CRM.name, appLabel: CRM.name })
);
ok(
    'appFields: a global app is labeled, never a bare global',
    appFields({ id: 'a'.repeat(32), scope: 'global', name: 'HR Portal' }).appLabel === 'HR Portal · Global app' &&
        appFields({ id: 'global', scope: 'global', name: 'Global' }).appLabel === 'Global (no application)'
);
{
    // An older instance's rows (no kind): two global apps sharing the scope name, plain Global, React Portal, scoped.
    const rows = normalizeApps([
        { id: 'a'.repeat(32), scope: 'global', name: 'HR Portal' },
        { id: 'b'.repeat(32), scope: 'global', name: 'Facilities' },
        { id: 'global', scope: 'global', name: 'Global' },
        RP,
        CRM,
    ]);
    const by = (id: string) => rows.find((r) => r.id === id)!;
    ok(
        'apps: kinds derived on older instances',
        by('a'.repeat(32)).kind === 'global-app' &&
            by('b'.repeat(32)).kind === 'global-app' &&
            by('global').kind === 'global' &&
            by(RP.id).kind === 'react-portal' &&
            by(RP.id).reactPortal === true &&
            by(CRM.id).kind === 'scoped'
    );
    ok(
        'apps: labels and badges',
        by('b'.repeat(32)).label === 'Facilities · Global app' &&
            by('b'.repeat(32)).badge === 'Global app' &&
            by('global').badge === 'Global' &&
            by(CRM.id).badge === ''
    );
    ok(
        'apps: sorted by label',
        rows.map((r) => r.label).join() ===
            rows
                .map((r) => r.label)
                .sort()
                .join()
    );
    ok(
        'apps: a switched-off kind keeps its reason',
        normalizeApps([{ id: 'x', scope: 'global', name: 'X', allowed: false, reason: 'off' }])[0]!.allowed === false
    );
}
ok(
    'update sets: writable false is kept',
    normalizeUpdateSets([{ id: 's', name: 'Default', isDefault: true, writable: false }])[0]!.writable === false
);
ok(
    'plan: the dependency becomes one line',
    /gets a dependency on React Portal 1\.95\.0/.test(
        normalizePlan({ app: CRM, plan: {}, dependency: { action: 'create', appLabel: 'X', minVersion: '1.95.0' } })
            .dependency
    ) && normalizePlan({ app: CRM, plan: {} }).dependency === ''
);
ok('appFields: a scope string (old mock)', appFields('x_a').app === 'x_a');
ok('appFields: null (no sys_scope)', appFields(null).app === '' && appFields(undefined).appName === '');
const np = normalizePortals(PORTALS);
ok(
    'portals: app is the scope string',
    np.every((p) => typeof p.app === 'string'),
    np.map((p) => p.app)
);
ok(
    'portals: reactPortal from the scope',
    np[0]!.reactPortal === true && np[2]!.reactPortal === false && np[3]!.reactPortal === false
);
ok('portals: appName kept', np[2]!.appName === CRM.name);
ok('portals: a non-array answer is an empty list', normalizePortals({ error: 'x' }).length === 0);
const nt = normalizeThemes(THEMES);
ok('themes: inactive dropped, app flat', nt.length === 2 && nt.every((t) => typeof t.app === 'string'));
ok('themes: a flat token map reads as light', nt[1]!.tokens.light.primary === '#123456');
ok('update sets: the { app, sets } envelope unwraps', normalizeUpdateSets(SETS).length === 2);
ok('update sets: an unwrapped list passes', normalizeUpdateSets(SETS.sets)[1]!.remembered === true);
ok(
    'slug: takenBy name is text',
    normalizeSlug({ slug: 'a', available: false, takenBy: { id: 'x', name: 'A', active: true }, suggestion: 'a-2' })
        .takenBy.name === 'A'
);
const npl = normalizePlan({ app: CRM, plan: { warnings: ['w', { bad: 1 }] }, counts: [['portal', 1], 'x'] });
ok(
    'plan: app object kept with text fields, junk dropped',
    npl.app.scope === 'x_saw_crm' && npl.plan.warnings.length === 1 && npl.counts.length === 1
);

/* ---------------- 2. forge-create → the wizard's routes, against a fake instance ---------------- */

const posts: { path: string; body: any }[] = [];

/**
 * The fake instance's answer to one request: [status, JSON body]. Only reads and create_portal dry runs succeed.
 * @param method the HTTP method
 * @param u the request URL
 * @param b the parsed JSON body (POST)
 */
function instanceAnswer(method: string, u: URL, b: any): [number, unknown] {
    const path = u.pathname.replace('/api/x_312987_portal/rp_forge', '');
    const data = (d: unknown): [number, unknown] => [200, { result: { data: d } }];
    if (method === 'POST') {
        posts.push({ path, body: b });
        if (path === '/write/create_portal' && b.dryRun === true) return data(createPortalDry(b));
        return [403, { error: { message: 'writes are not allowed here' } }];
    }
    if (path === '/status') return data(STATUS);
    if (path === '/apps') return data(APPS);
    if (path === '/update-sets') return data(SETS);
    if (path === '/portals') return data(PORTALS);
    if (path === '/portal') return data(PORTAL_DETAIL);
    if (path === '/themes') return data(THEMES);
    if (path === '/components') return data(LAYOUTS);
    if (path === '/portals/slug-available') {
        const slug = u.searchParams.get('slug') || '';
        return data(
            slug === 'saleswon'
                ? {
                      slug,
                      available: false,
                      reason: 'taken',
                      takenBy: { id: 's'.repeat(32), name: 'SALESWON', active: true },
                      suggestion: 'saleswon-2',
                  }
                : { slug, available: true }
        );
    }
    return [404, { error: { message: `not found ${path}` } }];
}

// node:http, not Bun.serve: the Forge server's Hono adapter replaces the global Response, which Bun.serve rejects.
const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
        const [status, body] = instanceAnswer(
            String(req.method),
            new URL(String(req.url), 'http://127.0.0.1'),
            raw ? JSON.parse(raw) : null
        );
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
    });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const port = (server.address() as AddressInfo).port;

const TMP = mkdtempSync(join(tmpdir(), 'forge-shapes-'));
// The engine signs in from the environment alone (no profile, no credential store, no keyring).
for (const k of Object.keys(process.env)) if (/^(RP_|FORGE_|RPFORGE_)/.test(k)) delete process.env[k];
Object.assign(process.env, {
    RPFORGE_HOME: join(TMP, 'rpforge'),
    RP_INSTANCE: `http://127.0.0.1:${port}`,
    RP_USER: 'dev.user',
    RP_PASSWORD: 'pw',
});
// rpforge is typechecked by its own package; load the engine untyped, as `rpf forge` injects it.
const ENGINE = '@quixomatic/rpf/src/commands/forge-create.ts';
const { makeCreate }: any = await import(ENGINE);

/** A server with one engine injected; returns a tRPC caller and its close. */
async function serve(create: ForgeCore['create'], name: string) {
    const home = join(TMP, `home-${name}`);
    const core: ForgeCore = {
        version: '0.0.0-test',
        home,
        secrets: { get: () => ({}), set: () => undefined, describe: () => ({ file: 'memory', keySource: 'test' }) },
        findWorkspace: () => '',
        workspaceFacts: () => null,
        mcpCommand: () => ({ command: 'false', args: [] }),
        agentGuide: () => '',
        create,
    };
    const srv = await startForge({ core, appDir: join(TMP, 'noapp') });
    const state = JSON.parse(await Bun.file(join(home, 'forge-server.json')).text());
    const H = {
        cookie: `forge_run=${state.run}; forge_csrf=${state.csrf}`,
        'x-forge-token': state.csrf,
        'content-type': 'application/json',
    };
    const call = async (path: string, input: unknown, mutation = false) => {
        const url =
            `${srv.url}/api/trpc/${path}` + (mutation ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`);
        const r = await fetch(url, {
            method: mutation ? 'POST' : 'GET',
            headers: H,
            body: mutation ? JSON.stringify(input) : undefined,
        });
        const j: any = await r.json();
        if (j.error) throw new Error(`${path}: ${j.error.message}`);
        return j.result.data;
    };
    return { call, close: () => srv.close() };
}

/** The fields a list row renders, each a string, number or boolean (never an object: React error #31). */
function renderable(rows: any[], fields: string[]): boolean {
    return rows.every((r) => fields.every((f) => ['string', 'number', 'boolean'].includes(typeof r[f])));
}

/**
 * The wizard's read calls through one engine: what new-project.tsx renders from each.
 * @param label the engine's name in the test output
 */
async function wizardReads(label: string, call: (p: string, i: unknown, m?: boolean) => Promise<any>, profile: string) {
    const pre = await call('wizard.preflight', { profile });
    ok(`${label}: preflight renders`, typeof pre.user === 'string' && typeof pre.reactPortal === 'string', pre);
    ok(`${label}: preflight apps`, renderable(pre.apps, ['id', 'scope', 'name', 'reactPortal', 'current']), pre.apps);
    const app = pre.apps.find((a: any) => a.current && !a.reactPortal) || pre.apps[0];
    const sets = await call('wizard.updateSets', { profile, appId: app.id });
    ok(`${label}: update sets`, sets.length > 0 && renderable(sets, ['id', 'name', 'isDefault', 'remembered']), sets);
    const portals = await call('wizard.portals', { profile });
    ok(
        `${label}: portals render (app, status, pages)`,
        portals.length > 0 &&
            renderable(portals, ['slug', 'name', 'app', 'appName', 'isTemplate', 'active', 'pageCount', 'reactPortal']),
        portals[0]
    );
    ok(
        `${label}: portals carry reactPortal for React Portal's own`,
        portals.some((p: any) => p.reactPortal && p.app === REACT_PORTAL_SCOPE) &&
            portals.every((p: any) => p.reactPortal === (p.app === REACT_PORTAL_SCOPE))
    );
    const detail = await call('wizard.portal', { profile, ref: portals[0].slug });
    ok(
        `${label}: portal detail app flat`,
        typeof detail.portal.app === 'string' && Array.isArray(detail.pages),
        detail.portal
    );
    const themes = await call('wizard.themes', { profile });
    ok(
        `${label}: themes render (key, name, swatch)`,
        themes.length > 0 &&
            renderable(themes, ['key', 'name', 'app']) &&
            themes.every((t: any) => t.active !== false && typeof (t.tokens?.light?.primary ?? '') === 'string'),
        themes[0]
    );
    const layouts = await call('wizard.layouts', { profile });
    ok(`${label}: layouts`, layouts.length > 0 && renderable(layouts, ['uniqueId', 'name']), layouts);
    const taken = await call('wizard.slug', { profile, slug: portals.find((p: any) => !p.isTemplate).slug });
    ok(
        `${label}: slug taken`,
        taken.available === false && typeof taken.takenBy?.name === 'string' && typeof taken.suggestion === 'string',
        taken
    );
    ok(`${label}: slug free`, (await call('wizard.slug', { profile, slug: 'brand-new-slug' })).available === true);
    return { pre, app, sets, portals };
}

const real = await serve(makeCreate(), 'real');
const mock = await serve(mockCreateEngine({ stepMs: 0 }), 'mock');
try {
    const r = await wizardReads('forge-create', real.call, '');
    // The dry run: forge-create resolves the app and set, then POSTs create_portal with dryRun (nothing else).
    const plan = await real.call(
        'wizard.plan',
        {
            profile: '',
            answers: {
                app: r.app.scope,
                updateSet: SETS.sets[1]!.id,
                name: 'HR Hub',
                slug: 'hr-hub',
                source: { kind: 'empty' },
            },
            folder: join(TMP, 'out', 'hr-hub'),
            extras: { prettierrc: true, gitignore: true, readme: true, skills: false, git: false },
        },
        true
    );
    ok(
        'forge-create: plan renders',
        plan.app.scope === 'x_acme_hr' &&
            typeof plan.app.name === 'string' &&
            plan.plan.hash === '0123456789abcdef' &&
            plan.plan.warnings.every((w: unknown) => typeof w === 'string') &&
            plan.counts.every((c: any) => typeof c[0] === 'string' && typeof c[1] === 'number') &&
            plan.local.every((l: unknown) => typeof l === 'string'),
        plan
    );
    ok(
        'forge-create: the dry run is the only POST, and it is a dry run',
        posts.length === 1 && posts[0]!.path === '/write/create_portal' && posts[0]!.body.dryRun === true,
        posts
    );
    ok('forge-create: the dry run wrote nothing locally', !existsSync(join(TMP, 'out', 'hr-hub')));

    // The mock answers in the same shapes, so it exercises the same normalization.
    const m = await wizardReads('mock-create', mock.call, 'dev');
    ok(
        'mock-create: portals are raw API shapes before normalization',
        (await mockCreateEngine({ stepMs: 0 }).portals('dev')).every(
            (p: any) => typeof p.app === 'object' && !('reactPortal' in p)
        )
    );
    ok(
        'mock-create: same portal keys as the real list',
        Object.keys(m.portals[0]).sort().join() === Object.keys(r.portals[0]).sort().join(),
        [Object.keys(m.portals[0]).sort(), Object.keys(r.portals[0]).sort()]
    );
    const rpNew = await mock
        .call(
            'wizard.plan',
            {
                profile: 'dev',
                answers: { app: REACT_PORTAL_SCOPE, updateSet: { create: 'X (React Portal)' }, name: 'X', slug: 'x-x' },
                folder: join(TMP, 'out', 'x-x'),
                extras: { prettierrc: false, gitignore: false, readme: false, skills: false, git: false },
            },
            true
        )
        .then(
            () => '',
            (e) => String(e.message)
        );
    ok(
        'mock-create: a new set in React Portal itself is refused, as on the instance',
        /wrong_scope/.test(rpNew),
        rpNew
    );
} catch (e) {
    failed++;
    console.log('FAIL  threw', e);
} finally {
    await real.close();
    await mock.close();
    server.close();
    rmSync(TMP, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
