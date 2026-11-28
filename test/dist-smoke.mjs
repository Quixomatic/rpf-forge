// Node smoke test of the built server (dist/server.mjs): starts, guards, serves the app, answers meta.
//   node test/dist-smoke.mjs
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
const dist = join(import.meta.dirname, '..', 'dist');
const { startForge } = await import(pathToFileURL(join(dist, 'server.mjs')).href);
const home = mkdtempSync(join(tmpdir(), 'forge-dist-'));
const core = {
    version: 'dist-smoke',
    home,
    secrets: null,
    findWorkspace: () => '',
    workspaceFacts: () => null,
    mcpCommand: () => ({ command: 'false', args: [] }),
    agentGuide: () => '',
};
const srv = await startForge({ core, appDir: join(dist, 'app') });
const st = JSON.parse(readFileSync(join(home, 'forge-server.json'), 'utf8'));
const H = { cookie: `forge_run=${st.run}; forge_csrf=${st.csrf}`, 'x-forge-token': st.csrf };
const html = await (await fetch(srv.url + '/p/x/c/y', { headers: H })).text();
const meta = await (await fetch(srv.url + '/api/trpc/meta', { headers: H })).json();
const denied = (await fetch(srv.url + '/api/trpc/meta')).status;
// A chunk from an older build is a 404, never index.html (the client reloads once on a failed chunk).
const staleChunk = (await fetch(srv.url + '/assets/diff-view-OLDHASH.js', { headers: H })).status;
console.log(
    JSON.stringify({ spa: html.includes('<div id="root">'), meta: meta.result.data.version, denied, staleChunk })
);
if (!html.includes('<div id="root">') || denied !== 401 || staleChunk !== 404) process.exitCode = 1;
await srv.close();
rmSync(home, { recursive: true, force: true });
