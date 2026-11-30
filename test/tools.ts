/**
 * Settings › Doctor and Skills tests (F8): the real `rpf doctor --json` and `rpf skills list / install / update --json`
 * from source, in a temporary rpf home and project (no profiles, so doctor makes no instance call; skills write only
 * into the temp project).
 *
 *   bun run test/tools.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startForge, type ForgeCore } from '#src/server/index.ts';

let failed = 0;
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};

const TMP = mkdtempSync(join(tmpdir(), 'forge-tools-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
mkdirSync(PROJ, { recursive: true });
// The CLI children inherit this home and a test key source, never the user's own ~/.rpforge.
process.env.RPFORGE_HOME = HOME;
process.env.RPFORGE_KEY_SOURCE = 'env';
process.env.RPFORGE_ENCRYPTION_KEY = 'a'.repeat(64);
// Global skills would go to ~/.claude: point Claude's config folder at the temp dir too.
process.env.CLAUDE_CONFIG_DIR = join(TMP, 'claude');
const cli = join(dirname(fileURLToPath(import.meta.resolve('@quixomatic/rpf/package.json'))), 'src', 'cli.ts');
const core: ForgeCore = {
    version: '0.0.0-test',
    home: HOME,
    secrets: null,
    findWorkspace: () => '',
    workspaceFacts: () => null,
    mcpCommand: () => ({ command: process.execPath, args: ['run', cli, 'mcp'] }),
    agentGuide: () => '',
};
const srv = await startForge({ core, appDir: join(TMP, 'noapp'), open: PROJ });
const state = JSON.parse(readFileSync(join(HOME, 'forge-server.json'), 'utf8'));
const H = {
    cookie: `forge_run=${state.run}; forge_csrf=${state.csrf}`,
    'x-forge-token': state.csrf,
    'content-type': 'application/json',
};

/** tRPC call that throws on an error. */
async function trpc(path: string, input?: unknown, mutation = false): Promise<any> {
    const url =
        `${srv.url}/api/trpc/${path}` +
        (mutation || input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`);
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
    const projectId = (await trpc('projects.list'))[0].id;
    // Doctor: no profile here, so the local checks run and the profile check fails with its fix.
    const d = await trpc('tools.doctor', { projectId }, true);
    const node = d.checks.find((c: any) => c.id === 'node');
    const prof = d.checks.find((c: any) => c.id === 'profile');
    ok('doctor: local checks', node?.level === 'ok' && d.command === 'doctor', JSON.stringify(node));
    ok('doctor: no profile fails with a fix', prof?.level === 'fail' && !!prof.fix);

    // Skills in the project: list, install, edit, update keeps the edit, force overwrites.
    let l = await trpc('tools.skills', { projectId });
    const projectPlace = () => l.installed.find((p: any) => p.where === 'project');
    ok('skills: bundled listed', l.bundled.length >= 1 && l.bundled.some((s: any) => s.name === 'react-portal'));
    ok(
        'skills: not installed yet',
        projectPlace().skills.every((s: any) => s.state === 'not-installed')
    );
    const inst = await trpc('tools.syncSkills', { projectId, mode: 'install' }, true);
    ok(
        'skills: installed',
        inst.skills.every((s: any) => s.action === 'installed')
    );
    l = await trpc('tools.skills', { projectId });
    ok(
        'skills: up to date',
        projectPlace().skills.every((s: any) => s.state === 'up-to-date')
    );
    const skillFile = join(projectPlace().root, 'react-portal', 'SKILL.md');
    writeFileSync(skillFile, readFileSync(skillFile, 'utf8') + '\nmy note\n');
    l = await trpc('tools.skills', { projectId });
    ok(
        'skills: an edit is reported',
        projectPlace().skills.find((s: any) => s.name === 'react-portal').state === 'edited'
    );
    await trpc('tools.syncSkills', { projectId, mode: 'update' }, true);
    ok('skills: update keeps the edit', readFileSync(skillFile, 'utf8').includes('my note'));
    await trpc('tools.syncSkills', { projectId, mode: 'update', force: true }, true);
    ok(
        'skills: force overwrites (yours kept as .orig)',
        !readFileSync(skillFile, 'utf8').includes('my note') &&
            readFileSync(skillFile + '.orig', 'utf8').includes('my note')
    );
} catch (e) {
    failed++;
    console.log('FAIL  threw', e);
} finally {
    await srv.close();
    rmSync(TMP, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
