import type { CreateApi } from './core.ts';
import { appKind, appLabel, dependencyLine, kindBadge, plannedDependency } from '@quixomatic/rpf-core/apps.ts';

/**
 * The one place the new-project wizard's instance data gets a stable shape, whichever engine answered (rpf's
 * forge-create, which passes the Forge API's records through, or the scripted mock-create). The client renders these
 * records directly, so a field that is an object on the instance but a string in the client's mind crashes React
 * (minified error #31). That happened with `GET /portals`: the real route returns `app` as `{ id, scope, name }`
 * (registry/catalog.ts listPortals → appOf) and has no `reactPortal` field.
 *
 * What the client can rely on after this:
 * - `app` is always the scope string ('' when unknown), with `appId` and `appName` beside it (and `appLabel`, the
 *   display label: a global application's scope is `global` like every other's, so the wizard goes by `appId`);
 * - application rows carry `kind` (scoped, global-app, global, react-portal) and `label`, derived on older instances;
 * - portals carry `reactPortal`: true when React Portal itself owns the portal (scope x_312987_portal);
 * - lists are arrays, and the fields the wizard renders are strings, numbers or booleans.
 */

/** React Portal's own application scope: records in it are React Portal's, and an upgrade may change them. */
export const REACT_PORTAL_SCOPE = 'x_312987_portal';

/** A loose record (the create API's answers are untyped JSON). */
type Rec = Record<string, any>;

/** A value as a string, for fields the client renders as text (objects and null become ''). */
function text(v: unknown): string {
    return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
}

/** A value as a list (anything else becomes []). */
function list(v: unknown): Rec[] {
    return Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : [];
}

/**
 * An owning-application value as flat fields. The Forge API sends `{ id, scope, name }` (scope.ts appOf), or null for
 * a record without a scope; the old mock sent the scope string. Both come out the same.
 * @param v the `app` value from the instance
 */
export function appFields(v: unknown): { app: string; appId: string; appName: string; appLabel: string } {
    if (typeof v === 'string') return { app: v, appId: '', appName: '', appLabel: v };
    if (v && typeof v === 'object') {
        const a = v as Rec;
        // appOf falls back to { id, scope: '', name: id } for an application it can't read.
        const row = {
            id: text(a.id),
            scope: text(a.scope),
            name: text(a.name),
            kind: text(a.kind),
            label: text(a.label),
        };
        return {
            app: row.scope,
            appId: row.id,
            appName: row.name || row.scope,
            appLabel: row.scope || row.id ? appLabel(row) : '',
        };
    }
    return { app: '', appId: '', appName: '', appLabel: '' };
}

/**
 * A portal from `GET /portals` (or a portal record from `GET /portal`) with a flat app and `reactPortal`.
 * @param p the portal record
 */
export function normalizePortal(p: Rec): Rec {
    const a = appFields(p.app);
    return {
        ...p,
        ...a,
        slug: text(p.slug),
        name: text(p.name) || text(p.slug),
        active: !!p.active,
        isTemplate: !!p.isTemplate,
        isDefaultTemplate: !!p.isDefaultTemplate,
        pageCount: typeof p.pageCount === 'number' ? p.pageCount : 0,
        reactPortal: a.app === REACT_PORTAL_SCOPE,
    };
}

/** `GET /portals` → the wizard's portal list. */
export function normalizePortals(v: unknown): Rec[] {
    return list(v).map(normalizePortal);
}

/**
 * `GET /portal?ref=` → its portal record flattened like the list's (pages, menus and the rest kept as they are).
 * @param v the route's answer: { portal, pages, panels, variants, portalPlacements, layouts, menus }
 */
export function normalizePortalDetail(v: unknown): Rec {
    const d: Rec = v && typeof v === 'object' ? (v as Rec) : {};
    return {
        ...d,
        portal: d.portal && typeof d.portal === 'object' ? normalizePortal(d.portal) : null,
        pages: list(d.pages),
    };
}

