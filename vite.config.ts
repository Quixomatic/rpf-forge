import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * The Forge client build: src/client → dist/app (rpf-forge's dist/app, served by `rpf forge`).
 * Source maps stay off in the shipped build (they'd repeat every library's source).
 */

/**
 * A package's folder, found the way Node looks for it: node_modules in `from`, then in each parent folder. With
 * pnpm's isolated layout a package's own dependencies sit next to its real folder, so a transitive package is found
 * from its parent's real path. Used for files a package's exports map doesn't expose.
 * @param name the package name
 * @param from where the lookup starts (default: this package)
 * @returns its folder
 */
function packageDir(name: string, from: string = import.meta.dirname): string {
    for (let d = from; ; d = dirname(d)) {
        if (existsSync(join(d, 'node_modules', name, 'package.json'))) return join(d, 'node_modules', name);
        if (dirname(d) === d) throw new Error(`vite.config: package ${name} not found`);
    }
}

/** The highlighting languages diffs load (a React Portal workspace's files); everything else shows as plain text. */
export const DIFF_LANGS = [
    'typescript',
    'tsx',
    'javascript',
    'jsx',
    'json',
    'jsonc',
    'css',
    'html',
    'markdown',
    'yaml',
    'shellscript',
    'diff',
];

/**
 * Keeps `@pierre/diffs` to what Forge uses (design §6: "only the languages we need"). Its highlighter would otherwise
 * bring every Shiki language and theme as lazy chunks (about 14 MB in rpf's package): the Shiki language map is
 * replaced with ours, and the Shiki theme collection with an empty one (the diffs use Pierre's own light and dark).
 */
function trimDiffs(): Plugin {
    const LANGS = '\0forge-shiki-langs';
    const THEMES = '\0forge-shiki-themes';
    return {
        name: 'forge-trim-diffs',
        enforce: 'pre',
        resolveId(source, importer) {
            const from = (importer || '').split('\\').join('/');
            if (source === 'shiki/langs' && from.includes('/@pierre/diffs/')) return LANGS;
            if (source === './collections/shiki.js' && from.endsWith('/@pierre/theming/dist/themes.js')) return THEMES;
            return null;
        },
        load(id) {
            if (id === LANGS)
                return (
                    'export const bundledLanguages = {\n' +
                    DIFF_LANGS.map((l) => `  ${JSON.stringify(l)}: () => import('@shikijs/langs/${l}'),`).join('\n') +
                    '\n};\n'
                );
            if (id === THEMES) {
                // @pierre/theming is @pierre/diffs's dependency: found from diffs' real folder.
                const theming = packageDir('@pierre/theming', realpathSync(packageDir('@pierre/diffs')));
                const mod = join(theming, 'dist/modules/createThemeCollection.js')
                    .split('\\')
                    .join('/');
                return `import { createThemeCollection } from ${JSON.stringify(mod)};\nexport const shikiThemes = createThemeCollection({ themes: [] });\n`;
            }
            return null;
        },
    };
}

export default defineConfig({
    root: resolve(import.meta.dirname, 'src/client'),
    base: '/',
    plugins: [trimDiffs(), react(), tailwindcss()],
    resolve: {
        alias: {
            '@': resolve(import.meta.dirname, 'src/client'),
            // The brand logo is the host kit's (logo.jsx, React Portal's own code, as rpf-dev-host's kit/ carries it):
            // imported, not copied, so its generated geometry can't drift. Its `cn` import maps to ours.
            '@brand': join(packageDir('@quixomatic/rpf-dev-host'), 'kit', 'components', 'ui'),
            cn: resolve(import.meta.dirname, 'src/client/lib/cn.ts'),
        },
        // One React: files outside this package must not pull the host's own react shim.
        dedupe: ['react', 'react-dom'],
    },
    server: { fs: { allow: [resolve(import.meta.dirname, '..')] } },
    build: {
        outDir: resolve(import.meta.dirname, 'dist/app'),
        emptyOutDir: true,
        sourcemap: false,
        chunkSizeWarningLimit: 1500,
    },
});
