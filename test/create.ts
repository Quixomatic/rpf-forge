/**
 * New-project wizard tests (F7, no instance): the `wizard.*` API over the scripted create engine (mock-create.ts):
 * preflight and its refusal codes, the slug check, the folder default, the dry-run plan, create → pull → the project
 * registered, the Pull start, and Retry pull after a failed pull. The wizard's answer shapes are checked against
 * forge-core's own answers schema and createRequest, the functions `rpf init` uses.
 *
 *   bun run test/create.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startForge, type ForgeCore } from '#src/server/index.ts';
import { mockCreateEngine } from '#src/server/mock-create.ts';
// forge-core is typechecked by its own package (a looser config); load it untyped here.
const INIT = '@quixomatic/rpf-core/create/init.ts';
const { answersProblems, createRequest, invalidAnswers }: any = await import(INIT);

let failed = 0;
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};

const TMP = mkdtempSync(join(tmpdir(), 'forge-create-'));
const HOME = join(TMP, 'home');
const PORTALS = join(TMP, 'portals');
const mem = new Map<string, Record<string, string>>();
const core: ForgeCore = {
    version: '0.0.0-test',
    home: HOME,
    secrets: {
        get: (e) => ({ ...(mem.get(e) || {}) }),
        set: (e, s) => (Object.keys(s).length ? mem.set(e, s) : mem.delete(e)) && undefined,
        describe: () => ({ file: 'memory', keySource: 'test' }),
    },
    findWorkspace: () => '',
    workspaceFacts: (dir) =>
        existsSync(join(dir, 'forge.workspace.json')) ? { instances: ['https://mock.service-now.com'] } : null,
    mcpCommand: () => ({ command: 'false', args: [] }),
    agentGuide: () => '',
    create: mockCreateEngine({ stepMs: 0 }),
};
const srv = await startForge({ core, appDir: join(TMP, 'noapp') });
const state = JSON.parse(readFileSync(join(HOME, 'forge-server.json'), 'utf8'));
const H = {
    cookie: `forge_run=${state.run}; forge_csrf=${state.csrf}`,
    'x-forge-token': state.csrf,
    'content-type': 'application/json',
};

/** tRPC call; returns { data } or { error }. */
async function call(path: string, input?: unknown, mutation = false): Promise<{ data?: any; error?: string }> {
    const url =
        `${srv.url}/api/trpc/${path}` +
        (mutation || input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`);
    const r = await fetch(url, {
        method: mutation ? 'POST' : 'GET',
        headers: H,
        body: mutation ? JSON.stringify(input ?? {}) : undefined,
    });
    const j: any = await r.json();
    return j.error ? { error: j.error.message } : { data: j.result.data };
}
const trpc = async (path: string, input?: unknown, mutation = false) => {
    const r = await call(path, input, mutation);
    if (r.error) throw new Error(`${path}: ${r.error}`);
    return r.data;
};
/** Waits for a job to leave `running`. */
async function settle(id: string): Promise<any> {
    for (let i = 0; i < 100; i++) {
        const j = await trpc('wizard.job', { id });
        if (j.state !== 'running') return j;
        await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('job did not finish');
}
const extras = { prettierrc: true, gitignore: true, readme: true, skills: false, git: false };

try {
    const c0 = await trpc('wizard.context');
    ok('context: first run with nothing set up', c0.available && c0.firstRun && !c0.onboarded);
    await trpc('settings.setProjectsHome', { path: PORTALS }, true);

    // Preflight and refusals.
    const pre = await trpc('wizard.preflight', { profile: 'dev' });
    ok('preflight: apps and set creation', pre.apps.length === 6 && pre.canCreateSets && pre.user === 'dana.reyes');
    // Every kind of owner, with a label and a badge; the two global applications share the scope name `global`.
    const g1 = pre.apps.find((a: any) => a.id === 'g1');
    const g2 = pre.apps.find((a: any) => a.id === 'g2');
    const pg = pre.apps.find((a: any) => a.id === 'global');
    ok(
        'preflight: global apps by id, labeled and badged',
        g1?.kind === 'global-app' &&
            g1.label === 'HR Portal · Global app' &&
            g1.badge === 'Global app' &&
            g2?.scope === 'global' &&
            g2.label === 'Facilities · Global app' &&
            pg?.kind === 'global' &&
            pg.label === 'Global (no application)' &&
            !pre.apps.some((a: any) => a.label === 'global'),
        JSON.stringify(pre.apps.map((a: any) => [a.id, a.kind, a.label]))
    );
    const gsets = await trpc('wizard.updateSets', { profile: 'dev', appId: 'g1' });
    ok(
        "update sets: a global app's Default comes marked not writable",
        gsets.some((s: any) => s.isDefault && s.writable === false) &&
            gsets.some((s: any) => !s.isDefault && s.writable !== false)
    );
    const off = await call('wizard.preflight', { profile: 'off' });
    ok('preflight: Forge off comes with its code', /^forge_mcp_disabled: /.test(off.error || ''), off.error);
    const sets = await trpc('wizard.updateSets', { profile: 'dev', appId: 'a1' });
    ok(
        'update sets: the remembered one is listed',
        sets.some((s: any) => s.remembered)
    );

    // Slug, folder.
    const taken = await trpc('wizard.slug', { profile: 'dev', slug: 'starter' });
    ok('slug: taken with a suggestion', !taken.available && taken.suggestion === 'starter-2');
    ok('slug: free', (await trpc('wizard.slug', { profile: 'dev', slug: 'hr-hub' })).available);
    const f = await trpc('wizard.folder', { slug: 'hr-hub' });
    ok('folder: under the projects folder, empty', f.folder === join(PORTALS, 'hr-hub') && f.empty);
    const rel = await call('wizard.folder', { path: 'relative/x' });
    ok('folder: relative paths refused', /bad_answers/.test(rel.error || ''));

    // The answers the wizard sends (components/new-project.tsx answersOf) fit rpf init's schema and request.
    const answers = {
        app: 'x_acme_crm',
        updateSet: { create: 'HR Hub (React Portal)' },
        name: 'HR Hub',
        slug: 'hr-hub',
        source: { kind: 'template', portal: 'starter' },
        theme: { color: '#2563eb', tint: 'neutral', contrast: 'AA' },
        brand: { icon: 'briefcase' },
    };
    ok('answers: valid for rpf init', answersProblems(answers).length === 0 && invalidAnswers(answers).length === 0);
    const body = createRequest(answers as any, {
        tokens: { light: {}, dark: {} } as any,
        updateSetRef: 's1',
        dryRun: true,
    });
    ok('answers: create request', body.slug === 'hr-hub' && (body.source as any).portal === 'starter' && !!body.theme);
    const copy = {
        app: 'x_acme_crm',
        updateSet: 's1',
        name: 'Copy',
        slug: 'copy-1',
        source: { kind: 'portal', portal: 'starter', pages: 'none' },
    };
    ok(
        'answers: a copy without pages',
        answersProblems(copy).length === 0 &&
            (createRequest(copy as any, { updateSetRef: 's1', dryRun: true }).include as any)?.pages === 'none'
    );

    // Plan.
    const plan = await trpc('wizard.plan', { profile: 'dev', answers, folder: f.folder, extras }, true);
    ok(
        'plan: hash, new set, counts, local steps',
        !!plan.plan.hash && plan.updateSet.isNew && plan.counts.length > 0 && plan.local[0].startsWith('pull hr-hub')
    );
    // Global applications and plain Global: by id, a namespace, a named set, and the planned dependency.
    const gAnswers = { ...answers, app: 'g1', slug: 'hr-global', updateSet: 's6' };
    const gNoNs = await call(
        'wizard.plan',
        { profile: 'dev', answers: gAnswers, folder: join(TMP, 'g'), extras },
        true
    );
    ok(
        'plan: a global app without a namespace is refused',
        /^bad_answers: .*namespace/.test(gNoNs.error || ''),
        gNoNs.error
    );
    const gDef = await call(
        'wizard.plan',
        {
            profile: 'dev',
            answers: { ...gAnswers, namespace: 'hr-portal', updateSet: 's5' },
            folder: join(TMP, 'g'),
            extras,
        },
        true
    );
    ok('plan: a Default set of a global app is refused', /Default update set/.test(gDef.error || ''), gDef.error);
    const gPlan = await trpc(
        'wizard.plan',
        { profile: 'dev', answers: { ...gAnswers, namespace: 'hr-portal' }, folder: join(TMP, 'g'), extras },
        true
    );
    ok(
        'plan: a global app by id, labeled, with its namespace and dependency line',
        gPlan.app.id === 'g1' &&
            gPlan.app.label === 'HR Portal · Global app' &&
            gPlan.namespace === 'hr-portal' &&
            /HR Portal · Global app gets a dependency on React Portal 1\.95\.0/.test(gPlan.dependency),
        JSON.stringify(gPlan).slice(0, 400)
    );
    const pgPlan = await trpc(
        'wizard.plan',
        {
            profile: 'dev',
            answers: { ...answers, app: 'global', slug: 'hr-plain', namespace: 'hr', updateSet: 's9' },
            folder: join(TMP, 'pg'),
            extras,
        },
        true
    );
    ok(
        'plan: plain Global by `global`, no dependency',
        pgPlan.app.kind === 'global' && pgPlan.app.label === 'Global (no application)' && !pgPlan.dependency,
        JSON.stringify(pgPlan.app)
    );
    mkdirSync(join(TMP, 'busy'), { recursive: true });
    writeFileSync(join(TMP, 'busy', 'x.txt'), 'x');
    const busy = await call('wizard.plan', { profile: 'dev', answers, folder: join(TMP, 'busy'), extras }, true);
    ok('plan: a non-empty folder is refused', /^folder_not_empty: /.test(busy.error || ''), busy.error);

    // Create → pull → project.
    const run = await trpc(
        'wizard.run',
        { profile: 'dev', answers, folder: f.folder, extras, planHash: plan.plan.hash },
        true
    );
    const job = await settle(run.jobId);
    ok(
        'run: done with a log',
        job.state === 'done' && job.log.some((l: string) => /Creating the update set/.test(l)),
        JSON.stringify(job)
    );
    ok(
        'run: workspace written with extras',
        existsSync(join(f.folder, 'forge.workspace.json')) && existsSync(join(f.folder, '.prettierrc.json'))
    );
    const projects = await trpc('projects.list');
    ok(
        'run: the folder is a project',
        !!job.projectId && projects.some((p: any) => p.id === job.projectId && p.path === f.folder)
    );
    ok('context: no longer a first run', !(await trpc('wizard.context')).firstRun);

    // Pull start.
    const pf = join(PORTALS, 'starter-files');
    const pj = await settle(
        (await trpc('wizard.pull', { profile: 'dev', portal: 'starter', folder: pf, updateSet: 's1', extras }, true))
            .jobId
    );
    ok('pull: done, registered', pj.state === 'done' && existsSync(join(pf, 'portal.mjs')) && !!pj.projectId);

    // A failed pull after a good create, then Retry pull.
    const failAnswers = { ...answers, name: 'Fail pull test', slug: 'fail-pull-test', updateSet: 's1' };
    const ff = join(PORTALS, 'fail-pull-test');
    const fplan = await trpc('wizard.plan', { profile: 'dev', answers: failAnswers, folder: ff, extras }, true);
    const fj = await settle(
        (
            await trpc(
                'wizard.run',
                { profile: 'dev', answers: failAnswers, folder: ff, extras, planHash: fplan.plan.hash },
                true
            )
        ).jobId
    );
    ok(
        'pull failed: the job keeps the draft',
        fj.state === 'pull_failed' && /timed out/.test(fj.error || '') && !fj.projectId
    );
    const retry = await trpc('wizard.retryPull', { jobId: fj.id }, true);
    const rj = await settle(retry.jobId);
    ok(
        'retry pull: done and registered',
        rj.state === 'done' && !!rj.projectId && existsSync(join(ff, 'forge.workspace.json'))
    );
    const again = await call('wizard.retryPull', { jobId: fj.id }, true);
    ok('retry pull: nothing left to retry', !!again.error);

    // Component start (.plans/component-workspaces.md §6): the app's components, then a component workspace.
    const cpre = await trpc('wizard.preflight', { profile: 'dev' });
    ok('component: preflight reports the feature', cpre.componentWorkspaces === true);
    const comps = await trpc('wizard.components', { profile: 'dev', appId: 'a1' });
    ok(
        'component: the app components, normalized',
        Array.isArray(comps) && comps.length === 2 && comps[0].uniqueId === 'x_acme_crm/order-card' && !!comps[0].kind
    );
    const cf = join(PORTALS, 'crm-components');
    const cj = await settle(
        (
            await trpc(
                'wizard.startComponents',
                {
                    profile: 'dev',
                    app: 'a1',
                    components: ['x_acme_crm/order-card'],
                    newComponent: { id: 'x_acme_crm/new-card', kind: 'widget' },
                    folder: cf,
                    updateSet: { create: 'CRM components' },
                    extras,
                },
                true
            )
        ).jobId
    );
    const cman = existsSync(join(cf, 'forge.workspace.json'))
        ? JSON.parse(readFileSync(join(cf, 'forge.workspace.json'), 'utf8'))
        : null;
    const cinst: any = cman ? Object.values(cman.instances)[0] : null;
    ok(
        'component: done and registered as a project',
        cj.state === 'done' &&
            !!cj.projectId &&
            cman &&
            cman.kind === 'component' &&
            !existsSync(join(cf, 'portal.mjs')),
        JSON.stringify(cj)
    );
    ok(
        'component: the new set and both components',
        !!cinst &&
            cinst.updateSet.name === 'CRM components' &&
            cinst.components.join() === 'x_acme_crm/new-card,x_acme_crm/order-card'
    );
    const bad = await call(
        'wizard.startComponents',
        { profile: 'dev', app: 'a1', components: ['Not An Id'], folder: join(PORTALS, 'x'), updateSet: 's1', extras },
        true
    );
    ok('component: a malformed id is refused', !!bad.error);
    // A global application: a namespace of its own is required and recorded in the manifest.
    const cNoNs = await call(
        'wizard.startComponents',
        {
            profile: 'dev',
            app: 'g2',
            components: [],
            folder: join(PORTALS, 'g2-nons'),
            updateSet: { create: 'F' },
            extras,
        },
        true
    );
    const cNoNsJob = cNoNs.data ? await settle(cNoNs.data.jobId) : null;
    ok(
        'component: a global app without a namespace is refused',
        !!cNoNs.error || (cNoNsJob && cNoNsJob.state !== 'done'),
        JSON.stringify(cNoNsJob || cNoNs)
    );
    const gf = join(PORTALS, 'facilities-components');
    const gj = await settle(
        (
            await trpc(
                'wizard.startComponents',
                {
                    profile: 'dev',
                    app: 'g2',
                    namespace: 'facilities',
                    components: [],
                    newComponent: { id: 'facilities/desk-map', kind: 'widget' },
                    folder: gf,
                    updateSet: { create: 'Facilities components' },
                    extras,
                },
                true
            )
        ).jobId
    );
    const gman = existsSync(join(gf, 'forge.workspace.json'))
        ? JSON.parse(readFileSync(join(gf, 'forge.workspace.json'), 'utf8'))
        : null;
    const ginst: any = gman ? Object.values(gman.instances)[0] : null;
    ok(
        'component: a global app by id, its namespace and kind recorded',
        gj.state === 'done' &&
            gman?.namespace === 'facilities' &&
            ginst?.app.id === 'g2' &&
            ginst.app.kind === 'global-app',
        JSON.stringify(gman)
    );
    const again2 = await settle(
        (
            await trpc(
                'wizard.startComponents',
                {
                    profile: 'dev',
                    app: 'a1',
                    components: ['x_acme_crm/order-card'],
                    folder: cf,
                    updateSet: 's1',
                    extras,
                },
                true
            )
        ).jobId
    );
    ok(
        'component: a non-empty folder fails the job',
        again2.state === 'failed' && /not empty/.test(again2.error || '')
    );

    // Without the create API (an rpf build that lacks it), the wizard says so.
    ok('context: available', (await trpc('wizard.context')).available);
} catch (e) {
    failed++;
    console.log('FAIL  threw', e);
} finally {
    await srv.close();
    rmSync(TMP, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
