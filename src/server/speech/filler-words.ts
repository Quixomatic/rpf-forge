/** Hesitation sounds removed in every language. */
const UNIVERSAL_FILLER_WORDS = [
    'uh',
    'uhm',
    'umm',
    'uhh',
    'uhhh',
    'ehh',
    'ehm',
    'ahm',
    'hmm',
    'hm',
    'mmm',
    'хм',
    'ммм',
] as const;

/** Hesitation sounds that are words elsewhere, removed only in their language. */
const LANGUAGE_FILLER_WORDS: Readonly<Record<string, readonly string[]>> = {
    en: ['um', 'ah', 'eh'],
    de: ['äh', 'ähm'],
    fr: ['euh'],
};

/**
 * Escapes a string for a regular expression.
 * @param value the text
 */
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Removes filler words from a transcript (the Voice setting "Remove filler words", on by default), with a following
 * comma or period, then tidies the spaces they leave.
 * @param text the transcript
 * @param language its language, when known
 * @returns the cleaned text
 */
export function removeSpeechFillerWords(text: string, language?: string): string {
    const baseLanguage = language?.split(/[-_]/, 1)[0]?.toLowerCase();
    const words = [...UNIVERSAL_FILLER_WORDS, ...(baseLanguage ? (LANGUAGE_FILLER_WORDS[baseLanguage] ?? []) : [])];
    const pattern = new RegExp(
        `(?<![\\p{L}\\p{N}_])(?:${words.map(escapeRegex).join('|')})(?![\\p{L}\\p{N}_])[,.]?`,
        'giu'
    );
    return text
        .replace(pattern, '')
        .replace(/[^\S\r\n]{2,}/g, ' ')
        .replace(/[^\S\r\n]*([\r\n])[^\S\r\n]*/g, '$1')
        .trim();
}
