import type { SpeechCustomWords } from '#src/shared/speech.ts';

// Han, Hiragana and Katakana are written without spaces, so a neighbor in one of them still ends a word.
const UNSPACED_SCRIPTS = '\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}';
const LETTER = `[[\\p{L}\\p{M}\\p{N}]--[${UNSPACED_SCRIPTS}]]`;
const WORD_CHARACTER = `[[\\p{L}\\p{M}\\p{N}\\p{Pc}]--[${UNSPACED_SCRIPTS}]]`;
/** A word: letters at both ends, anything but spaces between (so "don't" and "e-mail" are one token). */
const TOKEN = new RegExp(`${LETTER}(?:[^\\s${UNSPACED_SCRIPTS}]*${LETTER})?`, 'gv');
/** How close (0 = identical) a heard phrase must be to a custom word to be replaced by it. */
const MATCH_THRESHOLD = 0.18;

/**
 * The letters and digits of a spelling, lowercased: what fuzzy matching compares.
 * @param value a phrase
 */
const matchKey = (value: string) =>
    [...value]
        .filter((character) => /[\p{L}\p{N}]/u.test(character))
        .join('')
        .toLocaleLowerCase();

/**
 * Whether a key is plain ASCII letters and digits (fuzzy matching handles only those).
 * @param value a key
 */
const isAsciiKey = (value: string) => /^[a-z0-9]+$/i.test(value);

/**
 * The American Soundex code of a word (sounds-alike words share it).
 * @param value letters only
 */
function soundex(value: string): string {
    const upper = value.toUpperCase();
    const first = upper[0] ?? '';
    /**
     * A letter's Soundex digit ('0' for vowels and the ignored letters).
     * @param character an uppercase letter
     */
    const code = (character: string) => {
        if ('BFPV'.includes(character)) return '1';
        if ('CGJKQSXZ'.includes(character)) return '2';
        if ('DT'.includes(character)) return '3';
        if (character === 'L') return '4';
        if ('MN'.includes(character)) return '5';
        if (character === 'R') return '6';
        return '0';
    };
    let previous = code(first);
    let result = first;
    for (const character of upper.slice(1)) {
        const next = code(character);
        if (next !== '0' && next !== previous) result += next;
        previous = next;
    }
    return `${result}000`.slice(0, 4);
}

/**
 * The Levenshtein distance of two strings.
 * @param left one string
 * @param right the other
 */
function editDistance(left: string, right: string): number {
    let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
    for (let i = 0; i < left.length; i += 1) {
        const current = [i + 1];
        for (let j = 0; j < right.length; j += 1)
            current.push(
                Math.min(current[j]! + 1, previous[j + 1]! + 1, previous[j]! + (left[i] === right[j] ? 0 : 1))
            );
        previous = current;
    }
    return previous[right.length]!;
}

/**
 * A replacement in the heard text's case: all capitals stay all capitals, a capitalized word stays capitalized unless
 * the term has its own capitals (iOS, macOS).
 * @param original the heard text
 * @param replacement the custom word
 */
function preserveCase(original: string, replacement: string): string {
    const letters = [...original].filter((character) => /\p{L}/u.test(character));
    if (letters.length > 0 && letters.every((character) => character === character.toUpperCase()))
        return replacement.toUpperCase();
    const firstLetter = [...original].find((character) => /\p{L}/u.test(character));
    if (firstLetter && firstLetter === firstLetter.toUpperCase() && replacement === replacement.toLowerCase()) {
        const [first = '', ...rest] = [...replacement];
        return first.toUpperCase() + rest.join('');
    }
    return replacement;
}

/** A custom word and one of its match keys. */
interface CustomWordKey {
    readonly word: string;
    readonly key: string;
}

/**
 * The match keys of the custom words ("R&D" also matches "R and D").
 * @param words the preferred spellings
 */
function customWordKeys(words: readonly string[]): CustomWordKey[] {
    return words.flatMap((word) => {
        const sources = [word];
        if (word.includes('&')) sources.push(word.replaceAll('&', ' and '));
        const keys = sources.flatMap((source) => {
            const key = matchKey(source);
            // A term that loses its symbols to one letter (C# → c) would claim every standalone letter.
            const lostSymbols = key !== source.replace(/\s+/gu, '').toLocaleLowerCase();
            return key.length < 2 && lostSymbols ? [] : [key];
        });
        return [...new Set(keys)].filter(isAsciiKey).map((key) => ({ word, key }));
    });
}

