/**
 * Plans in Forge (.plans/forge-portal-builder.md §6, B4), BYOK path, with the development replay model (no network):
 * a plan file written with write_file is recognized and recorded on the chat, its checks come back in the write's
 * result and block Approve, "Approve anyway" records the problems, Approve sends the reference app's prefix with the
 * path and the phase, auto-continue goes on after a progress-only edit and stops on a real change, "Pause after each
 * phase" stops it, a second plan supersedes the first, plan mode removes the write tools and saves propose_plan's plan
 * to .plans/, Plan Ready shows in the chat list, and review comments reach the model as context records.
 *
 *   bun run test/plans.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startForge, type ForgeCore } from '#src/server/index.ts';
import { MOCK_PLAN, MOCK_PLAN_CLEAN } from '#src/server/agent/mock.ts';
import { asksTheUser } from '#src/server/plans.ts';
import { withReviewComments } from '#src/client/lib/review-comments.ts';
import { chatStatus } from '#src/client/components/sidebar-card.tsx';

process.env.FORGE_MOCK_DELAY_MS = '0';
let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(
        `${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra).slice(0, 400)})` : ''}`
    );
};

const TMP = mkdtempSync(join(tmpdir(), 'forge-plans-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
mkdirSync(PROJ, { recursive: true });
writeFileSync(join(PROJ, 'README.md'), '# Plans test\n');

const core: ForgeCore = {
    version: 'plans-test',
    home: HOME,
    secrets: null,
    findWorkspace: () => '',
    workspaceFacts: () => null,
    mcpCommand: () => ({ command: 'false', args: [] }),
    agentGuide: () => '',
    // What rpf's planContext would say for an instance with these two patterns and no references.
    planContext: async () => ({ patternIds: ['home-search', 'list-page'], referenceIds: [] }),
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

/** One turn with the replay model; returns its stream chunks. */
async function say(pid: string, chatId: string, text: string): Promise<any[]> {
    const r = await fetch(`${srv.url}/api/chat`, {
        method: 'POST',
        headers: H,
        body: JSON.stringify({
            projectId: pid,
            chatId,
            message: { id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] },
        }),
    });
    const body = await r.text();
    if (!r.ok) throw new Error(body);
    // The run's last save happens as the stream closes: wait until the chat is free.
    for (let i = 0; i < 100 && (await trpc('chats.get', { projectId: pid, chatId })).running; i++)
        await new Promise((res) => setTimeout(res, 20));
    return body
        .split('\n')
        .filter((l) => l.startsWith('data: {'))
        .map((l) => JSON.parse(l.slice(6)));
}
const textOf = (chunks: any[]) =>
    chunks
        .filter((x) => x.type === 'text-delta')
        .map((x) => x.delta)
        .join('');

/**
 * A chat's record file under Forge's home (projects/<project>/chats/<id>.json).
 * @param home Forge's home folder
 * @param chatId the chat
 */
function findChatFile(home: string, chatId: string): string {
    for (const p of readdirSync(join(home, 'projects'))) {
        const f = join(home, 'projects', p, 'chats', `${chatId}.json`);
        if (existsSync(f)) return f;
    }
    throw new Error(`no chat file for ${chatId}`);
}

/** Expects a tRPC call to fail; returns its message. */
async function refused(path: string, input: unknown): Promise<string> {
    try {
        await trpc(path, input, true);
        return '';
    } catch (e) {
        return (e as Error).message;
    }
}