/**
 * `GET /themes` → the active themes, app flattened. The real route lists every theme (inactive too) with `app` as an
 * object and `tokens` as `{ light, dark }` or a flat token map.
 */
export function normalizeThemes(v: unknown): Rec[] {
    return list(v)
        .filter((t) => t.active !== false)
        .map((t) => {
            const tokens = t.tokens && typeof t.tokens === 'object' ? t.tokens : {};
            return {
                ...t,
                ...appFields(t.app),
                key: text(t.key),
                name: text(t.name) || text(t.key),
                // The swatch reads tokens.light.primary: a flat token map is its light mode.
                tokens: tokens.light || tokens.dark ? tokens : { light: tokens },
            };
        });
}

/** `GET /components?kind=layout` → layouts the wizard can offer (they need a unique id). */
export function normalizeLayouts(v: unknown): Rec[] {
    return list(v)
        .filter((l) => text(l.uniqueId))
        .map((l) => ({ ...l, uniqueId: text(l.uniqueId), name: text(l.name) || text(l.uniqueId) }));
}

/**
 * `GET /apps?list=authoring` rows, with `kind` and `label` (the instance's, else derived: rpf-core apps.ts) and a
 * `badge` for the Global kinds. `reactPortal` is the server's (by sys_id); a row without it falls back to the kind.
 * @param v the apps list
 * @returns the rows, sorted by label
 */
export function normalizeApps(v: unknown): Rec[] {
    return list(v)
        .map((a) => {
            const row = {
                id: text(a.id),
                scope: text(a.scope),
                name: text(a.name),
                kind: text(a.kind),
                label: text(a.label),
                reactPortal: typeof a.reactPortal === 'boolean' ? a.reactPortal : undefined,
            };
            const kind = appKind(row);
            return {
                ...a,
                id: row.id,
                scope: row.scope,
                name: row.name || row.scope,
                version: text(a.version),
                kind,
                label: appLabel({ ...row, kind }),
                badge: kindBadge(kind),
                reactPortal: typeof a.reactPortal === 'boolean' ? a.reactPortal : kind === 'react-portal',
                current: !!a.current,
                allowed: a.allowed !== false,
                reason: text(a.reason),
            };
        })
        .sort((x, y) => x.label.localeCompare(y.label));
}

/** The preflight answer (status facts + the authoring apps), with its apps normalized. */
export function normalizePreflight(v: unknown): Rec {
    const p: Rec = v && typeof v === 'object' ? (v as Rec) : {};
    const caps: Rec = p.capabilities && typeof p.capabilities === 'object' ? p.capabilities : {};
    return {
        ...p,
        user: text(p.user),
        reactPortal: text(p.reactPortal),
        warning: text(p.warning),
        capabilities: Object.fromEntries(Object.entries(caps).map(([k, on]) => [k, !!on])),
        canCreateSets: !!p.canCreateSets,
        // Component workspaces need React Portal 1.73.0+ (Forge feature `component-workspaces`).
        componentWorkspaces: !!p.componentWorkspaces,
        apps: normalizeApps(p.apps),
    };
}

/** `GET /update-sets?app=` → its in-progress sets (the route answers `{ app, sets }`; an engine may unwrap it). */
export function normalizeUpdateSets(v: unknown): Rec[] {
    const rows = Array.isArray(v) ? v : v && typeof v === 'object' ? (v as Rec).sets : [];
    return list(rows).map((s) => ({
        ...s,
        id: text(s.id),
        name: text(s.name) || text(s.id),
        isDefault: !!s.isDefault,
        // The instance marks sets that can't take writes (Default sets of global applications and plain Global).
        writable: s.writable !== false,
        remembered: !!s.remembered,
        current: !!s.current,
    }));
}

/** `GET /portals/slug-available?slug=` → { slug, available, reason?, takenBy?: { name, active }, suggestion? }. */
export function normalizeSlug(v: unknown): Rec {
    const s: Rec = v && typeof v === 'object' ? (v as Rec) : {};
    const out: Rec = { ...s, available: !!s.available };
    if (s.takenBy && typeof s.takenBy === 'object')
        out.takenBy = { ...s.takenBy, name: text(s.takenBy.name), active: !!s.takenBy.active };
    if (s.suggestion !== undefined) out.suggestion = text(s.suggestion) || undefined;
    return out;
}

