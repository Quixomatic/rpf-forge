import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * The Forge client build: src/client → dist/app (copied into rpf's assets/forge-app/app by the rpf build).
 * Source maps stay off in the shipped build (they'd repeat every library's source).
 */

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
                const mod = resolve(
                    import.meta.dirname,
                    'node_modules/@pierre/theming/dist/modules/createThemeCollection.js'
                )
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
            // The brand logo is the host kit's (packages/portal-host/src/components/ui/logo.jsx, our own code):
            // imported, not copied, so its generated geometry can't drift. Its `cn` import maps to ours.
            '@brand': resolve(import.meta.dirname, '../portal-host/src/components/ui'),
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
