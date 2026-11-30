/**
 * The composer's inline triggers (the reference app's composer logic): `@` for files, `$` for skills and `/` for
 * commands, detected in the word under the caret; and the tokens a prompt keeps as plain text but the editor draws
 * as chips: file links `[name](path)` (what picking a file inserts), bare `@path` mentions, and `$skill` names.
 *
 * The prompt stays plain text all the way to the agent, so a chip is only a view of its source text.
 */
import { skillMentionPattern } from '../../shared/skill-mentions';

export type TriggerKind = 'path' | 'skill' | 'slash-command';

/** The open trigger: its kind, the query typed after the sign, and the source range it replaces. */
export interface Trigger {
    kind: TriggerKind;
    query: string;
    rangeStart: number;
    rangeEnd: number;
}

/** A piece of a prompt: text, or a token drawn as a chip. */
export type Segment =
    | { type: 'text'; text: string }
    | { type: 'mention'; path: string; source: string }
    | { type: 'skill'; name: string; source: string }
    /** `@ref:<id>`: a design reference (references/<id>), sent with a context envelope. */
    | { type: 'reference'; id: string; source: string };

const isSpace = (c: string | undefined) => !!c && /\s/.test(c);

/**
 * Whether the word holding the caret is a path (a second slash or backslash anywhere in it), so `/src/a.ts` never
 * opens the command menu.
 */
function isPathWord(text: string, start: number, cursor: number): boolean {
    let end = cursor;
    while (end < text.length && !isSpace(text[end])) end++;
    return /[/\\]/.test(text.slice(start + 1, end));
}

/**
 * Whether what follows a currency sign is an amount (`$5`, `€9.99`, `$10k`, `$1_000`, `$2e6`), so it isn't offered as
 * a skill. Punctuation that ends a sentence or a parenthesis after the amount (`$10k.`, `($5)`) is allowed.
 * @param query the text after the sign
 */
export function isCurrencyAmount(query: string): boolean {
    const amount = query.replace(/[.,;:!?)]+$/, '');
    return /^\.?\d[\d,._]*(?:[kmbt]|e\d+)?$/i.test(amount);
}

/**
 * The trigger at the caret: the word from the last whitespace up to the caret, when it starts with `/`, a currency
 * sign or `@`.
 * @param text the prompt source
 * @param cursor the caret's source offset
 * @returns the trigger, or null
 */
export function detectTrigger(text: string, cursor: number): Trigger | null {
    const at = Math.max(0, Math.min(text.length, Math.floor(cursor)));
    let i = at - 1;
    while (i >= 0 && !isSpace(text[i])) i--;
    const start = i + 1;
    const word = text.slice(start, at);
    if (word.startsWith('/')) {
        if (isPathWord(text, start, at)) return null;
        return { kind: 'slash-command', query: word.slice(1), rangeStart: start, rangeEnd: at };
    }
    const sign = /^\p{Sc}/u.exec(word);
    if (sign) {
        const query = word.slice(sign[0].length);
        if (isCurrencyAmount(query)) return null;
        return { kind: 'skill', query, rangeStart: start, rangeEnd: at };
    }
    if (word.startsWith('@')) return { kind: 'path', query: word.slice(1), rangeStart: start, rangeEnd: at };
    return null;
}

/** Same trigger: kind and start (the query may have grown). */
export function sameTrigger(a: Trigger | null, b: Trigger | null): boolean {
    return !!a && !!b && a.kind === b.kind && a.rangeStart === b.rangeStart;
}

/** The last path segment. */
export function basename(path: string): string {
    const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    return i >= 0 ? path.slice(i + 1) : path;
}

/** Brackets in a label become numeric entities: `\[` would read as TeX display math to some renderers. */
const LABEL_ENTITIES: Record<string, string> = { '[': '&#91;', ']': '&#93;' };

/**
 * Escapes a file name for a Markdown link label: brackets as entities, and backslashes, `&`, emphasis marks and
 * tildes with a backslash so the name shows literally.
 * @param label the file name
 */
function escapeLabel(label: string): string {
    return label.replace(/[[\]\\&*_~]/g, (ch) => LABEL_ENTITIES[ch] ?? `\\${ch}`);
}

/**
 * Percent-encodes a path for a Markdown link destination. encodeURI leaves `( ) & # ?` alone (they are legal in a
 * URL), but in a link destination they would end it early or change its meaning, so they are encoded too.
 * @param path the path
 */
