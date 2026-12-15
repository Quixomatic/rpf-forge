/**
 * The page's Content-Security-Policy (src/server/csp.ts) as the server sends it: on every client route, with the hash
 * of the theme script in index.html, no eval and no other site; never on files or API answers that have their own.
 *
 *   bun run test/csp.ts
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentSecurityPolicy, inlineScriptHashes } from '#src/server/csp.ts';
import { startForge, type ForgeCore } from '#src/server/index.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(
        `${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra).slice(0, 500)})` : ''}`
    );
};

const TMP = mkdtempSync(join(tmpdir(), 'forge-csp-'));
const APP = join(TMP, 'app');
mkdirSync(join(APP, 'assets'), { recursive: true });
/** The real page: the source index.html, whose inline script the build keeps as it is. */
const HTML = readFileSync(join(import.meta.dirname, '..', 'src', 'client', 'index.html'), 'utf8');
writeFileSync(join(APP, 'index.html'), HTML);
writeFileSync(join(APP, 'assets', 'a.js'), 'export {};');
const core: ForgeCore = {
    version: '0.0.0-test',
    home: join(TMP, 'home'),
    secrets: null,
    findWorkspace: () => '',
    workspaceFacts: () => null,
    mcpCommand: () => ({ command: 'false', args: [] }),
    agentGuide: () => '',
};

try {
    const srv = await startForge({ core, appDir: APP });
    const cookie = `forge_run=${srv.keys.run}; forge_csrf=${srv.keys.csrf}`;
    const get = (path: string, host?: string) =>
        fetch(srv.url + path, { headers: { cookie, ...(host ? { host } : {}) } });
    const pages = await Promise.all(['/', '/p/x/c/y', '/settings/about', '/index.html'].map((p) => get(p)));
    const policies = pages.map((r) => r.headers.get('content-security-policy') || '');
    ok(
        'served: every client route has the policy, enforced',
        policies.every((p) => p && p === policies[0]),
        policies
    );
    ok(
        'served: no page can be framed',
        pages.every((r) => r.headers.get('x-frame-options') === 'DENY') && /frame-ancestors 'none'/.test(policies[0]!)
    );
    const script = /<script>([\s\S]*?)<\/script>/.exec(HTML)![1]!;
    ok(
        "served: the theme script's hash is in it",
        policies[0]!.includes(`'sha256-${createHash('sha256').update(script).digest('base64')}'`) &&
            inlineScriptHashes(HTML).length === 1,
        policies[0]
    );
    const directive = (name: string) => policies[0]!.split('; ').find((d) => d.startsWith(`${name} `)) || '';
    ok(
        'policy: no eval and no inline scripts',
        !/'unsafe-(?:eval|inline)'/.test(directive('script-src')),
        directive('script-src')
    );
    ok(
        'policy: everything not named is refused',
        directive('default-src') === "default-src 'none'" && directive('base-uri') === "base-uri 'none'"
    );
    ok(
        'policy: no other site, for anything',
        !/https:|\*\.|(?:http|ws):\/\/(?!127\.0\.0\.1:|localhost:)/.test(policies[0]!),
        policies[0]
    );
    ok(
        "policy: the page's own sockets, by the address it was opened at",
        directive('connect-src').includes(`ws://${new URL(srv.url).host}`)
    );
    ok('policy: … localhost too', /ws:\/\/localhost:1/.test(contentSecurityPolicy('', 'localhost:1')));
    const asset = await get('/assets/a.js');
    ok('served: files carry none', asset.status === 200 && !asset.headers.get('content-security-policy'));
    await srv.close();
} finally {
    rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
