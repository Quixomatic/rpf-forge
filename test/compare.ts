/**
 * Parity and comparison in Forge (.plans/forge-portal-builder.md §9, B6), BYOK path, with the development replay
 * model (no network): auto-continue waits on a phase's parity items (§6.6, §9.4) and goes on once they pass, the last
 * phase also waits on the untagged items, plans.markItem keeps plan_check's evidence rule and is a progress-only edit
 * (no "changed since approval"), the Build plan view carries each item's status and evidence, the evidence image
 * route, compare.list / compare.reuse / compare.routes, and how the MCP tools are classified (plan_check a local write
 * without approval, ref_compare a read).
 *
 *   bun run test/compare.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startForge, type ForgeCore } from '../src/server/index.ts';
import { classifyMcpTool, mcpNeedsApproval } from '../src/server/agent/mcp.ts';
import { keepScreenshot } from '../../forge-core/src/compare/evidence.ts';

process.env.FORGE_MOCK_DELAY_MS = '0';
let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(
        `${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra).slice(0, 500)})` : ''}`
    );
};

const TMP = mkdtempSync(join(tmpdir(), 'forge-compare-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
mkdirSync(PROJ, { recursive: true });
writeFileSync(join(PROJ, 'README.md'), '# Compare test\n');
writeFileSync(
    join(PROJ, 'portal.mjs'),
    `export default { slug: 't', pages: [{ route: 'home' }, { route: 'cases' }] };\n`
);

let reuseCalls = 0;
const core: ForgeCore = {
    version: 'compare-test',
    home: HOME,
    secrets: null,
    findWorkspace: () => '',
    workspaceFacts: () => null,
    mcpCommand: () => ({ command: 'false', args: [] }),
    agentGuide: () => '',
    planContext: async () => ({ patternIds: ['home-search', 'list-page'], referenceIds: ['esc-home'] }),
    reuseReport: async () => (
        reuseCalls++,
        {
            placements: { reusePercent: 75 },
            summary: ['x'],
            pages: [],
            components: { created: [] },
            lines: { written: 0 },
            handRolled: [],
        }
    ),
};

const srv = await startForge({ core, appDir: join(TMP, 'noapp'), open: PROJ, devMock: true });
const st = JSON.parse(readFileSync(join(HOME, 'forge-server.json'), 'utf8'));
const H = {
    cookie: `forge_run=${st.run}; forge_csrf=${st.csrf}`,
    'x-forge-token': st.csrf,
    'content-type': 'application/json',
};

/** tRPC call (query = GET, mutation = POST); throws with the server's message. */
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

/** One turn with the replay model. */
async function say(pid: string, chatId: string, text: string): Promise<void> {
    const r = await fetch(`${srv.url}/api/chat`, {
        method: 'POST',
        headers: H,
        body: JSON.stringify({
            projectId: pid,
            chatId,
            message: { id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] },
        }),
    });
    await r.text();
    for (let i = 0; i < 100 && (await trpc('chats.get', { projectId: pid, chatId })).running; i++)
        await new Promise((res) => setTimeout(res, 20));
}

/** Expects a tRPC mutation to fail; returns its message. */
async function refused(path: string, input: unknown): Promise<string> {
    try {
        await trpc(path, input, true);
        return '';
    } catch (e) {
        return (e as Error).message;
    }
}

const PARITY = `
## Parity checklist
- [ ] C1 [ref: esc-home @1440 /home] (phase 1) look: header: logo left, search center
- [ ] C2 [ref: esc-home @1440 /cases] behavior: a case opens its record
`;