try {
    const pid = (await trpc('projects.list'))[0].id;
    await trpc('settings.saveConnection', { connection: { id: 'mock', kind: 'mock', name: 'Replay' } }, true);
    await trpc('settings.setDefault', { which: 'chat', model: { connectionId: 'mock', model: 'replay' } }, true);
    const c = await trpc('chats.create', { projectId: pid }, true);

    // 1. Recognition from a normal write_file, with the checks in the write's result.
    let chunks = await say(pid, c.id, 'write plan replay');
    const wrote = chunks.find((x) => x.type === 'tool-output-available' && x.output?.path === '.plans/replay.md');
    ok('write_file of a plan file carries the plan checks', wrote?.output?.plan?.errors === 1, wrote?.output);
    ok(
        'the check text names the unchecked query',
        /check it with data_query in this chat/.test(wrote?.output?.plan?.report || ''),
        wrote?.output?.plan
    );
    ok('the agent saw the checks', /Plan checks: 1 errors/.test(textOf(chunks)), textOf(chunks));
    let plans = await trpc('plans.list', { projectId: pid, chatId: c.id });
    ok('one plan record on the chat', plans.length === 1 && plans[0].path === '.plans/replay.md', plans);
    let p = plans[0];
    ok('it is a draft from a file', p.status === 'draft' && p.source === 'file' && p.turns.length === 1);
    ok('the card gets the title and phases from the file', p.title === 'Replay portal' && p.phases.length === 2);
    ok('the problem is the unchecked query', p.errors === 1 && p.problems[0].code === 'query_unchecked', p.problems);

    // Plan Ready: a draft the newest turn wrote, nothing waiting.
    let row = (await trpc('chats.list', { projectId: pid })).find((x: any) => x.id === c.id);
    ok('Plan Ready in the chat list', row?.planReady === true, row);
    ok('the sidebar shows Plan Ready', chatStatus({ ...row, projectId: pid }, false).status === 'plan');

    // 2. Errors block Approve; Approve anyway records them and sends phase 1.
    const msg = await refused('plans.approve', { projectId: pid, chatId: c.id, planId: p.id });
    ok('Approve is refused while problems remain', /1 problem block Approve/.test(msg), msg);
    const any = await trpc('plans.approve', { projectId: pid, chatId: c.id, planId: p.id, anyway: true }, true);
    ok(
        'Approve anyway: the prefix with the path and phase 1',
        any.chatId === c.id && any.text.startsWith('PLEASE IMPLEMENT PHASE 1 OF THIS PLAN (.plans/replay.md):\n'),
        any.text.slice(0, 80)
    );
    ok('the plan follows the prefix', any.text.includes('### Phase 2: Cases'));
    p = (await trpc('plans.list', { projectId: pid, chatId: c.id }))[0];
    ok('approved anyway: the problems are kept', p.approvedAnyway?.length === 1 && p.status === 'implementing');
    ok('approvedHash is the file hash', typeof p.approvedHash === 'string' && p.approvedHash.length === 64);
    row = (await trpc('chats.list', { projectId: pid })).find((x: any) => x.id === c.id);
    ok('Plan Ready clears once approved', row?.planReady === false);

    // 3. Building phase 1 ticks its boxes (progress only): auto-continue sends phase 2.
    chunks = await say(pid, c.id, any.text);
    ok('the build turn ticked phase 1', /Phase 1 is done/.test(textOf(chunks)), textOf(chunks));
    const ticked = readFileSync(join(PROJ, '.plans', 'replay.md'), 'utf8');
    ok('the file has phase 1 ticked', /- \[x\] P1\.1/.test(ticked) && /- \[x\] P1\.2/.test(ticked));
    p = (await trpc('plans.list', { projectId: pid, chatId: c.id }))[0];
    ok('checkbox-only edits are not a change since approval', p.changedSinceApproval === false, p);
    ok('checkbox-only edits have no revision to show', p.revision === null, p.revision);
    let next = await trpc('plans.next', { projectId: pid, chatId: c.id }, true);
    ok(
        'auto-continue: phase 2 next',
        next.action === 'continue' && next.text.startsWith('CONTINUE WITH PHASE 2 OF THIS PLAN (.plans/replay.md):\n'),
        next
    );

    const afterFirst: string = next.text;

    // 4. A real edit after approval stops auto-continue at the boundary.
    chunks = await say(pid, c.id, 'revise plan replay');
    p = (await trpc('plans.list', { projectId: pid, chatId: c.id }))[0];
    ok('a real edit is a change since approval', p.changedSinceApproval === true);
    ok(
        'the revision names the changed phase and diffs the item against the approved copy',
        p.revision?.label === 'changed phase 2' &&
            p.revision.lines.some((l: any) => l.kind === '-' && l.text === '- [ ] P2.1 Cases list') &&
            p.revision.lines.some((l: any) => l.kind === '+' && l.text === '- [ ] P2.1 Cases list with filters') &&
            p.revision.lines.length === 2,
        p.revision
    );
    next = await trpc('plans.next', { projectId: pid, chatId: c.id }, true);
    ok('auto-continue does not follow an unrelated turn', next.action === 'none', next);
    chunks = await say(pid, c.id, next.text || 'PLEASE IMPLEMENT PHASE 2 OF THIS PLAN (.plans/replay.md):\n' + ticked);
    next = await trpc('plans.next', { projectId: pid, chatId: c.id }, true);
    ok(
        'a changed plan stops auto-continue',
        next.action === 'stopped' && /changed since approval/.test(next.reason),
        next
    );
    p = (await trpc('plans.list', { projectId: pid, chatId: c.id }))[0];
    ok('the stop reason is on the plan', /changed since approval/.test(p.stopped || ''));
    const phaseMsg = await refused('plans.buildPhase', { projectId: pid, chatId: c.id, planId: p.id });
    ok('Build phase is refused until approved again', /approve it again/.test(phaseMsg), phaseMsg);

    // 5. A second plan file supersedes the first.
    chunks = await say(pid, c.id, 'write checked plan second');
    plans = await trpc('plans.list', { projectId: pid, chatId: c.id });
    const first = plans.find((x: any) => x.path === '.plans/replay.md');
    const second = plans.find((x: any) => x.path === '.plans/second.md');
    ok('the second plan is a draft', second?.status === 'draft');
    ok('the first is superseded only while not being built', first?.status === 'implementing', first?.status);
    ok('the clean plan has no errors', second?.errors === 0, second?.problems);

    // 6. A clean plan approves directly; "Pause after each phase" stops after phase 1.
    await trpc('plans.setPause', { projectId: pid, chatId: c.id, planId: second.id, pause: true }, true);
    const go = await trpc('plans.approve', { projectId: pid, chatId: c.id, planId: second.id }, true);
    ok('a clean plan approves without anyway', go.phase === '1' && !go.text.includes('PHASE 2'));
    plans = await trpc('plans.list', { projectId: pid, chatId: c.id });
    ok(
        'approving it leaves one plan being built in the chat: the earlier build is superseded',
        plans.filter((x: any) => x.status === 'implementing').length === 1 &&
            plans.find((x: any) => x.path === '.plans/replay.md')?.status === 'superseded',
        plans.map((x: any) => [x.path, x.status])
    );
    await say(pid, c.id, go.text);
    next = await trpc('plans.next', { projectId: pid, chatId: c.id }, true);
    ok(
        'Pause after each phase stops at the boundary',
        next.action === 'stopped' && /Paused after phase 1/.test(next.reason),
        next
    );
    const resume = await trpc('plans.buildPhase', { projectId: pid, chatId: c.id, planId: second.id }, true);
    ok(
        'Build phase 2 on demand',
        resume.phase === '2' && resume.text.startsWith('RESUME BUILDING PHASE 2 OF THIS PLAN (.plans/second.md):\n')
    );
    ok(
        'Approve, auto-continue and Build each say they are no approval to push',
        [any.text, afterFirst, resume.text].every((t) => /never approval to push/.test(t.split('\n')[1]))
    );
    await say(pid, c.id, resume.text);
    next = await trpc('plans.next', { projectId: pid, chatId: c.id }, true);
    ok('the last phase completes the plan', next.action === 'done', next);
    p = (await trpc('plans.list', { projectId: pid, chatId: c.id })).find((x: any) => x.id === second.id);
    ok('completed', p.status === 'completed');
    // R8: a later build carries only its phase's section; a plan with every phase ticked sends nothing.
    ok(
        'Build phase 2 sends that phase section and the path, not the whole plan again',
        resume.text.includes("Phase 2's section of .plans/second.md") &&
            /### Phase 2/.test(resume.text) &&
            !/### Phase 1/.test(resume.text),
        resume.text
    );
    const doneAgain = await trpc('plans.approve', { projectId: pid, chatId: c.id, planId: second.id }, true);
    ok(
        'Approve on a plan whose phases are all ticked sends nothing and says so',
        doneAgain.done === 'Every phase is done' && doneAgain.text === '',
        doneAgain
    );
    const buildDone = await trpc('plans.buildPhase', { projectId: pid, chatId: c.id, planId: second.id }, true);
    ok(
        'Build on it sends nothing either',
        buildDone.done === 'Every phase is done' && buildDone.text === '',
        buildDone
    );

    // 6b. A phase's workspace_check (B9 run A): records pointing at pages a later phase creates don't stop the build;
    // any other problem does, and the card then offers the next unfinished phase, not the finished one.
    {
        const REASON =
            'apply_workspace refused (chunk 1 of 1): item:primary/Main/Cases: page: @page:cases is not created by this request';
        /** Appends a workspace_check result to the chat's last assistant message (the replay model has no such tool). */
        const injectCheck = (chatId: string, problems: string[]) => {
            const f = findChatFile(HOME, chatId);
            const rec = JSON.parse(readFileSync(f, 'utf8'));
            const last = rec.messages.at(-1);
            last.parts.push({
                type: 'tool-workspace_check',
                toolCallId: `wc-${Date.now()}`,
                state: 'output-available',
                input: {},
                output: { ok: false, problems, instance: { push: { refused: true, reason: REASON } } },
            });
            writeFileSync(f, JSON.stringify(rec));
        };
        /** A chat with an approved plan whose phase 2 builds the `cases` page, phase 1 built. */
        const built = async (slug: string) => {
            const gc = await trpc('chats.create', { projectId: pid }, true);
            await say(pid, gc.id, `write checked plan ${slug}`);
            const file = join(PROJ, '.plans', `${slug}.md`);
            writeFileSync(
                file,
                readFileSync(file, 'utf8').replace('P2.1 Cases list', 'P2.1 Cases list (`cases` page)')
            );
            const gp = (await trpc('plans.list', { projectId: pid, chatId: gc.id }))[0];
            const start = await trpc('plans.approve', { projectId: pid, chatId: gc.id, planId: gp.id }, true);
            await say(pid, gc.id, start.text);
            return { chatId: gc.id, planId: gp.id };
        };

        const a = await built('gate-forward');
        injectCheck(a.chatId, [`push refused: ${REASON}`]);
        next = await trpc('plans.next', { projectId: pid, chatId: a.chatId }, true);
        ok(
            'a page a later phase creates does not stop auto-continue',
            next.action === 'continue' && next.phase === '2',
            next
        );

        const b = await built('gate-blocking');
        injectCheck(b.chatId, ['1 file(s) not Prettier-formatted', `push refused: ${REASON}`]);
        next = await trpc('plans.next', { projectId: pid, chatId: b.chatId }, true);
        ok(
            'another problem stops it, named in the reason',
            next.action === 'stopped' && /Prettier/.test(next.reason) && !/page:cases/.test(next.reason),
            next
        );
        const bp = (await trpc('plans.list', { projectId: pid, chatId: b.chatId }))[0];
        ok('the stopped plan still points at the finished phase 1', bp.phase === '1' && bp.phases[0].done, bp);
        ok('the card offers the next unfinished phase', bp.nextPhase === '2', bp.nextPhase);
        const again = await trpc('plans.buildPhase', { projectId: pid, chatId: b.chatId, planId: b.planId }, true);
        ok('Build phase sends phase 2, not the finished phase 1', again.phase === '2' && /PHASE 2 OF/.test(again.text));
    }

    // 6c. A build turn that ends with a question in plain text stops the build.
    {
        const asks = [
            'Phase 1 is done.\n\nShould the list show closed cases too?',
            'Two things:\n\n1. Which table holds the cases?\n2. Who may see them?\n\nI left both as they were.',
            'Phase 1 is done. **Do you want tiles or a list?**',
            'I have two options for the header.\n\nPlease confirm which one to use.',
            'Tell me which table to read and I will go on.',
            "I'm waiting for your answer before the next phase.",
            'Which field is it, `state` or `status`? I used `state` for now.',
        ];
        const statements = [
            '',
            'Phase 1 is done.',
            'Phase 1 is done.\n\nLet me know if you want changes.',
            "Phase 1 is done. Let me know what you think, or if you'd like another color.",
            'I used `a ? b : c` and https://example.com/?q=1 as before.',
            'Done.\n\n```ts\n// is this right?\nconst a = 1;\n```',
            '## What changed?\n\nThe list has filters.',
            'Should it sort? I decided it should.\n\nThe list sorts by date.\n\nPhase 1 is done.',
            'When you choose a row, the panel opens.',
        ];
        for (const t of asks) ok(`asks: ${t.slice(-50).replace(/\n/g, ' ')}`, asksTheUser(t));
        for (const t of statements) ok(`doesn't ask: ${t.slice(-50).replace(/\n/g, ' ')}`, !asksTheUser(t));

        const qc = await trpc('chats.create', { projectId: pid }, true);
        await say(pid, qc.id, 'write checked plan question');
        const qp = (await trpc('plans.list', { projectId: pid, chatId: qc.id }))[0];
        const start = await trpc('plans.approve', { projectId: pid, chatId: qc.id, planId: qp.id }, true);
        await say(pid, qc.id, start.text);
        /** Replaces the closing text of the chat's last turn. */
        const closeWith = (text: string) => {
            const f = findChatFile(HOME, qc.id);
            const rec = JSON.parse(readFileSync(f, 'utf8'));
            rec.messages.at(-1).parts.findLast((x: any) => x.type === 'text').text = text;
            writeFileSync(f, JSON.stringify(rec));
        };
        closeWith('Phase 1 is done.\n\nShould the cases page show closed cases?');
        next = await trpc('plans.next', { projectId: pid, chatId: qc.id }, true);
        ok(
            'a question in plain text stops auto-continue',
            next.action === 'stopped' && /asked you/.test(next.reason),
            next
        );
        closeWith('Phase 1 is done. Let me know if you want changes.');
        next = await trpc('plans.next', { projectId: pid, chatId: qc.id }, true);
        ok('a polite offer alone does not', next.action === 'continue' && next.phase === '2', next);
    }

    // 7. A human edit to the plan file (the Edit button's autosave) counts as a change since approval.
    {
        const c2 = await trpc('chats.create', { projectId: pid }, true);
        await say(pid, c2.id, 'write checked plan human');
        const hp = (await trpc('plans.list', { projectId: pid, chatId: c2.id }))[0];
        await trpc('plans.approve', { projectId: pid, chatId: c2.id, planId: hp.id }, true);
        const f = await trpc('files.read', { projectId: pid, path: '.plans/human.md' });
        await trpc(
            'files.write',
            {
                projectId: pid,
                path: '.plans/human.md',
                content: f.content.replace('Home page', 'Home page with tiles'),
                baseHash: f.hash,
            },
            true
        );
        const after = (await trpc('plans.list', { projectId: pid, chatId: c2.id }))[0];
        ok('a human edit after approval: changed since approval', after.changedSinceApproval === true);
        const f2 = await trpc('files.read', { projectId: pid, path: '.plans/human.md' });
        await trpc(
            'files.write',
            {
                projectId: pid,
                path: '.plans/human.md',
                content: f2.content.replace('Home page with tiles', 'Home page').replace('- [ ] P1.1', '- [x] P1.1'),
                baseHash: f2.hash,
            },
            true
        );
        const back = (await trpc('plans.list', { projectId: pid, chatId: c2.id }))[0];
        ok('a tick after reverting the change is progress only', back.changedSinceApproval === false);

        // Approve and build in a new chat: the record moves there, the build message is for that chat.
        await trpc('plans.approve', { projectId: pid, chatId: c2.id, planId: hp.id }, true).catch(() => null);
        const c3 = await trpc('chats.create', { projectId: pid }, true);
        await say(pid, c3.id, 'write checked plan moved');
        const mp = (await trpc('plans.list', { projectId: pid, chatId: c3.id }))[0];
        const moved = await trpc(
            'plans.approve',
            { projectId: pid, chatId: c3.id, planId: mp.id, newChat: true },
            true
        );
        ok('in a new chat: another chat', moved.chatId !== c3.id);
        const there = await trpc('plans.list', { projectId: pid, chatId: moved.chatId });
        ok('the plan is being built there', there[0]?.status === 'implementing' && there[0].path === '.plans/moved.md');
        const here = (await trpc('plans.list', { projectId: pid, chatId: c3.id }))[0];
        ok('the source plan says where it went', here.handedTo === moved.chatId);
    }

    // 8. Plan mode: write tools absent, propose_plan saved to .plans/ and answered.
    {
        const pm = await trpc('chats.create', { projectId: pid }, true);
        await trpc('chats.setInteractionMode', { projectId: pid, chatId: pm.id, mode: 'plan' }, true);
        const names = textOf(await say(pid, pm.id, 'list tools'))
            .replace(/^Tools: /, '')
            .split(', ');
        ok(
            'plan mode: no write tools',
            !['write_file', 'edit_file', 'rename_path', 'delete_path'].some((n) => names.includes(n)),
            names
        );
        ok(
            'plan mode: propose_plan offered, reads stay',
            names.includes('propose_plan') && names.includes('read_file')
        );
        const build = await trpc('chats.create', { projectId: pid }, true);
        const buildNames = textOf(await say(pid, build.id, 'list tools'))
            .replace(/^Tools: /, '')
            .split(', ');
        ok(
            'build mode: no propose_plan, todo offered',
            !buildNames.includes('propose_plan') && buildNames.includes('todo')
        );
        chunks = await say(pid, pm.id, 'propose plan Mode Plan');
        ok(
            'propose_plan streamed as a tool call',
            chunks.some((x) => x.type === 'tool-input-available' && x.toolName === 'propose_plan')
        );
        const saved = join(PROJ, '.plans', 'mode-plan.md');
        ok(
            'the plan is saved to .plans/<slug>.md with the marker',
            existsSync(saved) && readFileSync(saved, 'utf8').startsWith('<!-- forge-plan -->\n# Mode Plan')
        );
        const rec = await trpc('chats.get', { projectId: pid, chatId: pm.id });
        const part = rec.messages.at(-1).parts.find((x: any) => x.type === 'tool-propose_plan');
        ok(
            'the call is answered with the captured text',
            part?.state === 'output-available' &&
                part.output.path === '.plans/mode-plan.md' &&
                /client captured your proposed plan/.test(part.output.message),
            part
        );
        const mp = (await trpc('plans.list', { projectId: pid, chatId: pm.id }))[0];
        ok('recorded as a plan-mode draft', mp?.source === 'plan-mode' && mp.status === 'draft');
        const go2 = await trpc('plans.approve', { projectId: pid, chatId: pm.id, planId: mp.id }, true);
        const after = await trpc('chats.get', { projectId: pid, chatId: pm.id });
        ok('Approve switches the chat to Build mode', after.interactionMode === 'build' && go2.phase === '1');
        // The next turn is valid (the captured call has a result).
        const t = textOf(await say(pid, pm.id, 'list tools'));
        ok('the next turn runs in Build mode', /write_file/.test(t) && !/propose_plan/.test(t), t.slice(0, 120));
    }

    // 9. Review comments reach the model as context records (the composer appends them to the message).
    {
        const rc = await trpc('chats.create', { projectId: pid }, true);
        const text = withReviewComments('review comments?', [
            {
                id: 'c1',
                filePath: '.plans/replay.md',
                startLine: 3,
                endLine: 3,
                text: 'Drop approvals',
                lines: '## Summary',
            },
        ]);
        const reply = textOf(await say(pid, rc.id, text));
        ok(
            'the model sees the review comment and its file',
            /I see 1 review comment on \.plans\/replay\.md/.test(reply),
            reply
        );
    }

    // Plans outside .plans/ or without the marker are not plans.
    {
        writeFileSync(join(PROJ, 'notes.md'), MOCK_PLAN);
        mkdirSync(join(PROJ, '.plans'), { recursive: true });
        writeFileSync(join(PROJ, '.plans', 'nomarker.md'), MOCK_PLAN_CLEAN.replace('<!-- forge-plan -->\n', ''));
        const all = await trpc('plans.list', { projectId: pid });
        ok(
            'only recorded plans are listed',
            !all.some((x: any) => x.path === 'notes.md' || x.path === '.plans/nomarker.md')
        );
    }
} catch (e) {
    failed++;
    console.log('FAIL  threw', e);
} finally {
    await srv.close();
    rmSync(TMP, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
