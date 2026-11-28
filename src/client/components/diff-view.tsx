import { MultiFileDiff } from '@pierre/diffs/react';
import { useIsDark } from '@/lib/ui-state';
import { useDiffPrefs } from '@/lib/diff-prefs';

/** The highlighting language for a path, limited to the languages the build ships. */
function langFor(path: string): string {
    const ext = (path.split('.').pop() || '').toLowerCase();
    const map: Record<string, string> = {
        ts: 'typescript',
        mts: 'typescript',
        cts: 'typescript',
        tsx: 'tsx',
        js: 'javascript',
        mjs: 'javascript',
        cjs: 'javascript',
        jsx: 'jsx',
        json: 'json',
        jsonc: 'jsonc',
        css: 'css',
        html: 'html',
        htm: 'html',
        md: 'markdown',
        yml: 'yaml',
        yaml: 'yaml',
        sh: 'shellscript',
        ps1: 'shellscript',
        diff: 'diff',
        patch: 'diff',
    };
    return map[ext] || 'text';
}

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
    // Only a few languages ship (vite.config.ts DIFF_LANGS); other files diff as plain text.
    const lang = langFor(path);
    return (
        <MultiFileDiff
            oldFile={{
                name: path,
                contents: oldText,
                lang,
                cacheKey: `old:${path}:${oldText.length}:${prefs.ignoreWhitespace ? 1 : 0}`,
            }}
            newFile={{
                name: path,
                contents: newText,
                lang,
                cacheKey: `new:${path}:${newText.length}:${prefs.ignoreWhitespace ? 1 : 0}`,
            }}
            disableWorkerPool
            options={{
                diffStyle: split ? 'split' : 'unified',
                themeType: dark ? 'dark' : 'light',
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