try {
    // The tools' classes: plan_check writes the plan file locally (no click), ref_compare only reads.
    ok(
        'mcp: plan_check is a local write without approval',
        classifyMcpTool('plan_check', false) === 'local-write' && !mcpNeedsApproval('local-write', {})
    );
    ok(
        'mcp: ref_compare, ref_facts and reuse_report are reads',
        ['ref_compare', 'ref_facts', 'reuse_report'].every((n) => classifyMcpTool(n, true) === 'read')
    );

    const pid = (await trpc('projects.list'))[0].id;
    await trpc('settings.saveConnection', { connection: { id: 'mock', kind: 'mock', name: 'Replay' } }, true);
    await trpc('settings.setDefault', { which: 'chat', model: { connectionId: 'mock', model: 'replay' } }, true);
    const c = await trpc('chats.create', { projectId: pid }, true);

    // A clean two-phase plan from the replay model, with a parity checklist added before approval.
    await say(pid, c.id, 'write checked plan hr');
    const file = join(PROJ, '.plans', 'hr.md');
    writeFileSync(file, readFileSync(file, 'utf8').trimEnd() + '\n' + PARITY);
    let plan = (await trpc('plans.list', { projectId: pid, chatId: c.id }))[0];
    ok(
        'the view: kind, phase, route, status',
        plan.parity[0].kind === 'look' &&
            plan.parity[0].phase === '1' &&
            plan.parity[0].route === '/home' &&
            plan.parity[0].status === 'open' &&
            plan.parity[1].kind === 'behavior',
        plan.parity
    );
    ok('the plan checks accept the parity items', plan.errors === 0, plan.problems);
    const go = await trpc('plans.approve', { projectId: pid, chatId: c.id, planId: plan.id }, true);
    ok('approved: phase 1', go.phase === '1');

    // Phase 1's items done, but its parity item isn't: auto-continue waits.
    await say(pid, c.id, go.text);
    let next = await trpc('plans.next', { projectId: pid, chatId: c.id }, true);
    ok(
        'gate: phase 1 waits on its parity item',
        next.action === 'stopped' && /Phase 1 waits on parity item C1 \(open\)/.test(next.reason),
        next
    );
    plan = (await trpc('plans.list', { projectId: pid, chatId: c.id }))[0];
    ok('gate: the reason is kept on the plan', /parity item C1/.test(plan.stopped || ''), plan.stopped);

    // The evidence rule through the Compare tab's action.
    const noEvidence = await refused('plans.markItem', {
        projectId: pid,
        plan: '.plans/hr.md',
        item: 'C1',
        status: 'pass',
        note: 'looks right',
    });
    ok('markItem: a look item needs evidence', /needs evidence/.test(noEvidence), noEvidence);
    ok(
        'markItem: only .plans/ files',
        /Plans live in/.test(
            await refused('plans.markItem', { projectId: pid, plan: '../x.md', item: 'C1', status: 'pass', note: 'x' })
        )
    );
    const fake = await refused('plans.markItem', {
        projectId: pid,
        plan: '.plans/hr.md',
        item: 'C1',
        status: 'pass',
        evidence: 'cmp-20261128000000-abcdef',
        note: 'x',
    });
    ok('markItem: evidence that does not exist', /No evidence/.test(fake), fake);
    const shot = keepScreenshot(
        PROJ,
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    );
    const failedMark = await trpc(
        'plans.markItem',
        {
            projectId: pid,
            plan: '.plans/hr.md',
            item: 'C1',
            status: 'fail',
            evidence: shot,
            note: 'search is left-aligned',
        },
        true
    );
    ok('markItem fail: phase 1 still blocked', failedMark.gate.blocking[0]?.status === 'fail', failedMark);
    next = await trpc('plans.next', { projectId: pid, chatId: c.id }, true);
    ok('gate: a failed item stops it', next.action === 'stopped' && /C1 \(fail\)/.test(next.reason), next);
    await trpc(
        'plans.markItem',
        {
            projectId: pid,
            plan: '.plans/hr.md',
            item: 'C1',
            status: 'pass',
            evidence: shot,
            note: 'header matches after the fix',
        },
        true
    );
    plan = (await trpc('plans.list', { projectId: pid, chatId: c.id }))[0];
    ok(
        'the view: status and evidence of the check',
        plan.parity[0].status === 'pass' &&
            plan.parity[0].check?.evidence === shot &&
            plan.parity[0].check?.note === 'header matches after the fix',
        plan.parity[0]
    );
    ok('a parity result is not a change since approval', plan.changedSinceApproval === false);

    // Passed: the build goes on to phase 2.
    next = await trpc('plans.next', { projectId: pid, chatId: c.id }, true);
    ok('gate: passed, phase 2 next', next.action === 'continue' && next.phase === '2', next);

    // The last phase also waits on the untagged item.
    await say(pid, c.id, next.text);
    next = await trpc('plans.next', { projectId: pid, chatId: c.id }, true);
    ok(
        'gate: the last phase waits on untagged items',
        next.action === 'stopped' && /Phase 2 waits on parity item C2 \(open\)/.test(next.reason),
        next
    );
    await trpc(
        'plans.markItem',
        { projectId: pid, plan: '.plans/hr.md', item: 'C2', status: 'n/a', note: 'cases have no record page yet' },
        true
    );
    next = await trpc('plans.next', { projectId: pid, chatId: c.id }, true);
    ok('gate: n/a lets the plan complete', next.action === 'done', next);

    // Evidence images, the saved list, routes and the reuse report.
    // An <img> sends the run cookie only (no CSRF header), like the reference images.
    const img = await fetch(`${srv.url}/api/compare/${pid}/${shot}/live.png`, { headers: { cookie: H.cookie } });
    ok(
        'evidence image served to an <img> (cookie only)',
        img.status === 200 && img.headers.get('content-type') === 'image/png'
    );
    const bad = await fetch(`${srv.url}/api/compare/${pid}/${shot}/../../x.png`, { headers: H });
    const bad2 = await fetch(`${srv.url}/api/compare/${pid}/nope/live.png`, { headers: H });
    ok('evidence route refuses other paths and ids', bad.status === 404 && bad2.status === 404);
    const list = await trpc('compare.list', { projectId: pid });
    ok(
        'compare.list has the kept screenshot',
        list.some((x: any) => x.id === shot && x.kind === 'shot'),
        list
    );
    ok(
        'compare.routes reads portal.mjs',
        JSON.stringify(await trpc('compare.routes', { projectId: pid })) === '["home","cases"]'
    );
    const reuse = await trpc('compare.reuse', { projectId: pid });
    ok('compare.reuse comes from rpf', reuse?.placements?.reusePercent === 75 && reuseCalls === 1, reuse);
    ok(
        'compare.run without rpf says so',
        /needs rpf forge/.test(await refused('compare.run', { projectId: pid, ref: 'esc-home' }))
    );
    ok('the plan file kept the check lines', (readFileSync(file, 'utf8').match(/> check:/g) || []).length === 2);
} catch (e) {
    failed++;
    console.log('FAIL  threw', e);
} finally {
    await srv.close();
    rmSync(TMP, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
