/**
 * The `$name` skill mention, shared by the composer (which draws it as a chip) and the server (which loads the skills
 * a prompt names), so both read the same text the same way.
 */

/**
 * Builds the skill mention pattern. Group 1 is the whitespace (or start of text) before the sign, group 2 the name.
 * Any currency sign works as the sign. A name is ASCII letters, digits, `_`, `-` and `:`, starts with a letter or digit
 * and holds at least one letter; something that reads as an amount (`$5`, `$1_000`, `$10k`, `$2e6`) is refused before
 * a name is tried.
 * @param atEnd whether a name may end the text: the server reads finished prompts, while the composer only chips a
 *   name once whitespace follows it, so a half-typed name doesn't turn into a chip
 * @returns a global regular expression (use with matchAll)
 */
export function skillMentionPattern(atEnd: boolean): RegExp {
    // Spelled out per case instead of the i flag: with u, i would also admit letters such as ſ that fold to ASCII.
    const letter = 'A-Za-z';
    const nameChar = `${letter}0-9_:-`;
    const amount = String.raw`[0-9][0-9_]*(?:[KMBTkmbt]|[Ee][0-9]+)?(?:\s|$)`;
    const name = `(?=[${nameChar}]*[${letter}])([${letter}0-9][${nameChar}]*)`;
    const after = atEnd ? String.raw`(?=\s|$)` : String.raw`(?=\s)`;
    return new RegExp(String.raw`(^|\s)\p{Sc}(?!${amount})${name}${after}`, 'gu');
}
