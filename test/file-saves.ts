/**
 * File-tab saves against a changing disk (B9 run A: a stale tab and an Overwrite that reverted the agent's edit):
 * the three-way merge, an autosave refused because the file changed on disk is merged with it (both edits kept), a
 * conflict on the same lines keeps both versions for the user (nothing written), and its resolutions: the disk
 * version, conflict markers (saves wait until they are resolved) and "Keep mine" (merged again over a newer change,
 * never a blind overwrite). The client's save module runs in Bun against a real Forge server (no browser, no model).
 *
 *   bun run test/file-saves.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startForge, type ForgeCore } from '../src/server/index.ts';
import { merge3 } from '../src/client/lib/merge3.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(
        `${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra).slice(0, 400)})` : ''}`
    );
};

// merge3 on its own.
{
    const base = 'a\nb\nc\nd\ne\nf\ng\n';
    let m = merge3(base, base.replace('b', 'B'), base.replace('f', 'F'));
    ok('merge3: changes on different lines combine', m.conflicts === 0 && m.text === 'a\nB\nc\nd\ne\nF\ng\n', m);
    m = merge3(base, base.replace('c', 'C'), base.replace('c', 'C'));
    ok('merge3: the same change on both sides is taken once', m.conflicts === 0 && m.text === base.replace('c', 'C'));
    m = merge3(base, base.replace('d', 'mine'), base.replace('d', 'theirs'));
    ok(
        'merge3: the same line changed differently conflicts, with markers',
        m.conflicts === 1 && m.text.includes('<<<<<<< yours\nmine\n=======\ntheirs\n>>>>>>> on disk'),
        m
    );
    m = merge3(base, 'top\n' + base, base + 'bottom\n');
    ok('merge3: insertions at both ends combine', m.conflicts === 0 && m.text === 'top\n' + base + 'bottom\n', m);
    m = merge3(base, base.replace('b\n', ''), base.replace('f', 'F'));
    ok('merge3: a deletion and an edit elsewhere combine', m.conflicts === 0 && m.text === 'a\nc\nd\ne\nF\ng\n', m);
    m = merge3(base, base.replace('c', 'C'), base.replace('d', 'D'));
    ok('merge3: adjacent changes conflict (as in git)', m.conflicts === 1, m);
    ok('merge3: one side unchanged takes the other', merge3(base, base, 'x').text === 'x');
}

const TMP = mkdtempSync(join(tmpdir(), 'forge-file-saves-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
mkdirSync(PROJ, { recursive: true });
writeFileSync(join(PROJ, 'README.md'), '# Saves test\n');

const core: ForgeCore = {
    version: 'file-saves-test',
    home: HOME,
    secrets: null,
    findWorkspace: () => '',
    workspaceFacts: () => null,
    mcpCommand: () => ({ command: 'false', args: [] }),
    agentGuide: () => '',
};
const srv = await startForge({ core, appDir: join(TMP, 'noapp'), open: PROJ });
const st = JSON.parse(readFileSync(join(HOME, 'forge-server.json'), 'utf8'));

// The browser bits the client modules use: the CSRF cookie and relative fetch URLs with the run cookie.
(globalThis as any).document = { cookie: `forge_csrf=${st.csrf}` };
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: any, init: any = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const headers = new Headers(init.headers || {});
    headers.set('cookie', `forge_run=${st.run}; forge_csrf=${st.csrf}`);
    return realFetch(url.startsWith('/') ? srv.url + url : url, { ...init, headers });
}) as typeof fetch;
const saves = await import('../src/client/lib/file-saves.ts');
const { trpcClient } = await import('../src/client/lib/trpc.ts');

/** Waits until the file has nothing pending and no write running (or 5 s). */
async function settled(pid: string, path: string): Promise<void> {
    for (let i = 0; i < 250 && saves.isFileSavePending(pid, path); i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 30));
}

