import { MultiFileDiff } from '@pierre/diffs/react';
import { useIsDark } from '@/lib/ui-state';
import { useDiffPrefs } from '@/lib/diff-prefs';
import { codeThemeName, PREFERRED_HIGHLIGHTER } from '@/lib/syntax-highlighting';

/**
 * One file's diff rendered by `@pierre/diffs` (decision 13, the library the reference app's diff panel uses), unified
 * or split, light or dark, long lines wrapped, whitespace-only changes hidden when Settings › Diffs says so. Loaded lazily with the Diff tab and expanded edit rows, so its
 * highlighter only downloads when a diff is first shown.
 */
export default function DiffView({
    path,
    oldText,
    newText,
    split,
    header = false,
}: {
    path: string;
    oldText: string;
    newText: string;
    split?: boolean;
    header?: boolean;
}) {
    const dark = useIsDark();
    const prefs = useDiffPrefs();
    return (
        <MultiFileDiff
            oldFile={{
                name: path,
                contents: oldText,
                cacheKey: `old:${path}:${oldText.length}:${prefs.ignoreWhitespace ? 1 : 0}`,
            }}
            newFile={{
                name: path,
                contents: newText,
                cacheKey: `new:${path}:${newText.length}:${prefs.ignoreWhitespace ? 1 : 0}`,
            }}
            disableWorkerPool
            options={{
                diffStyle: split ? 'split' : 'unified',
                themeType: dark ? 'dark' : 'light',
                // The shared highlighter setup (lib/syntax-highlighting.ts): one engine per page, Forge's themes.
                theme: codeThemeName(dark),
                preferredHighlighter: PREFERRED_HIGHLIGHTER,
                overflow: 'wrap',
                disableFileHeader: !header,
                diffIndicators: 'bars',
                lineDiffType: 'word',
                hunkSeparators: 'line-info',
                // Settings › Diffs: "Hide whitespace changes".
                parseDiffOptions: { ignoreWhitespace: prefs.ignoreWhitespace },
            }}
        />
    );
}