function encodeDestination(path: string): string {
    const percent = (ch: string) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;
    return encodeURI(path).replace(/[()&#?\\]/g, percent);
}

/**
 * The text picking a file inserts: a markdown link whose label is the file name, `[Card.tsx](src/Card.tsx)`. Models
 * read it as a path reference; relative paths that look like a URI scheme get `./`.
 * @param path the project-relative path
 */
export function serializeFileLink(path: string): string {
    const dest = encodeDestination(path);
    const needsDot = /^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path);
    return `[${escapeLabel(basename(path))}](${needsDot ? `./${dest}` : dest})`;
}

// A token must be followed by whitespace (or, for the end-of-prompt variants, the end) to become a chip, so typing
// `$skil` or `@src/Ca` doesn't chip half a word.
const FILE_LINK = /(^|\s)\[((?:\\.|&#9[13];|&(?!#9[13];)|[^[\]\\&]){0,512})\]\(([^)\s]+)\)(?=\s|$)/g;
const REF_MENTION = /(^|\s)@ref:([a-z0-9][a-z0-9-]{0,63})(?=\s)/g;
const AT_MENTION = /(^|\s)@(?:"((?:\\.|[^"\\])*)"|([^\s@"]+))(?=\s)/g;
const SKILL = skillMentionPattern(false);
// npm scopes (`@types/node`) and decorators (`@Component(`) are not files.
const SCOPED_PACKAGE = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?:\/[^\s@"]+)*$/;
const DECORATOR = /^[\p{ID_Start}_$][\p{ID_Continue}.$]*\(/u;

interface Token {
    start: number;
    end: number;
    seg: Exclude<Segment, { type: 'text' }>;
}

/**
 * The chip tokens of a prompt, in order and without overlaps.
 * @param text the prompt source
 * @param skillNames the skills that exist (a `$word` chips only when it names one; all when undefined)
 */
export function collectTokens(text: string, skillNames?: ReadonlySet<string>): Token[] {
    const out: Token[] = [];
    for (const m of text.matchAll(FILE_LINK)) {
        const pre = m[1] || '';
        const label = (m[2] || '').replace(/\\(.)|&#9(1|3);/g, (_x, esc?: string, code?: string) =>
            esc !== undefined ? esc : code === '1' ? '[' : ']'
        );
        let path = m[3] || '';
        try {
            path = decodeURIComponent(path);
        } catch {
            // keep it encoded
        }
        const external = /^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path);
        // Drop only the `./` serializeFileLink adds (before a scheme-like name), not one the author wrote.
        if (path.startsWith('./') && /^[a-z][a-z\d+.-]*:/i.test(path.slice(2))) path = path.slice(2);
        // Only links whose label is the file name are file chips; URLs and other links stay text.
        if (!path || external || (m[3] || '').startsWith('//') || label !== basename(path)) continue;
        const start = (m.index ?? 0) + pre.length;
        const end = (m.index ?? 0) + m[0].length;
        out.push({ start, end, seg: { type: 'mention', path, source: text.slice(start, end) } });
    }
    // `@ref:<id>` first: it would otherwise read as a mention of a file named "ref:<id>".
    for (const m of text.matchAll(REF_MENTION)) {
        const start = (m.index ?? 0) + (m[1]?.length ?? 0);
        const end = (m.index ?? 0) + m[0].length;
        out.push({ start, end, seg: { type: 'reference', id: m[2]!, source: text.slice(start, end) } });
    }
    for (const m of text.matchAll(AT_MENTION)) {
        const pre = m[1] || '';
        const quoted = m[2];
        const path = quoted !== undefined ? quoted.replace(/\\(["\\])/g, '$1') : m[3] || '';
        if (!path || (quoted === undefined && (SCOPED_PACKAGE.test(path) || DECORATOR.test(path)))) continue;
        const start = (m.index ?? 0) + pre.length;
        const end = (m.index ?? 0) + m[0].length;
        out.push({ start, end, seg: { type: 'mention', path, source: text.slice(start, end) } });
    }
    for (const m of text.matchAll(SKILL)) {
        const name = m[2] || '';
        if (skillNames && !skillNames.has(name)) continue;
        const start = (m.index ?? 0) + (m[1]?.length ?? 0);
        const end = (m.index ?? 0) + m[0].length;
        out.push({ start, end, seg: { type: 'skill', name, source: text.slice(start, end) } });
    }
    out.sort((a, b) => a.start - b.start);
    const clean: Token[] = [];
    let last = -1;
    for (const t of out) {
        if (t.start < last) continue;
        clean.push(t);
        last = t.end;
    }
    return clean;
}

/**
 * A prompt as text and chip segments.
 * @param text the prompt source
 * @param skillNames the skills that exist (see collectTokens)
 */
export function splitSegments(text: string, skillNames?: ReadonlySet<string>): Segment[] {
    const segs: Segment[] = [];
    let at = 0;
    for (const t of collectTokens(text, skillNames)) {
        if (t.start > at) segs.push({ type: 'text', text: text.slice(at, t.start) });
        segs.push(t.seg);
        at = t.end;
    }
    if (at < text.length) segs.push({ type: 'text', text: text.slice(at) });
    return segs;
}

/**
 * Replaces a source range; a replacement ending in a space swallows one space already after the range, so picking
 * an item before existing text doesn't leave two.
 * @returns the new text and the caret after the replacement
 */
export function replaceRange(
    text: string,
    start: number,
    end: number,
    replacement: string
): { text: string; cursor: number } {
    const s = Math.max(0, Math.min(text.length, start));
    let e = Math.max(s, Math.min(text.length, end));
    if (replacement.endsWith(' ') && text[e] === ' ') e++;
    return { text: text.slice(0, s) + replacement + text.slice(e), cursor: s + replacement.length };
}

/* ---------------- Search ranking ---------------- */

/** How close a subsequence match is: lower is better (position, gaps, span and length), null when it isn't one. */
function subsequenceScore(value: string, query: string): number | null {
    if (!query) return 0;
    let qi = 0;
    let first = -1;
    let prev = -1;
    let gaps = 0;
    for (let i = 0; i < value.length; i++) {
        if (value[i] !== query[qi]) continue;
        if (first === -1) first = i;
        if (prev !== -1) gaps += i - prev - 1;
        prev = i;
        qi++;
        if (qi === query.length) {
            const span = i - first + 1 - query.length;
            return first * 2 + gaps * 3 + span + Math.min(64, value.length - query.length);
        }
    }
    return null;
}

/**
 * Scores a query against one value, in tiers: exact, prefix, word boundary, substring, then fuzzy subsequence. Each
 * tier has its base so a caller can rank one field over another; lower is better.
 * @param value the lowercased value
 * @param query the lowercased, trimmed query
 */
export function scoreMatch(
    value: string,
    query: string,
    bases: { exact: number; prefix?: number; boundary?: number; includes?: number; fuzzy?: number },
    markers: readonly string[] = [' ', '-', '_', '/']
): number | null {
    if (!value || !query) return null;
    const lengthPenalty = Math.min(64, Math.max(0, value.length - query.length));
    if (value === query) return bases.exact;
    if (bases.prefix !== undefined && value.startsWith(query)) return bases.prefix + lengthPenalty;
    if (bases.boundary !== undefined) {
        let best: number | null = null;
        for (const m of markers) {
            const i = value.indexOf(m + query);
            if (i !== -1 && (best === null || i + m.length < best)) best = i + m.length;
        }
        if (best !== null) return bases.boundary + best * 2 + lengthPenalty;
    }
    if (bases.includes !== undefined) {
        const i = value.indexOf(query);
        if (i !== -1) return bases.includes + i * 2 + lengthPenalty;
    }
    if (bases.fuzzy !== undefined) {
        const f = subsequenceScore(value, query);
        if (f !== null) return bases.fuzzy + f;
    }
    return null;
}

/**
 * Ranks items by their best field score (ties by a stable key), dropping those that match nothing.
 * @param items the candidates
 * @param query the raw query (trimmed and lowercased here)
 * @param score the item's score for a normalized query, or null
 * @param key the tie-breaker
 */
export function rankItems<T>(
    items: readonly T[],
    query: string,
    score: (item: T, q: string) => number | null,
    key: (item: T) => string
): T[] {
    const q = query.trim().toLowerCase();
    if (!q) return [...items];
    const ranked: { item: T; score: number; key: string }[] = [];
    for (const item of items) {
        const s = score(item, q);
        if (s !== null) ranked.push({ item, score: s, key: key(item) });
    }
    ranked.sort((a, b) => a.score - b.score || a.key.localeCompare(b.key));
    return ranked.map((r) => r.item);
}

/** A skill as the `$` menu ranks it: name first, then its description. */
export function scoreSkill(skill: { name: string; description: string; source: string }, q: string): number | null {
    const scores = [
        scoreMatch(skill.name.toLowerCase(), q, { exact: 0, prefix: 2, boundary: 4, includes: 6, fuzzy: 100 }, [
            '-',
            '_',
            '/',
        ]),
        scoreMatch(skill.description.toLowerCase(), q, { exact: 30, prefix: 32, boundary: 34, includes: 36 }),
        scoreMatch(skill.source.toLowerCase(), q, { exact: 40, prefix: 42 }),
    ].filter((s): s is number => s !== null);
    return scores.length ? Math.min(...scores) : null;
}

/** A command as the `/` menu ranks it: the name first (fuzzy), then its description. */
export function scoreCommand(cmd: { name: string; description: string }, q: string): number | null {
    const query = q.replace(/^\/+/, '');
    if (!query) return 0;
    const scores = [
        scoreMatch(cmd.name.toLowerCase(), query, { exact: 0, prefix: 2, boundary: 4, includes: 6, fuzzy: 100 }, [
            '-',
            '_',
            '/',
            ':',
        ]),
        scoreMatch(cmd.description.toLowerCase(), query, { exact: 20, prefix: 22, boundary: 24, includes: 26 }),
    ].filter((s): s is number => s !== null);
    return scores.length ? Math.min(...scores) : null;
}

/* ---------------- Review comments in a sent prompt ---------------- */

/** A piece of a sent prompt: text, or a file comment block (drawn as the review-comment chip). */
export type PromptPart =
    | { type: 'text'; text: string }
    | { type: 'review'; filePath: string; rangeLabel: string; comment: string };

/** Reads `name="value"` attributes (entities the serializer wrote decoded back). */
function attributes(raw: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const m of raw.matchAll(/([a-zA-Z][\w-]*)="([^"]*)"/g)) {
        out[m[1]!] = m[2]!
            .replace(/&quot;/g, '"')
            .replace(/&lt;/g, '<')
            .replace(/&amp;/g, '&');
    }
    return out;
}

/**
 * Splits the file comment blocks (`<review_comment …>` with the comment and a fenced copy of the lines) out of a
 * sent prompt. A closing tag inside the fence doesn't end the block: the fence is tracked as the reference app does.
 * @param text the prompt as sent
 * @returns text and review parts in order; blank text between two comments is dropped so their chips sit in a row
 */
export function splitReviewComments(text: string): PromptPart[] {
    const parts: PromptPart[] = [];
    const open = /<review_comment\b([^>]*)>/g;
    let consumed = 0;
    for (let m = open.exec(text); m; m = open.exec(text)) {
        const bodyStart = open.lastIndex;
        const bounds = /^(`{3,})([^\n]*)$|<\/review_comment>/gm;
        bounds.lastIndex = bodyStart;
        let fence = 0;
        let end = -1;
        for (let b = bounds.exec(text); b; b = bounds.exec(text)) {
            if (b[1]) {
                if (fence === 0) fence = b[1].length;
                else if (b[1].length >= fence && !b[2]?.trim()) fence = 0;
            } else if (fence === 0) {
                end = b.index;
                bounds.lastIndex = b.index + b[0].length;
                break;
            }
        }
        if (end < 0) break;
        const a = attributes(m[1] || '');
        const body = text.slice(bodyStart, end);
        // The comment is the text before the fenced lines.
        const comment = body
            .replace(/^\n/, '')
            .split(/^`{3,}/m)[0]!
            .trim();
        const before = text.slice(consumed, m.index);
        const last = parts[parts.length - 1];
        if (!(last?.type === 'review' && !before.trim())) parts.push({ type: 'text', text: before });
        parts.push({ type: 'review', filePath: a.filePath || '', rangeLabel: a.rangeLabel || '', comment });
        consumed = bounds.lastIndex;
        open.lastIndex = consumed;
    }
    const rest = text.slice(consumed);
    if (rest && !(parts[parts.length - 1]?.type === 'review' && !rest.trim())) parts.push({ type: 'text', text: rest });
    // Blank lines just before the first chip only push it down a line.
    return parts
        .map((p, i) =>
            p.type === 'text' && parts[i + 1]?.type === 'review' ? { ...p, text: p.text.replace(/\s+$/, '\n') } : p
        )
        .filter((p) => p.type !== 'text' || p.text !== '' || parts.length === 1);
}
