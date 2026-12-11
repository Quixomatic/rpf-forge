/**
 * The language hint in the loaded model's own spelling. transcribe.cpp accepts a language only when it equals an entry
 * of the GGUF's `general.languages` byte for byte (Nemotron Streaming 3.5 lists `de-DE` where the catalog says `de`).
 * @param advertised the loaded model's languages
 * @param language the language asked for (`auto` sends no hint)
 * @returns the hint, or undefined for `auto`
 */
export function nativeSpeechLanguage(advertised: readonly string[], language: string): string | undefined {
    if (language === 'auto') return undefined;
    /**
     * A comparable tag.
     * @param value a language code
     */
    const tag = (value: string) => value.toLowerCase().replaceAll('_', '-');
    const wanted = tag(language);
    return (
        advertised.find((entry) => entry === language) ??
        advertised.find((entry) => tag(entry) === wanted) ??
        (wanted.includes('-') ? undefined : advertised.find((entry) => tag(entry).split('-', 1)[0] === wanted)) ??
        language
    );
}