try {
    const pid = (await trpcClient.projects.list.query())[0]!.id;
    const path = 'notes.md';
    const abs = join(PROJ, path);
    const base = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n';
    writeFileSync(abs, base);
    const versions: [string, string][] = [];
    saves.onFileVersion((_p, f, content, hash) => {
        if (f === path) versions.push([content, hash]);
    });

    // 1. Open the file, the agent writes meanwhile (another line), the user types: both edits are kept.
    let r = await trpcClient.files.read.query({ projectId: pid, path });
    saves.openFileSave(pid, path, r.hash, r.content);
    writeFileSync(abs, base.replace('six', 'SIX (agent)'));
    saves.changeFileSave(pid, path, base.replace('two', 'TWO (user)'));
    saves.flushFileSave(pid, path);
    await settled(pid, path);
    // The merge becomes the pending text; it is written next.
    await settled(pid, path);
    let disk = readFileSync(abs, 'utf8');
    ok(
        'a refused autosave is merged with the change on disk (both kept)',
        disk === base.replace('two', 'TWO (user)').replace('six', 'SIX (agent)'),
        disk
    );
    ok(
        'the merge is announced, so the tab shows it',
        versions.some(([c]) => c === base.replace('six', 'SIX (agent)')) && versions.at(-1)?.[0] === disk,
        versions.map((v) => v[0])
    );

    // 2. Both change the same line: nothing is written, both versions are kept for the user.
    r = await trpcClient.files.read.query({ projectId: pid, path });
    saves.openFileSave(pid, path, r.hash, r.content);
    const agentText = r.content.replace('four', 'four (agent)');
    writeFileSync(abs, agentText);
    saves.changeFileSave(pid, path, r.content.replace('four', 'four (user)'));
    saves.flushFileSave(pid, path);
    await settled(pid, path);
    disk = readFileSync(abs, 'utf8');
    ok('a conflict writes nothing', disk === agentText, disk);
    ok('the user text stays pending', /four \(user\)/.test(saves.pendingFileText(pid, path) || ''));

    // 2a. Conflict markers: both versions in the text, saves wait until they are resolved.
    await saves.resolveFileSave(pid, path, 'markers');
    const marked = saves.pendingFileText(pid, path) || '';
    ok(
        'markers: both versions between markers',
        marked.includes('<<<<<<< yours\nfour (user)\n=======\nfour (agent)\n>>>>>>> on disk'),
        marked
    );
    saves.flushFileSave(pid, path);
    await new Promise((r2) => setTimeout(r2, 100));
    ok('markers: nothing is written while they remain', readFileSync(abs, 'utf8') === agentText);
    const resolved = marked.replace(/<<<<<<< yours\n[\s\S]*?>>>>>>> on disk/, 'four (both)');
    saves.changeFileSave(pid, path, resolved);
    saves.flushFileSave(pid, path);
    await settled(pid, path);
    ok('markers: the resolved text is saved', readFileSync(abs, 'utf8') === resolved, readFileSync(abs, 'utf8'));

    // 3. "Keep mine" after a conflict, while the agent changed another line again: merged, not overwritten.
    r = await trpcClient.files.read.query({ projectId: pid, path });
    saves.openFileSave(pid, path, r.hash, r.content);
    const agent2 = r.content.replace('one', 'one (agent)');
    writeFileSync(abs, agent2);
    saves.changeFileSave(pid, path, r.content.replace('one', 'one (user)'));
    saves.flushFileSave(pid, path);
    await settled(pid, path);
    ok('a second conflict waits', readFileSync(abs, 'utf8') === agent2);
    const agent3 = agent2.replace('seven', 'seven (agent, later)');
    writeFileSync(abs, agent3);
    await saves.resolveFileSave(pid, path, 'mine');
    await settled(pid, path);
    await settled(pid, path);
    disk = readFileSync(abs, 'utf8');
    ok(
        'Keep mine replaces the conflicting line and keeps the newer change on disk',
        disk === agent3.replace('one (agent)', 'one (user)'),
        disk
    );

    // 4. "Use disk version" drops the unsaved text.
    r = await trpcClient.files.read.query({ projectId: pid, path });
    saves.openFileSave(pid, path, r.hash, r.content);
    const agent4 = r.content.replace('three', 'three (agent)');
    writeFileSync(abs, agent4);
    saves.changeFileSave(pid, path, r.content.replace('three', 'three (user)'));
    saves.flushFileSave(pid, path);
    await settled(pid, path);
    await saves.resolveFileSave(pid, path, 'disk');
    ok(
        'Use disk version: nothing pending, the disk unchanged',
        saves.pendingFileText(pid, path) === null && readFileSync(abs, 'utf8') === agent4
    );
    ok('Use disk version: the tab is told the disk version', versions.at(-1)?.[0] === agent4);
} catch (e) {
    failed++;
    console.log('FAIL  threw', e);
} finally {
    globalThis.fetch = realFetch;
    await srv.close();
    rmSync(TMP, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
