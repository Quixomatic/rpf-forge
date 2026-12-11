/**
 * Builds Forge into dist/ (rpf's build copies it to assets/forge-app):
 *
 *   dist/app/                    the client (Vite): index.html, assets/, favicon.svg
 *   dist/server.mjs              the server (Vite SSR build, every third-party package bundled in), loaded only by
 *                                `rpf forge`, so rpf's own dependency list doesn't grow
 *   dist/THIRD_PARTY_NOTICES.txt the license text of every package that reached either bundle
 *
 * The favicon is generated from the brand geometry (the host kit's logo-geometry.js) so it never drifts from the logo.
 * App code (the host runtime, server modules) can't reach the bundles: only the kit's logo files are allowed in.
 *
 *   bun run build
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'vite';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
// The React Portal host kit as rpf-dev-host carries it (kit/, synced from React Portal): only its logo is read.
const KIT = join(
    dirname(fileURLToPath(import.meta.resolve('@quixomatic/rpf-dev-host/package.json'))),
    'kit',
    'components',
    'ui'
);

/** Collects every module id that reaches a bundle, and refuses app code. */
function collector(ids: Set<string>): Plugin {
    return {
        name: 'forge-collect',
        generateBundle(_o, bundle) {
            for (const f of Object.values(bundle)) if (f.type === 'chunk') for (const id of f.moduleIds) ids.add(id);
        },
        resolveId(source, importer) {
            const norm = (importer || '').split('\\').join('/');
            if (
                /portal-host\/src\/(runtime|portal|studio|server)\//.test(source) ||
                /portal-host\/src\/(runtime|portal|studio)\//.test(norm)
            )
                throw new Error(`App code must not be bundled into Forge: ${source} (from ${importer})`);
            return null;
        },
    };
}

/**
 * The license notices for the packages behind the collected module ids (MIT/ISC/Apache need the text to travel).
 * @param ids absolute module paths
 */
function notices(ids: Set<string>): string {
    const pkgs = new Map<string, { name: string; version: string; license: string; text: string }>();
    for (const raw of ids) {
        const p = raw.replace(/^\0/, '').split('?')[0]!.split('\\').join('/');
        const at = p.lastIndexOf('/node_modules/');
        if (at < 0) continue;
        const rest = p.slice(at + 14).split('/');
        const dir = p.slice(0, at + 14) + (rest[0]!.startsWith('@') ? rest[0] + '/' + rest[1] : rest[0]);
        if (pkgs.has(dir) || !existsSync(join(dir, 'package.json'))) continue;
        const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        const lic = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license', 'LICENCE', 'license.md', 'LICENSE-MIT'].find(
            (f) => existsSync(join(dir, f))
        );
        const license = typeof meta.license === 'string' ? meta.license : meta.license?.type || '';
        pkgs.set(dir, {
            name: meta.name,
            version: meta.version,
            license,
            text: lic
                ? readFileSync(join(dir, lic), 'utf8').trim()
                : `(no license file in the package; license: ${license})`,
        });
    }
    const seen = new Set<string>();
    const list = [...pkgs.values()]
        .filter((x) => !seen.has(x.name + '@' + x.version) && seen.add(x.name + '@' + x.version))
        .sort((a, b) => a.name.localeCompare(b.name));
    return (
        [
            'Third-party software bundled in rpf forge (assets/forge-app).',
            "Forge's own code is under the package's MIT license (LICENSE). The React Portal logo is TurboForge's and ships for display only.",
            '',
            list.map((x) => `- ${x.name} ${x.version} (${x.license})`).join('\n'),
            '',
        ].join('\n') + list.map((x) => `\n${'='.repeat(78)}\n${x.name} ${x.version}\n\n${x.text}\n`).join('')
    );
}

/** The favicon: the brand mark's two paths in their brand colors, from the generated geometry. */
async function favicon(): Promise<string> {
    const g = await import(join(KIT, 'logo-geometry.js'));
    return (
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${g.MARK_VIEWBOX}">` +
        `<path fill="${g.LOGO_COLORS.primary}" d="${g.MARK_PRIMARY_PATH}"/>` +
        `<path fill="${g.LOGO_COLORS.secondary}" d="${g.MARK_SECONDARY_PATH}"/>` +
        `<style>@media (prefers-color-scheme: dark){path:last-child{fill:${g.LOGO_COLORS_ON_DARK.secondary}}}</style></svg>\n`
    );
}

const t0 = Date.now();
rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });
const publicDir = join(ROOT, 'src', 'client', 'public');
mkdirSync(publicDir, { recursive: true });
writeFileSync(join(publicDir, 'favicon.svg'), await favicon());

const ids = new Set<string>();
await build({ configFile: join(ROOT, 'vite.config.ts'), logLevel: 'warn', plugins: [collector(ids)] });

/** Packages that stay runtime imports of server.mjs (see the rollup options below). */
const EXTERNAL = ['@lydell/node-pty', '@anthropic-ai/claude-agent-sdk'];
// The build runs under Bun, whose builtinModules also lists its own modules and the packages it polyfills (`bun`,
// `bun:*`, `undici`, `ws`). Those aren't Node built-ins: treating them as such left `ws` as a runtime import that an
// installed rpf (on Node, without `ws`) couldn't resolve.
const NOT_NODE = new Set(['ws', 'undici', 'bun']);
const nodeBuiltins = builtinModules.filter((m) => !NOT_NODE.has(m) && !m.startsWith('bun:'));
const builtins = new Set([...nodeBuiltins, ...nodeBuiltins.map((m) => `node:${m}`)]);
await build({
    configFile: false,
    root: ROOT,
    logLevel: 'warn',
    plugins: [collector(ids)],
    ssr: { noExternal: true, target: 'node' },
    // Vite asks the runtime which ids are built-ins, and Bun answers yes for `ws`: give it Node's real list.
    resolve: { builtins: [...builtins] } as any,
    build: {
        ssr: join(ROOT, 'src', 'server', 'index.ts'),
        outDir: DIST,
        emptyOutDir: false,
        target: 'node24',
        minify: false,
        sourcemap: false,
        rollupOptions: {
            // Node built-ins stay imports; everything else is bundled, except two runtime dependencies of rpf that
            // resolve from its own node_modules: @lydell/node-pty (native) and the Claude Agent SDK (proprietary
            // license: npm installs it from Anthropic, rpf never redistributes it).
            external: (id) => builtins.has(id) || EXTERNAL.some((e) => id === e || id.startsWith(e + '/')),
            // JSDoc comments stay out of the published bundle (they cite internal design notes); license comments
            // and bundler annotations stay.
            output: {
                entryFileNames: 'server.mjs',
                format: 'es',
                codeSplitting: false,
                comments: { legal: true, annotation: true, jsdoc: false },
            } as any,
        },
    },
});
// The speech model catalog is generated from this package's data (scripts/sync-voice-catalog.ts), not imported.
ids.add(join(ROOT, 'node_modules', '@handy-computer', 'models', 'package.json'));
writeFileSync(join(DIST, 'THIRD_PARTY_NOTICES.txt'), notices(ids));
const kb = (f: string) => (readFileSync(f).length / 1024).toFixed(0);
console.log(`forge-app: dist/app + dist/server.mjs (${kb(join(DIST, 'server.mjs'))} KB) in ${Date.now() - t0} ms`);
