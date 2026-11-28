import {
    getResolvedOrResolveTheme,
    getSharedHighlighter,
    registerCustomTheme,
    type DiffsHighlighter,
    type DiffsTheme,
    type HighlighterTypes,
    type SupportedLanguages,
} from '@pierre/diffs';

/**
 * The one syntax highlighter setup every code surface in Forge shares: the File tab's editor, the Diff tab, edit rows
 * and markdown code blocks. `@pierre/diffs` allows a single highlighter type per page (loading a second type throws
 * "Cannot load the X highlighter while Y is in use"), so every Pierre call passes `PREFERRED_HIGHLIGHTER` and every
 * code block asks `getSyntaxHighlighter` instead of creating its own.
 *
 * The type is Pierre's "highlights" engine (WASM lexers bundled with `@pierre/diffs`), the reference app's choice: it
 * tokenizes large files much faster than Shiki's JS regex engine and doesn't backtrack on pathological lines.
 */
export const PREFERRED_HIGHLIGHTER: HighlighterTypes = 'highlights';

/** Forge's light code theme: pierre-light with its syntax colors darkened until they read on light surfaces. */
export const READABLE_LIGHT_THEME = 'forge-light';

/** The code themes per appearance. */
export const DIFF_THEME_NAMES = { light: READABLE_LIGHT_THEME, dark: 'pierre-dark' } as const;

/**
 * The code theme for an appearance.
 * @param dark whether the dark theme is showing
 */
export function codeThemeName(dark: boolean): (typeof DIFF_THEME_NAMES)[keyof typeof DIFF_THEME_NAMES] {
    return dark ? DIFF_THEME_NAMES.dark : DIFF_THEME_NAMES.light;
}

// The darkest light surface code sits on is a changed word on a removed line (about #f8d3d4, relative luminance
// 0.71); text has to keep 4.5:1 against that, so it reads on every lighter surface too.
const DARKEST_LIGHT_SURFACE = 0.69;
const MIN_CONTRAST = 4.5;

/** sRGB channel (0..255) to linear light, for relative luminance. */
function linear(channel: number): number {
    const v = channel / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

/**
 * Darkens a `#rrggbb` (or `#rrggbbaa`) color, keeping its hue, until it has `MIN_CONTRAST` on the darkest light code
 * surface. Other color syntaxes come back unchanged.
 * @param color the theme color
 * @returns the readable color
 */
export function readableOnLight(color: string): string {
    const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color);
    if (!m) return color;
    let rgb = [0, 2, 4].map((i) => parseInt(m[1]!.slice(i, i + 2), 16));
    const contrast = () => {
        const [r, g, b] = rgb.map(linear) as [number, number, number];
        return (DARKEST_LIGHT_SURFACE + 0.05) / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
    };
    if (contrast() >= MIN_CONTRAST) return color;
    // Small multiplicative steps keep the channel ratios (the hue) while lowering lightness.
    while (contrast() < MIN_CONTRAST) rgb = rgb.map((c) => Math.floor(c * 0.95));
    return '#' + rgb.map((c) => c.toString(16).padStart(2, '0')).join('') + (m[2] || '');
}

type ZedTheme = NonNullable<DiffsTheme['zed']>;

/**
 * pierre-light's zed palette with readable syntax colors, under Forge's theme name.
 * @param base pierre-light's palette
 */
function readableLight(base: ZedTheme): ZedTheme {
    const syntax: Record<string, unknown> = {};
    for (const [scope, style] of Object.entries(base.style.syntax ?? {})) {
        if (typeof style === 'string') syntax[scope] = readableOnLight(style);
        else if (style && typeof style === 'object' && 'color' in style && typeof style.color === 'string')
            syntax[scope] = { ...style, color: readableOnLight(style.color) };
        else syntax[scope] = style;
    }
    return { ...base, name: READABLE_LIGHT_THEME, style: { ...base.style, syntax } } as ZedTheme;
}

// Themes resolve on the main thread before the first highlight, so registering at import is enough.
registerCustomTheme(
    READABLE_LIGHT_THEME,
    async () => {
        const base = await getResolvedOrResolveTheme('pierre-light', PREFERRED_HIGHLIGHTER);
        if (!base.zed) throw new Error('pierre-light has no palette for the highlights engine');
        return readableLight(base.zed);
    },
    'zed'
);

const highlighters = new Map<string, Promise<DiffsHighlighter>>();

/**
 * The shared highlighter with a language loaded (both code themes, so switching appearance needs no new one). An
 * unknown language falls back to plain text.
 * @param language a highlighter language id or file extension alias (`tsx`, `json`, `text`, ...)
 * @returns the highlighter, once the language is loaded
 */
export function getSyntaxHighlighter(language: string): Promise<DiffsHighlighter> {
    const cached = highlighters.get(language);
    if (cached) return cached;
    const promise = getSharedHighlighter({
        themes: Object.values(DIFF_THEME_NAMES),
        langs: [language as SupportedLanguages],
        preferredHighlighter: PREFERRED_HIGHLIGHTER,
    }).catch((error) => {
        if (language === 'text') {
            highlighters.delete(language);
            throw error;
        }
        return getSyntaxHighlighter('text');
    });
    highlighters.set(language, promise);
    return promise;
}
