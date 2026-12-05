/**
 * Behind the instance (.plans/forge-repull.md), with a scripted workspace engine (no instance): the sync router's
 * check (reused within a minute, forced on demand), the pull's dry run, the pull (its file changes recorded in the
 * edit ledger as `pull` edits, the check run again), the undo of the last pull, and the agent's write warning
 * (behindWarning; the BYOK write_file result carries it).
 *
 *   bun run test/sync.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startForge, type ForgeCore } from '#src/server/index.ts';
import { behindWarning, recordOfFile } from '#src/server/sync.ts';
import { fileTools } from '#src/server/agent/file-tools.ts';
import { syncIntervalMs } from '#src/shared/sync-interval.ts';

let failed = 0;
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(
        `${cond ? 'ok  ' : 'FAIL'}  ${name}${!cond && extra ? `  (${JSON.stringify(extra).slice(0, 400)})` : ''}`
    );
};

const TMP = mkdtempSync(join(tmpdir(), 'forge-sync-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
const CARD = 'components/@acme/card/main.tsx';
mkdirSync(join(PROJ, 'components/@acme/card'), { recursive: true });
writeFileSync(join(PROJ, 'forge.workspace.json'), '{"format":1,"instances":{}}\n');
writeFileSync(join(PROJ, 'portal.mjs'), "export default { slug: 'lab', pages: [{ route: 'home', title: 'Home' }] };\n");
writeFileSync(join(PROJ, CARD), 'export default () => <div>v1</div>;\n');

/** The engine's answers: two instance changes (the card, a page), one also edited here. */
const BEHIND = {
    behind: 2,
    ahead: 1,
    collisions: 1,
    changes: [
        {
            key: 'component:acme/card',
            change: 'changed',
            updatedBy: 'dana',
            updatedOn: '2026-12-02 09:00:00',
            localEdit: false,
        },
        { key: 'page:home', change: 'changed', updatedBy: 'sam', updatedOn: '2026-12-02 09:05:00', localEdit: true },
    ],
    local: ['page:home'],
    next: 'Pull to take the instance changes',
};
let behindCalls = 0;
let pulled = false;
let gitBehind = 0;
let failBehind = false;
let gitCalls = 0;
const core: ForgeCore = {
    version: '0.0.0-test',
    home: HOME,
    secrets: { get: () => ({}), set: () => undefined, describe: () => ({ file: 'memory', keySource: 'test' }) },
    findWorkspace: () => '',
    workspaceFacts: (dir) =>
        dir === PROJ ? { portal: 'lab', instance: 'https://dev000.service-now.com', instances: [] } : null,
    mcpCommand: () => ({ command: 'false', args: [] }),
    agentGuide: () => '',
    workspace: {
        status: async () => ({}),
        check: async () => ({}),
        push: async () => ({}),
        resolve: async () => ({}),
        behind: async () => {
            behindCalls++;
            if (failBehind) throw Object.assign(new Error('instance unreachable'), { code: 'network' });
            const git = { repo: true, branch: 'main', upstream: 'origin/main', behind: gitBehind, ahead: 0 };
            return { ...(pulled ? { ...BEHIND, behind: 1, changes: [BEHIND.changes[1]] } : BEHIND), git };
        },
        git: async () => {
            gitCalls++;
            return { repo: true, branch: 'main', upstream: 'origin/main', behind: 0, ahead: 0 };
        },
        pull: async (dir, args) => {
            if (args.git) {
                // A teammate's commit arrives.
                writeFileSync(join(dir, 'TEAM.md'), 'from a teammate\n');
                return { mode: 'git', changed: ['TEAM.md'], baseReset: false };
            }
            if (args.check)
                return {
                    dryRun: true,
                    upToDate: false,
                    take: [{ key: 'component:acme/card', files: { 'main.tsx': 'changed' } }],
                    conflicts: [{ key: 'page:home' }],
                    restore: [],
                    keptLocal: [],
                    counts: { take: 1, conflicts: 1, restore: 0, local: 0 },
                };
            // The re-pull: the card takes the instance's version, a new file arrives, the manifest moves.
            writeFileSync(join(dir, CARD), 'export default () => <div>v2</div>;\n');
            writeFileSync(join(dir, 'components/@acme/card/styles.css'), '.card { color: red; }\n');
            writeFileSync(join(dir, 'forge.workspace.json'), '{"format":1,"instances":{"dev000":{}}}\n');
            pulled = true;
            return { mode: 'resync', taken: [CARD], conflicts: ['page:home'], status: { clean: false } };
        },
    },
};