const POSSESSIVE = /['’]s$/iu;

/**
 * How many inner possessives ("Anna's car") a phrase has.
 * @param value a phrase
 */
const innerPossessives = (value: string) => value.match(/['’]s(?=\s)/giu)?.length ?? 0;

/** A fuzzy match: the custom word, its score (lower is closer) and a possessive suffix to keep. */
interface Match {
    readonly word: string;
    readonly score: number;
    readonly suffix: string;
}

/**
 * The closest custom word to a phrase, under the threshold.
 * @param phrase one to four heard words
 * @param keys the custom words' keys
 */
function bestMatch(phrase: string, keys: readonly CustomWordKey[]): Match | undefined {
    const key = matchKey(phrase);
    const suffix = phrase.match(POSSESSIVE)?.[0] ?? '';
    const stem = suffix ? key.slice(0, -1) : key;
    if (!isAsciiKey(stem) || stem.length > 50) return undefined;
    const inner = innerPossessives(phrase);
    let best: Match | undefined;
    for (const custom of keys) {
        if (inner > 0 && inner > innerPossessives(custom.word)) continue;
        const keepSuffix = suffix !== '' && !POSSESSIVE.test(custom.word);
        const candidate = keepSuffix ? stem : key;
        // Short words match only exactly: "cat" must not become "CAD".
        if (Math.min(candidate.length, custom.key.length) < 4 && candidate !== custom.key) continue;
        const longest = Math.max(candidate.length, custom.key.length);
        if (Math.abs(candidate.length - custom.key.length) > Math.max(longest * 0.25, 2)) continue;
        const distance = editDistance(candidate, custom.key) / longest;
        const phonetic = /^[a-z]+$/i.test(candidate) && /^[a-z]+$/i.test(custom.key);
        // Sounding alike counts for a lot: a third of the spelling distance.
        const score = phonetic && soundex(candidate) === soundex(custom.key) ? distance * 0.3 : distance;
        if (score < MATCH_THRESHOLD && (!best || score < best.score))
            best = { word: custom.word, score, suffix: keepSuffix ? suffix : '' };
    }
    return best;
}

/**
 * A text fixer for custom words: aliases are rewritten to their term exactly (case-insensitive, whole
 * words), and the rest of the text is fuzzy-matched against `words` (Soundex plus edit distance, phrases of up to four
 * words), keeping the heard capitalization.
 * @param words the terms to fuzzy-match (empty when the model took them as vocabulary)
 * @param dictionary the terms with their aliases
 * @returns the corrector
 */
export function makeSpeechTextCorrector(
    words: readonly string[],
    dictionary: SpeechCustomWords = []
): (text: string) => string {
    const keys = customWordKeys(words);
    /**
     * Fuzzy-replaces custom words in a stretch of text.
     * @param text the text
     */
    const apply = (text: string): string => {
        if (keys.length === 0) return text;
        // Punctuation stays where it is; only horizontal whitespace may join words into a phrase.
        const tokens = [...text.matchAll(TOKEN)]
            .filter(([word]) => /^[\p{L}\p{M}\p{N}'’-]+$/u.test(word))
            .map((match) => ({ start: match.index, end: match.index + match[0].length }));
        const output: string[] = [];
        let cursor = 0;
        for (let index = 0; index < tokens.length; ) {
            let best: (Match & { readonly count: number }) | undefined;
            for (let count = Math.min(4, tokens.length - index); count >= 1; count -= 1) {
                const slice = tokens.slice(index, index + count);
                if (
                    slice
                        .slice(0, -1)
                        .some(
                            (token, offset) => !/^[\t\p{Zs}]+$/u.test(text.slice(token.end, slice[offset + 1]!.start))
                        )
                )
                    continue;
                const match = bestMatch(text.slice(slice[0]!.start, slice[count - 1]!.end), keys);
                if (match && (!best || match.score < best.score || (match.score === best.score && count < best.count)))
                    best = { count, ...match };
            }
            if (!best) {
                index += 1;
                continue;
            }
            const first = tokens[index]!;
            const last = tokens[index + best.count - 1]!;
            output.push(
                text.slice(cursor, first.start),
                preserveCase(text.slice(first.start, last.end - best.suffix.length), best.word),
                best.suffix
            );
            cursor = last.end;
            index += best.count;
        }
        output.push(text.slice(cursor));
        return output.join('');
    };
    /**
     * Escapes a string for a regular expression.
     * @param value the text
     */
    const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Longest spellings first, so "React Portal Forge" wins over "React".
    const spellings = dictionary
        .flatMap(({ term, aliases }) => [term, ...aliases].map((spelling) => ({ spelling, term })))
        .sort((left, right) => right.spelling.length - left.spelling.length);
    if (spellings.length === 0) return apply;
    const lookup = new Map(spellings.map(({ spelling, term }) => [spelling.toLocaleLowerCase(), term]));
    const pattern = new RegExp(
        `(?<!${WORD_CHARACTER})(?:${spellings.map(({ spelling }) => escapePattern(spelling)).join('|')})(?!${WORD_CHARACTER})`,
        'giv'
    );
    return (text: string) => {
        let output = '';
        let cursor = 0;
        for (const match of text.matchAll(pattern)) {
            output += apply(text.slice(cursor, match.index));
            output += lookup.get(match[0].toLocaleLowerCase()) ?? match[0];
            cursor = match.index + match[0].length;
        }
        return output + apply(text.slice(cursor));
    };
}

/**
 * Collapses a spelling's whitespace.
 * @param word a spelling
 */
const normalizeWord = (word: string) => word.replace(/\s+/g, ' ').trim();

/**
 * Cleans a custom word list: trimmed spellings of 1 to 50 characters, each spelling once (case-insensitive), at most
 * 8 aliases per term and 100 terms.
 * @param words the list as given
 */
export function normalizeSpeechCustomWords(words: SpeechCustomWords): SpeechCustomWords {
    const seen = new Set<string>();
    return words
        .flatMap(({ term, aliases }) => {
            const preferred = normalizeWord(term);
            const key = preferred.toLocaleLowerCase();
            if (!preferred || preferred.length > 50 || seen.has(key)) return [];
            seen.add(key);
            const normalizedAliases = aliases.flatMap((alias) => {
                const value = normalizeWord(alias);
                const aliasKey = value.toLocaleLowerCase();
                if (!value || value.length > 50 || seen.has(aliasKey)) return [];
                seen.add(aliasKey);
                return [value];
            });
            return [{ term: preferred, aliases: normalizedAliases.slice(0, 8) }];
        })
        .slice(0, 100);
}
