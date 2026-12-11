/**
 * Settings search (the reference app's settings search): an index of the rows inside each section, ranked the way the
 * reference ranks them, so "/" + a few letters jumps to a row, not just a section. A result opens its section,
 * scrolls the row to the middle, focuses it and pulses its outline twice.
 */

/** One searchable setting: a row (with `target`), or a section as a whole. */
export interface SettingsSearchItem {
    id: string;
    title: string;
    /** The section id (`?settings=<section>`). */
    section: string;
    /** The row's element id in the section (settingTargetId of its title); none jumps to the section top. */
    target?: string;
    /** Other words people search with. */
    terms?: string;
}

/**
 * The element id a settings row gets from its title, so the index and the rows agree without a list of ids.
 * @param title the row's title
 */
export function settingTargetId(title: string): string {
    return `setting-${title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')}`;
}

/** A row item whose target is its title's id. */
const row = (section: string, title: string, terms?: string): SettingsSearchItem => ({
    id: `${section}:${title}`,
    title,
    section,
    target: settingTargetId(title),
    terms,
});

/** A section item (no row to jump to: its rows depend on a selection, such as one provider or project). */
const sectionItem = (section: string, title: string, terms?: string): SettingsSearchItem => ({
    id: `${section}:${title}`,
    title,
    section,
    terms,
});

/** The index, in section order (ties keep this order). */
export const SETTINGS_SEARCH_ITEMS: SettingsSearchItem[] = [
    row('general', 'rpf home', 'RPFORGE_HOME folder data profiles keys chats location'),
    row('general', 'Key store', 'encryption credentials keychain secrets'),
    row('general', 'Version', 'rpf version'),
    row('general', 'Follow-up behavior', 'queue steer follow-ups while running interrupt send message'),
    row('general', 'Check for upstream changes', 'behind instance git pull fetch interval minutes sync refresh'),
    row('general', 'Auto-show floating preview', 'agent browser mini player floating preview follow cursor'),
    row('appearance', 'Theme', 'dark light system mode color scheme'),
    row('voice', 'Voice input (on this computer)', 'dictation dictate microphone mic speech to text transcribe'),
    sectionItem('voice', 'Voice pack', 'remove voice pack delete models download speech'),
    sectionItem('voice', 'Microphone', 'mic input device order'),
    sectionItem('voice', 'Dictation shortcut', 'hold toggle push to talk key'),
    sectionItem('voice', 'Speech models', 'parakeet whisper moonshine model download hugging face license'),
    sectionItem('voice', 'Your dictionary', 'custom words vocabulary aliases spelling'),
    sectionItem('providers', 'Add provider', 'connect api key anthropic openai google z.ai glm claude subscription'),
    sectionItem('providers', 'API key', 'key token secret provider'),
    sectionItem('providers', 'Models', 'model list favorite custom refresh reasoning'),
    sectionItem('providers', 'Claude sign-in', 'claude subscription login binary path CLAUDE_CONFIG_DIR'),
    sectionItem('usage', 'Usage and spend', 'cost tokens price money chats models'),
    sectionItem('instances', 'Instances', 'servicenow profile sign in credentials instance url oauth'),
    row('projects', 'Projects folder', 'new projects location default folder'),
    sectionItem('projects', 'Remove project', 'delete forget project'),
    row('doctor', 'Check this computer and an instance', 'doctor diagnose health fix problems'),
    sectionItem('skills', 'Skills', 'claude skills install update react portal'),
    sectionItem('keybindings', 'Keyboard shortcuts', 'keybindings hotkeys keys'),
    row('diffs', 'Diff layout', 'split unified side by side'),
    row('diffs', 'Hide whitespace changes', 'whitespace spaces ignore'),
    row('diffs', 'Diff colors', 'red green blue orange colorblind'),
    row('about', 'Welcome page', 'onboarding first run'),
    row('about', 'Open-source licenses', 'legal notices'),
    sectionItem('about', 'Check for updates', 'update upgrade new version'),
    sectionItem('licenses', 'Third-party notices', 'licenses legal open source'),
];

/** Lowercase, accents folded, punctuation as spaces, single spaces. */
function normalize(text: string): string {
    return text
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

/** How well a title matches: exact 5, prefix 4, substring 3, every word 2, else 0. */
function titleRank(title: string, query: string, tokens: string[]): number {
    if (title === query) return 5;
    if (title.startsWith(query)) return 4;
    if (title.includes(query)) return 3;
    return tokens.every((t) => title.includes(t)) ? 2 : 0;
}

/**
 * The items matching a query: every word must appear in the title, the section label or the search terms; titles
 * that match rank first, then the index order.
 * @param query what was typed
 * @param sectionLabels the section labels by id (searchable too, as in the reference)
 * @param items the index
 */
export function searchSettings(
    query: string,
    sectionLabels: Record<string, string>,
    items: SettingsSearchItem[] = SETTINGS_SEARCH_ITEMS
): SettingsSearchItem[] {
    const q = normalize(query);
    if (!q) return [];
    const tokens = q.split(' ');
    return items
        .flatMap((item, index) => {
            const title = normalize(item.title);
            const fields = [title, normalize(sectionLabels[item.section] || ''), normalize(item.terms || '')];
            if (!tokens.every((t) => fields.some((f) => f.includes(t)))) return [];
            const rank = Math.max(titleRank(title, q, tokens), fields.some((f) => f.includes(q)) ? 1 : 0);
            return [{ item, index, rank }];
        })
        .sort((a, b) => b.rank - a.rank || a.index - b.index)
        .map((r) => r.item);
}

/**
 * Scrolls a settings row to the middle of the page, focuses it and pulses it (the reference app's destination
 * indicator; reduced motion keeps only the focus outline).
 * @param target the row's element id
 * @returns false when the row isn't on the page
 */
export function revealSetting(target: string): boolean {
    const el = document.getElementById(target);
    if (!el) return false;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
    if (!el.hasAttribute('tabindex')) el.tabIndex = -1;
    el.focus({ preventScroll: true });
    el.classList.remove('settings-search-target-pulse');
    if (reduced) return true;
    // Restart the animation when the same row is picked twice.
    void el.offsetWidth;
    el.classList.add('settings-search-target-pulse');
    el.addEventListener('blur', () => el.classList.remove('settings-search-target-pulse'), { once: true });
    return true;
}