const srv = await startForge({ core, appDir: join(TMP, 'noapp'), open: PROJ, devMock: true });
const state = JSON.parse(readFileSync(join(HOME, 'forge-server.json'), 'utf8'));
const H = {
    cookie: `forge_run=${state.run}; forge_csrf=${state.csrf}`,
    'x-forge-token': state.csrf,
    'content-type': 'application/json',
};

/** tRPC call (query = GET, mutation = POST). */
async function trpc(path: string, input?: unknown, mutation = false): Promise<any> {
    const url =
        `${srv.url}/api/trpc/${path}` +
        (mutation ? '' : input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`);
    const r = await fetch(url, {
        method: mutation ? 'POST' : 'GET',
        headers: H,
        body: mutation ? JSON.stringify(input ?? {}) : undefined,
    });
    const j: any = await r.json();
    if (j.error) throw new Error(`${path}: ${j.error.message}`);
    return j.result.data;
}

try {
    const [project] = await trpc('projects.list');
    const projectId = project.id;

    /* Settings › General › "Check for upstream changes". */
    ok('interval: 5 minutes by default', syncIntervalMs(undefined) === 300_000);
    ok('interval: Off is no periodic check', syncIntervalMs(0) === null);
    ok(
        'interval: 1, 15, 30 minutes',
        syncIntervalMs(1) === 60_000 && syncIntervalMs(15) === 900_000 && syncIntervalMs(30) === 1_800_000
    );
    ok('interval: an unknown value falls back to 5 minutes', syncIntervalMs(7) === 300_000);
    const s0 = await trpc('settings.get');
    ok('settings: sync interval defaults to 5', s0.sync?.intervalMinutes === 5, s0.sync);
    await trpc('settings.setSync', { intervalMinutes: 15 }, true);
    ok('settings: setSync saves 15', (await trpc('settings.get')).sync?.intervalMinutes === 15);
    await trpc('settings.setSync', { intervalMinutes: 0 }, true);
    ok('settings: setSync saves Off', (await trpc('settings.get')).sync?.intervalMinutes === 0);
    let badInterval = '';
    try {
        await trpc('settings.setSync', { intervalMinutes: 7 }, true);
    } catch (e) {
        badInterval = String((e as Error).message);
    }
    ok('settings: setSync refuses 7', /One of 0, 1, 5, 15, 30/.test(badInterval), badInterval);
    await trpc('settings.setSync', { intervalMinutes: 5 }, true);

    let st = await trpc('sync.state', { projectId });
    ok('state: nothing checked yet', st.check === null && st.pull === null);

    const c1 = await trpc('sync.check', { projectId }, true);
    ok('check: behind 2, one collision', c1.result.behind === 2 && c1.result.collisions === 1, c1);
    await trpc('sync.check', { projectId }, true);
    ok('check: a second check within a minute reuses the answer', behindCalls === 1, behindCalls);
    await trpc('sync.check', { projectId, force: true }, true);
    ok('check: force asks again', behindCalls === 2, behindCalls);
    st = await trpc('sync.state', { projectId });
    ok('state: the last check', st.check?.result?.behind === 2);

    /* The agent's warning reads the last check. */
    const check = { at: new Date().toISOString(), result: BEHIND };
    ok('recordOfFile: component folder', recordOfFile(CARD) === 'component:acme/card');
    ok('recordOfFile: portal.mjs is every structure record', recordOfFile('portal.mjs') === '*');
    ok('recordOfFile: other files map to nothing', recordOfFile('README.md') === '');
    const w = behindWarning(check, CARD);
    ok('warning: the card names who changed it', /component:acme\/card \(dana/.test(w) && /Pull latest/.test(w), w);
    ok('warning: portal.mjs names the page', /page:home/.test(behindWarning(check, 'portal.mjs')));
    ok('warning: an unrelated file has none', behindWarning(check, 'components/@acme/other/main.tsx') === '');
    ok('warning: no check, no warning', behindWarning(undefined, CARD) === '');
    const gitCheck = { at: '', git: { upstream: 'origin/main', behind: 1, incoming: ['README.md'] } };
    ok('warning: git, a teammate commit changes the file', /Behind git/.test(behindWarning(gitCheck, 'README.md')));
    ok('warning: git, other files have none', behindWarning(gitCheck, CARD) === '');
    const tools: any = fileTools(
        PROJ,
        () => {},
        [],
        undefined,
        (rel) => behindWarning(check, rel)
    );
    const wr = await tools.write_file.execute({ path: 'components/@acme/card/notes.md', content: 'x\n' }, {} as any);
    ok('write_file: the result carries the warning', /Behind the instance/.test(wr.warning || ''), wr);
    const ed = await tools.edit_file.execute({ path: 'README.md', edits: [{ oldText: 'x', newText: 'y' }] }, {} as any);
    ok('edit_file: no warning for files outside a behind record', !('warning' in ed), ed);
    rmSync(join(PROJ, 'components/@acme/card/notes.md'));

    /* The dry run, then the pull. */
    const plan = await trpc('sync.plan', { projectId }, true);
    ok('plan: the engine dry run', plan.dryRun === true && plan.counts.take === 1, plan);
    ok('plan wrote nothing', readFileSync(join(PROJ, CARD), 'utf8').includes('v1'));

    const pr = await trpc('sync.pull', { projectId }, true);
    ok('pull: the result', pr.result.mode === 'resync' && pr.result.conflicts[0] === 'page:home', pr);
    const paths = pr.files.map((f: any) => `${f.status} ${f.path}`).sort();
    ok(
        'pull: the files it changed',
        paths.join('|') ===
            ['added components/@acme/card/styles.css', `modified ${CARD}`, 'modified forge.workspace.json']
                .sort()
                .join('|'),
        paths
    );
    const diff = await trpc('edits.diff', { projectId, editId: pr.files.find((f: any) => f.path === CARD).editId });
    ok('ledger: the pull edit has before and after', diff.old.includes('v1') && diff.new.includes('v2'), diff);
    // The check after a pull runs in the background: ask until it has answered (5 s).
    st = await trpc('sync.state', { projectId });
    for (const end = Date.now() + 5000; !(st.check?.result?.behind === 1 && behindCalls === 3) && Date.now() < end; ) {
        await new Promise((r) => setTimeout(r, 25));
        st = await trpc('sync.state', { projectId });
    }
    ok('pull: the check runs again (now behind 1)', st.check?.result?.behind === 1 && behindCalls === 3, {
        st,
        behindCalls,
    });

    /* Undo: the files go back; the manifest stays. */
    const u = await trpc('sync.undoPull', { projectId, pullId: pr.id }, true);
    ok('undo: two files restored', u.ok === true && u.undone === 2, u);
    ok('undo: the card is v1 again', readFileSync(join(PROJ, CARD), 'utf8').includes('v1'));
    ok('undo: the added file is gone', !existsSync(join(PROJ, 'components/@acme/card/styles.css')));
    ok(
        'undo: the manifest keeps the new base',
        readFileSync(join(PROJ, 'forge.workspace.json'), 'utf8').includes('dev000')
    );
    let again = '';
    try {
        await trpc('sync.undoPull', { projectId, pullId: pr.id }, true);
    } catch (e) {
        again = String((e as Error).message);
    }
    ok('undo: twice is refused', /already undone/.test(again), again);

    /* The git upstream: the check carries it, the git pull is recorded, and it isn't undone here. */
    gitBehind = 2;
    const cg = await trpc('sync.check', { projectId, force: true }, true);
    ok('check: carries git (behind 2)', cg.git?.behind === 2 && cg.git?.upstream === 'origin/main', cg.git);
    const gp = await trpc('sync.gitPull', { projectId }, true);
    ok(
        'gitPull: a git pull record with its files',
        gp.source === 'git' && gp.result.mode === 'git' && gp.files.some((f: any) => f.path === 'TEAM.md'),
        gp
    );
    let gitUndo = '';
    try {
        await trpc('sync.undoPull', { projectId, pullId: gp.id }, true);
    } catch (e) {
        gitUndo = String((e as Error).message);
    }
    ok('gitPull: Undo pull is refused (git undoes it)', /not the last one/.test(gitUndo), gitUndo);
    failBehind = true;
    const ce = await trpc('sync.check', { projectId, force: true }, true);
    ok(
        'check: the instance unreachable, git still read',
        !!ce.error && ce.git?.upstream === 'origin/main' && gitCalls === 1,
        { ce, gitCalls }
    );
    await srv.close();
} finally {
    rmSync(TMP, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
