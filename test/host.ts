/**
 * The host seam and the format guard (no network, no model calls): the unauthenticated health probe, the hand-off
 * endpoint (open + focus, quit allowed or refused by the host, bad folders, the run-key guard), and writeJson /
 * forge.json / chat records refusing to overwrite data a newer Forge wrote while still reading it.
 *
 *   bun run test/host.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startForge, type ForgeCore, type ForgeHost } from '../src/server/index.ts';
import { FORGE_FORMAT, FORMAT_TOO_NEW, writeJson } from '../src/server/paths.ts';
import { SettingsStore } from '../src/server/settings.ts';
import { Store } from '../src/server/store.ts';

let failed = 0;
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};
/** The error a function throws, or null. */
const throws = (fn: () => unknown): any => {
    try {
        fn();
        return null;
    } catch (e) {
        return e;
    }
};

const TMP = mkdtempSync(join(tmpdir(), 'forge-host-'));
const PROJ = join(TMP, 'proj');
mkdirSync(PROJ, { recursive: true });

/** A core for one home (no secrets store, no instance). */
const coreFor = (home: string): ForgeCore => ({
    version: '0.0.0-test',
    home,
    secrets: null,
    findWorkspace: () => '',
    workspaceFacts: () => null,
    mcpCommand: () => ({ command: 'false', args: [] }),
    agentGuide: () => '',
});

/** Starts a Forge with a host; returns it with request helpers. */
async function forgeWith(host: ForgeHost | undefined, name: string) {
    const home = join(TMP, name);
    const srv = await startForge({ core: coreFor(home), appDir: join(TMP, 'noapp'), host });
    const k = JSON.parse(readFileSync(join(home, 'forge-server.json'), 'utf8'));
    const H = {
        cookie: `forge_run=${k.run}; forge_csrf=${k.csrf}`,
        'x-forge-token': k.csrf,
        'content-type': 'application/json',
    };
    const handoff = async (body: unknown, headers: Record<string, string> = H) => {
        const r = await fetch(`${srv.url}/api/handoff`, { method: 'POST', headers, body: JSON.stringify(body) });
        return { status: r.status, body: (await r.json().catch(() => null)) as any };
    };
    return { srv, home, handoff };
}

// --- browser host (the default): health, open, no focus, quit through the host ---
{
    const quits: number[] = [];
    const { srv, handoff } = await forgeWith({ kind: 'browser', quit: () => quits.push(1) }, 'browser');
    const h = await fetch(`${srv.url}/__forge/health`);
    const hb: any = await h.json();
    ok(
        'health: answers without the run key',
        h.status === 200 && hb.forge === true && hb.pid === process.pid && hb.host === 'browser'
    );
    ok('health: says nothing secret', Object.keys(hb).sort().join() === 'forge,host,pid');
    const denied = await handoff({ open: PROJ }, { 'content-type': 'application/json' });
    ok('handoff: needs the run key', denied.status === 401);
    const r = await handoff({ open: PROJ, focus: true });
    ok(
        'handoff: opens the project',
        r.status === 200 && !!r.body.projectId && r.body.path === `/p/${r.body.projectId}`
    );
    ok(
        "handoff: a browser host can't focus (the caller opens a tab)",
        r.body.focused === false && r.body.host === 'browser'
    );
    const bad = await handoff({ open: join(TMP, 'nope') });
    ok('handoff: a missing folder is refused', bad.status === 400 && bad.body.code === 'bad_folder');
    const rel = await handoff({ open: 'relative/dir' });
    ok('handoff: a relative path is refused', rel.status === 400);
    const q = await handoff({ quit: true });
    await new Promise((res) => setTimeout(res, 300));
    ok('handoff: quit is passed to the host', q.status === 200 && q.body.quitting === true && quits.length === 1);
    await srv.close();
}

// --- desktop host: focus goes to the window, quit is refused ---
{
    const focused: string[] = [];
    const { srv, handoff } = await forgeWith({ kind: 'desktop', focus: (p) => focused.push(p) }, 'desktop');
    const r = await handoff({ open: PROJ, focus: true });
    ok(
        'desktop: focus reaches the host at the project',
        r.body.focused === true && focused[0] === `/p/${r.body.projectId}`
    );
    const q = await handoff({ quit: true });
    ok('desktop: an outside quit is refused', q.status === 409 && q.body.code === 'quit_refused');
    const hb: any = await (await fetch(`${srv.url}/__forge/health`)).json();
    ok('desktop: health names the host', hb.host === 'desktop');
    await srv.close();
}

// --- no host given: the browser default without quit ---
{
    const { srv, handoff } = await forgeWith(undefined, 'default');
    const q = await handoff({ quit: true });
    ok('default host: browser kind, quit refused', q.status === 409);
    await srv.close();
}

// --- the format guard ---
{
    const f = join(TMP, 'fmt', 'x.json');
    const e = throws(() => writeJson(f, { format: FORGE_FORMAT + 1, a: 1 }));
    ok('writeJson: refuses a newer record', e?.code === FORMAT_TOO_NEW && /Nothing was changed/.test(e.message));
    ok('writeJson: writes its own format', !throws(() => writeJson(f, { format: FORGE_FORMAT, a: 1 })));
    ok('writeJson: values without a format are unaffected', !throws(() => writeJson(f, { a: 2 })));

    const home = join(TMP, 'newer');
    mkdirSync(home, { recursive: true });
    const newer = { format: 2, connections: [], futureField: { x: 1 } };
    writeFileSync(join(home, 'forge.json'), JSON.stringify(newer));
    const settings = new SettingsStore(home, null);
    ok('forge.json: a newer file is still read', settings.read().format === 2);
    const u = throws(() => settings.update((s) => (s.projectsHome = '/elsewhere')));
    ok(
        'forge.json: a newer file is never overwritten',
        u?.code === FORMAT_TOO_NEW && JSON.parse(readFileSync(join(home, 'forge.json'), 'utf8')).futureField?.x === 1
    );
    writeFileSync(join(home, 'forge.json'), JSON.stringify({ format: 3, connections: 'a new shape' }));
    const s3 = settings.read();
    ok(
        'forge.json: an unparsable newer shape reads as defaults, still marked newer',
        s3.format === 3 && Array.isArray(s3.connections)
    );

    const store = new Store(home);
    const p = store.openProject(PROJ);
    const c = store.createChat(p.id, null);
    const file = join(home, 'projects', p.id, 'chats', `${c.id}.json`);
    writeFileSync(file, JSON.stringify({ ...c, format: 2, title: 'From a newer Forge' }));
    const read = store.chat(p.id, c.id);
    ok('chat: a newer record is still read', read?.title === 'From a newer Forge');
    const w = throws(() => store.saveChat(p.id, read!));
    ok(
        'chat: saving it back is refused',
        w?.code === FORMAT_TOO_NEW && JSON.parse(readFileSync(file, 'utf8')).format === 2
    );
}

rmSync(TMP, { recursive: true, force: true });
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
