/**
 * The new-project wizard's defaults and labels, kept pure so the tests can run them without a browser: which
 * application and update set it preselects, how it names the plan's counts and the template choices.
 */

/** An application as the wizard lists it (the wizard goes by `id`: a global application's scope is `global`). */
export interface PickApp {
    id?: string;
    scope: string;
    kind?: string;
    reactPortal?: boolean;
    current?: boolean;
}

/** An in-progress update set as the wizard lists it. */
export interface PickSet {
    id: string;
    name: string;
    isDefault?: boolean;
    /** false: the instance refuses writes into it (a Default set of a global application or plain Global). */
    writable?: boolean;
    remembered?: boolean;
    /** `YYYY-MM-DD HH:MM:SS` (the instance's sys_created_on), '' when unknown. */
    createdOn?: string;
}

/** A template portal as the wizard lists it. */
export interface PickTemplate {
    slug: string;
    name: string;
    pageCount: number;
    isDefaultTemplate?: boolean;
}

/** Where the last application picked in the wizard is remembered (this browser only). */
const LAST_APP_KEY = 'forge.wizard.lastApp';

/** The application last picked in the wizard ('' when none or no storage). */
export function lastApp(): string {
    try {
        return globalThis.localStorage?.getItem(LAST_APP_KEY) || '';
    } catch {
        return '';
    }
}

/**
 * Remembers the application a project was created in, for the next wizard.
 * @param ref the app's sys_id (older wizards stored its scope name; both still match)
 */
export function rememberApp(ref: string): void {
    try {
        globalThis.localStorage?.setItem(LAST_APP_KEY, ref);
    } catch {
        // No storage (private mode): the next wizard falls back to the instance's current app.
    }
}

/**
 * An application by a reference: its sys_id, else a scope name exactly one listed app holds (`global` is never one:
 * every global application shares it).
 * @param apps the authoring apps
 * @param ref a sys_id or a scope name ('' = none)
 * @returns the app, or undefined
 */
export function appByRef(apps: PickApp[], ref: string): PickApp | undefined {
    if (!ref) return undefined;
    const byId = apps.find((a) => a.id === ref);
    if (byId) return byId;
    const byScope = ref === 'global' ? [] : apps.filter((a) => a.scope === ref);
    return byScope.length === 1 ? byScope[0] : undefined;
}

/**
 * The application the wizard preselects: the open project's app, else the instance's current app (React Portal itself
 * only when nothing else applies: its records belong to React Portal), else the one last picked here, else the first
 * that isn't React Portal. Never just the first alphabetical while a better guess exists.
 * @param apps the authoring apps
 * @param projectApp the open project's app: its sys_id, or an older project's scope ('' when none)
 * @param last the app last picked in the wizard: sys_id or an older wizard's scope ('' when none)
 */
export function pickApp(apps: PickApp[], projectApp: string, last: string): PickApp | undefined {
    const by = (ref: string) => appByRef(apps, ref);
    return (
        by(projectApp) ||
        apps.find((a) => a.current && !a.reactPortal) ||
        by(last) ||
        apps.find((a) => !a.reactPortal) ||
        apps[0]
    );
}

/**
 * The update sets the wizard offers for an app: every in-progress set, except Default sets of a global application or
 * plain Global (they have no Default of their own, and Global Default is refused) and sets marked not writable.
 * @param sets the app's in-progress sets
 * @param kind the app's kind
 * @returns the sets to offer
 */
export function offeredSets(sets: PickSet[], kind: string | undefined): PickSet[] {
    const global = kind === 'global-app' || kind === 'global';
    return sets.filter((s) => s.writable !== false && !(global && s.isDefault));
}

/**
 * The update set the wizard preselects: the set named like the new set the user typed earlier (it was just created),
 * the one the user's picker remembers, the newest named set (a set made for this work beats the platform's catch-all
 * "Default"), then the default, then the first. Pass only offered sets (offeredSets): a global application's list
 * then holds no Default to fall back to.
 * @param sets the app's in-progress sets
 * @param typedName the "A new set" name in the draft ('' when none)
 */
export function pickSet(sets: PickSet[], typedName: string): PickSet | undefined {
    const name = typedName.trim();
    const named = sets.filter((s) => !s.isDefault);
    const newest = named.slice().sort((a, b) => String(b.createdOn || '').localeCompare(String(a.createdOn || '')))[0];
    return (
        (name ? sets.find((s) => s.name === name) : undefined) ||
        sets.find((s) => s.remembered) ||
        newest ||
        sets.find((s) => s.isDefault) ||
        sets[0]
    );
}

/**
 * "7 pages", "15 menu items", "1 theme": a plan count with its table name in words.
 * @param n the count
 * @param table the short table name (`menu_item`)
 */
export function countLabel(n: number, table: string): string {
    const words = String(table || '').replace(/_/g, ' ');
    if (n === 1) return `${n} ${words}`;
    const plural = /[^aeiou]y$/.test(words)
        ? words.slice(0, -1) + 'ies'
        : /(s|x|ch|sh)$/.test(words)
          ? words + 'es'
          : words + 's';
    return `${n} ${plural}`;
}

/**
 * The template choices: the instance's default template once (as the '' choice, which the instance resolves itself),
 * then the other templates. Two entries both reading "default" confused the choice.
 * @param templates the template portals
 */
export function templateOptions(templates: PickTemplate[]): { value: string; label: string }[] {
    const pages = (t: PickTemplate) => `${t.pageCount} page${t.pageCount === 1 ? '' : 's'}`;
    const def = templates.find((t) => t.isDefaultTemplate);
    return [
        { value: '', label: def ? `${def.name} · ${pages(def)} (default)` : 'The default template' },
        ...templates.filter((t) => t !== def).map((t) => ({ value: t.slug, label: `${t.name} · ${pages(t)}` })),
    ];
}