/**
 * The dry run's answer with the parts the Review step renders made safe: the app flat-but-nested as the client reads
 * it (`plan.app.name`, `plan.app.scope`), counts as [table, n] pairs, and warnings and local steps as strings.
 */
export function normalizePlan(v: unknown): Rec {
    const r: Rec = v && typeof v === 'object' ? (v as Rec) : {};
    const app: Rec = r.app && typeof r.app === 'object' ? r.app : { scope: text(r.app) };
    const plan: Rec = r.plan && typeof r.plan === 'object' ? r.plan : {};
    return {
        ...r,
        app: {
            ...app,
            id: text(app.id),
            scope: text(app.scope),
            name: text(app.name) || text(app.scope),
            kind: appKind(app),
            label: appLabel(app),
            reactPortal: !!app.reactPortal || text(app.scope) === REACT_PORTAL_SCOPE,
        },
        plan: {
            ...plan,
            summary: text(plan.summary),
            hash: text(plan.hash),
            warnings: (Array.isArray(plan.warnings) ? plan.warnings : []).map(text).filter(Boolean),
        },
        // The dependency on React Portal the app gets (absent for plain Global and React Portal), as one line.
        dependency: plannedDependency(r) ? dependencyLine(plannedDependency(r)!) : '',
        namespace: text(r.namespace),
        counts: (Array.isArray(r.counts) ? r.counts : []).filter(
            (c: unknown) => Array.isArray(c) && typeof c[0] === 'string' && typeof c[1] === 'number'
        ),
        local: (Array.isArray(r.local) ? r.local : []).map(text).filter(Boolean),
        contrast: (Array.isArray(r.contrast) ? r.contrast : []).map(text).filter(Boolean),
    };
}

/** Engines already wrapped, so CreateManager.api() hands out one wrapper per engine. */
const wrapped = new WeakMap<CreateApi, CreateApi>();

/**
 * The create API with every read the wizard renders normalized. Writes (create, pull) pass through: their results
 * reach the client only as the job's log lines and `studioUrl`.
 * @param api the engine (forge-create or mock-create)
 */
/** An application's components (the Component start's picker): uniqueId, name, kind, sorted by uniqueId. */
export function normalizeComponents(v: unknown): Rec[] {
    return list(v)
        .map((c) => ({
            ...c,
            uniqueId: text(c.uniqueId) || text(c.unique_id),
            name: text(c.name) || text(c.uniqueId) || text(c.unique_id),
            kind: text(c.kind) || 'widget',
        }))
        .filter((c) => !!c.uniqueId)
        .sort((a, b) => (a.uniqueId < b.uniqueId ? -1 : a.uniqueId > b.uniqueId ? 1 : 0));
}

export function withStableShapes(api: CreateApi): CreateApi {
    const hit = wrapped.get(api);
    if (hit) return hit;
    const out: CreateApi = {
        ...api,
        preflight: async (profile) => normalizePreflight(await api.preflight(profile)),
        updateSets: async (profile, appId) => normalizeUpdateSets(await api.updateSets(profile, appId)),
        portals: async (profile) => normalizePortals(await api.portals(profile)),
        portal: async (profile, ref) => normalizePortalDetail(await api.portal(profile, ref)),
        themes: async (profile) => normalizeThemes(await api.themes(profile)),
        layouts: async (profile) => normalizeLayouts(await api.layouts(profile)),
        slugAvailable: async (profile, slug) => normalizeSlug(await api.slugAvailable(profile, slug)),
        plan: async (profile, answers, o) => normalizePlan(await api.plan(profile, answers, o)),
        components: async (profile, appId) => normalizeComponents(await api.components(profile, appId)),
    };
    wrapped.set(api, out);
    return out;
}
