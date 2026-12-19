/**
 * Parallel agents (.plans/forge-portal-builder.md §8, §11.1 B7): no live model calls, no instance.
 *
 * - the ownership rules (forge-core): refusals, owns checks, overlap, the plan check's owner warnings;
 * - ownership refusals in Forge's file tools and in the Claude gate (builder, researcher, parent-only paths, pushes,
 *   scaffold), and each child's dev_* calls pinned to its own agent browser page;
 * - BYOK delegate / wait_agents with the replay model: child chats with lineage (never listed, deleted with the
 *   parent), the status record and `subagent` events, overlapping owns refused, the concurrency cap, child usage
 *   rows, approval bubbling (the parent's sidebar row and the child approval answered from the parent), the wake turn;
 * - a replay of a Claude transcript with two task_started children (test/fixtures/claude/subagents).
 *
 *   bun run test/subagents.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startForge, type ForgeCore } from '#src/server/index.ts';
import { childMcpRefusal, makeGate, ownsFromPrompt, type GateChild } from '#src/server/claude/gate.ts';
import { fileTools } from '#src/server/agent/file-tools.ts';
import { childWriteGuard, subagentCapabilities } from '#src/server/subagents.ts';
import { bubbleWait } from '#src/server/store.ts';
import {
    isParentOnly,
    ownershipRefusal,
    ownsOverlap,
    ownsProblem,
    normalizeOwns,
} from '@quixomatic/rpf-core/ownership.ts';
import { checkPlan, parsePlan } from '@quixomatic/rpf-core/plans.ts';

process.env.FORGE_CLAUDE_REPLAY_DELAY_MS = '0';
process.env.FORGE_MOCK_DELAY_MS = '0';
let failed = 0;
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const TMP = mkdtempSync(join(tmpdir(), 'forge-subagents-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
mkdirSync(join(PROJ, 'notes'), { recursive: true });
writeFileSync(join(PROJ, 'README.md'), '# Demo\n');
writeFileSync(join(PROJ, 'portal.mjs'), 'export default { pages: [] };\n');
writeFileSync(join(PROJ, 'notes', 'a.txt'), 'note\n');

try {
    /* ---------------- The rules (forge-core ownership) ---------------- */
    {
        const owns = ['components/@x_hr/card/**'];
        ok('rules: a write inside owns is allowed', ownershipRefusal('components/@x_hr/card/main.tsx', owns) === '');
        ok(
            'rules: a write outside owns is refused',
            /owned by the parent; report it instead/.test(ownershipRefusal('components/@x_hr/list/main.tsx', owns))
        );
        ok(
            'rules: portal.mjs, themes, the manifest and .plans are parent-only',
            ['portal.mjs', 'themes/hr/theme.json', 'forge.workspace.json', '.plans/hr.md'].every(isParentOnly)
        );
        ok(
            'rules: parent-only even when owns covers it',
            /owned by the parent/.test(ownershipRefusal('portal.mjs', ['**']))
        );
        ok('rules: a bare folder means everything below it', normalizeOwns('components/@a/b') === 'components/@a/b/**');
        ok('rules: owns must not be empty', !!ownsProblem([]));
        ok('rules: owns that cover themes are refused', /belongs to the parent/.test(ownsProblem(['themes/**'])));
        ok('rules: owns outside the folder are refused', !!ownsProblem(['../x/**']));
        ok('rules: the whole folder is too broad', /too broad/.test(ownsProblem(['**'])));
        ok('rules: a component folder is fine', ownsProblem(owns) === '');
        ok('rules: the same folder overlaps', !!ownsOverlap(owns, ['components/@x_hr/card/main.tsx']));
        ok('rules: a parent folder overlaps', !!ownsOverlap(owns, ['components/@x_hr/**']));
        ok('rules: sibling folders do not overlap', ownsOverlap(owns, ['components/@x_hr/cards/**']) === '');
        ok(
            'rules: the Owns line of a builder prompt',
            ownsFromPrompt('Owns: components/@a/b/**, components/@a/c\nBuild it.').join(' ') ===
                'components/@a/b/** components/@a/c/**'
        );
        const plan = parsePlan(`<!-- forge-plan -->
# HR

## Phases
### Phase 1: Shell
- [ ] P1.1 Place the card in portal.mjs (owner: card-builder)
- [ ] P1.2 Build @x_hr/card (owner: card-builder)
- [ ] P1.3 Style @x_hr/card (owner: list-builder)
- [ ] P1.4 Theme colors (owner: parent)
`);
        const problems = checkPlan(plan, {} as any);
        ok(
            'plan check: a sub-agent owner on parent-only work warns',
            problems.some((p) => p.code === 'owner_parent_only' && p.message.startsWith('P1.1'))
        );
        ok(
            'plan check: one component given to two sub-agents warns',
            problems.some((p) => p.code === 'owner_overlap' && p.message.includes('@x_hr/card'))
        );
        ok(
            'plan check: the parent may own theme work',
            !problems.some((p) => p.code === 'owner_parent_only' && p.message.startsWith('P1.4'))
        );
        ok(
            'plan check: owner warnings never block Approve',
            problems.every((p) => (p.code.startsWith('owner') ? p.severity === 'warning' : true))
        );
        ok(
            'capabilities: Claude native, BYOK app-owned',
            subagentCapabilities('claude-subscription').origin === 'provider_native' &&
                subagentCapabilities('openai').origin === 'app_owned' &&
                subagentCapabilities('openai').canWaitForSubagents
        );
        ok('sidebar: a child approval bubbles up', bubbleWait(null, [null, 'approval']) === 'approval');
        ok('sidebar: the parent own failure stays when no child waits', bubbleWait('failed', [null]) === 'failed');
    }

    /* ---------------- Ownership in Forge's file tools ---------------- */
    {
        const builder = fileTools(
            PROJ,
            () => {},
            [],
            childWriteGuard({ role: 'build', owns: ['components/@x_hr/card/**'] })
        );
        const run = async (t: any, input: any) => {
            try {
                return { out: await t.execute(input, {} as any) };
            } catch (e) {
                return { error: String((e as Error).message) };
            }
        };
        const inside = await run(builder.write_file, { path: 'components/@x_hr/card/main.tsx', content: 'x\n' });
        ok(
            'file tools: a builder writes inside its paths',
            !inside.error && existsSync(join(PROJ, 'components/@x_hr/card/main.tsx'))
        );
        const outside = await run(builder.write_file, { path: 'components/@x_hr/list/main.tsx', content: 'x\n' });
        ok(
            'file tools: a builder write outside is refused',
            /owned by the parent; report it instead/.test(outside.error || '')
        );
        const portal = await run(builder.edit_file, {
            path: 'portal.mjs',
            edits: [{ oldText: 'pages: []', newText: 'pages: [1]' }],
        });
        ok(
            'file tools: portal.mjs is refused for a sub-agent',
            /owned by the parent/.test(portal.error || '') &&
                readFileSync(join(PROJ, 'portal.mjs'), 'utf8').includes('pages: []')
        );
        const rename = await run(builder.rename_path, { from: 'components/@x_hr/card/main.tsx', to: 'themes/x.tsx' });
        ok('file tools: a rename into parent-only paths is refused', /owned by the parent/.test(rename.error || ''));
        const researcher = fileTools(PROJ, () => {}, [], childWriteGuard({ role: 'research' }));
        const r = await run(researcher.write_file, { path: 'components/@x_hr/card/notes.md', content: 'x' });
        ok('file tools: a researcher writes nothing', /Research sub-agents don't write files/.test(r.error || ''));
        const parent = fileTools(PROJ, () => {});
        const p = await run(parent.edit_file, {
            path: 'portal.mjs',
            edits: [{ oldText: 'pages: []', newText: 'pages: [ ]' }],
        });
        ok('file tools: the parent still writes portal.mjs', !p.error);
        rmSync(join(PROJ, 'components'), { recursive: true, force: true });
        writeFileSync(join(PROJ, 'portal.mjs'), 'export default { pages: [] };\n');
    }

    /* ---------------- Ownership in the Claude gate ---------------- */
    {
        const kids: Record<string, GateChild> = {
            a1: { role: 'build', owns: ['components/@x_hr/card/**'], pageKey: 'agent:a1' },
            b2: { role: 'research', pageKey: 'agent:b2' },
        };
        const launches: string[] = [];
        const gate = makeGate({
            root: PROJ,
            hosts: [],
            safety: { remoteWrites: false, browserWrites: false },
            mcpReadOnly: (n) => (n === 'create_component' ? false : n === 'workspace_pull' ? false : true),
            mcpPinned: (n) => n.startsWith('workspace_') || n === 'scaffold_component' || n.startsWith('dev_'),
            ask: async () => ({ approved: true }),
            child: (agentID) => (agentID ? kids[agentID] || { role: 'research', pageKey: 'agent:unknown' } : null),
            launch: (input) => {
                launches.push(String(input.subagent_type));
                return String(input.prompt).includes('Owns:') || input.subagent_type === 'researcher'
                    ? ''
                    : "A builder's prompt starts with the paths it owns";
            },
        });
        const w = (agentID: string | undefined, path: string) =>
            gate('Write', { file_path: join(PROJ, path), content: 'x' }, { toolUseID: 't', agentID });
        ok(
            'gate: a builder writes inside its paths',
            (await w('a1', 'components/@x_hr/card/main.tsx')).behavior === 'allow'
        );
        const out1: any = await w('a1', 'components/@x_hr/list/main.tsx');
        ok(
            'gate: a builder write outside is refused',
            out1.behavior === 'deny' && /report it instead/.test(out1.message)
        );
        ok('gate: portal.mjs is refused for a builder', (await w('a1', 'portal.mjs')).behavior === 'deny');
        ok('gate: a researcher write is refused', (await w('b2', 'components/@x_hr/card/x.md')).behavior === 'deny');
        ok('gate: an unknown agent id fails closed', (await w('zz', 'components/@x_hr/card/x.md')).behavior === 'deny');
        ok('gate: the parent writes portal.mjs', (await w(undefined, 'portal.mjs')).behavior === 'allow');
        const push: any = await gate('mcp__rpf__workspace_push', { dryRun: true }, { agentID: 'a1' });
        ok('gate: only the parent pushes', push.behavior === 'deny' && /owned by the parent/.test(push.message));
        ok(
            'gate: workspace writes stay with the parent',
            (await gate('mcp__rpf__workspace_pull', {}, { agentID: 'a1' })).behavior === 'deny'
        );
        const sc1: any = await gate('mcp__rpf__scaffold_component', { id: 'x_hr/card' }, { agentID: 'a1' });
        const sc2: any = await gate('mcp__rpf__scaffold_component', { id: 'x_hr/list' }, { agentID: 'a1' });
        ok('gate: a builder scaffolds its own component', sc1.behavior === 'allow', sc1.message);
        ok('gate: a builder scaffolding another is refused', sc2.behavior === 'deny');
        const da: any = await gate('mcp__rpf__dev_open', { route: 'cases' }, { agentID: 'a1' });
        const db: any = await gate('mcp__rpf__dev_open', { route: 'cases' }, { agentID: 'b2' });
        const dp: any = await gate('mcp__rpf__dev_open', { route: 'cases' }, {});
        ok(
            'gate: one agent browser page per child',
            da.updatedInput.page === 'agent:a1' &&
                db.updatedInput.page === 'agent:b2' &&
                dp.updatedInput.page === undefined
        );
        ok(
            'gate: a researcher reads with rpf',
            (await gate('mcp__rpf__search_docs', { query: 'x' }, { agentID: 'b2' })).behavior === 'allow'
        );
        ok(
            'gate: a researcher may not create components',
            (await gate('mcp__rpf__scaffold_component', { id: 'x_hr/card' }, { agentID: 'b2' })).behavior === 'deny'
        );
        const nested: any = await gate(
            'Agent',
            { subagent_type: 'researcher', prompt: 'x', description: 'x' },
            { agentID: 'a1' }
        );
        ok('gate: sub-agents start no sub-agents', nested.behavior === 'deny');
        ok(
            'gate: other agent types are refused',
            (await gate('Agent', { subagent_type: 'general-purpose', prompt: 'x', description: 'x' }, {})).behavior ===
                'deny'
        );
        const noOwns: any = await gate('Agent', { subagent_type: 'builder', prompt: 'Build it', description: 'x' }, {});
        ok('gate: a builder without Owns is refused', noOwns.behavior === 'deny');
        const launched: any = await gate(
            'Agent',
            {
                subagent_type: 'builder',
                prompt: 'Owns: components/@a/b/**\nBuild',
                description: 'x',
                run_in_background: true,
                isolation: 'worktree',
            },
            {}
        );
        ok(
            'gate: launches run in the foreground, in the shared folder',
            launched.behavior === 'allow' &&
                launched.updatedInput.run_in_background === false &&
                !('isolation' in launched.updatedInput)
        );
        ok(
            'gate: child MCP refusals (pure)',
            !!childMcpRefusal('workspace_push', 'push', {}, { role: 'build' }) &&
                childMcpRefusal('dev_open', 'read', {}, { role: 'research' }) === ''
        );
    }

    /* ---------------- The server: BYOK delegate, and the Claude replay ---------------- */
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
        workspaceFacts: () => null,
        mcpCommand: () => ({ command: 'false', args: [] }),
        agentGuide: () => '',
    };
    const srv = await startForge({ core, appDir: join(TMP, 'noapp'), open: PROJ, devMock: true });
    const st = JSON.parse(readFileSync(join(HOME, 'forge-server.json'), 'utf8'));
    const H = {
        cookie: `forge_run=${st.run}; forge_csrf=${st.csrf}`,
        'x-forge-token': st.csrf,
        'content-type': 'application/json',
    };
    const trpc = async (path: string, input?: unknown, mutation = false): Promise<any> => {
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
    };
    /** A turn; returns the stream's chunks. */
    const send = async (pid: string, chatId: string, text: string) => {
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
        return body
            .split('\n')
            .filter((l) => l.startsWith('data: {'))
            .map((l) => JSON.parse(l.slice(6)));
    };
    const events: any[] = [];
    srv.ctx.bus.on((e) => events.push(e));
    /** Waits until a condition holds (or ~5 s). */
    const until = async (cond: () => boolean | Promise<boolean>) => {
        for (let i = 0; i < 250; i++) {
            if (await cond()) return true;
            await sleep(20);
        }
        return false;
    };
    const chatOf = (pid: string, id: string) => srv.ctx.store.chat(pid, id)!;
    const idle = (pid: string, chatId: string) =>
        until(() => {
            const subs = chatOf(pid, chatId)?.subagents || [];
            return (
                !srv.ctx.runs.has(chatId) &&
                subs.every((s) => !srv.ctx.runs.has(s.childChatId) && s.status !== 'running')
            );
        });

    try {
        const pid = (await trpc('projects.list'))[0].id;
        await trpc('settings.saveConnection', { connection: { id: 'mock', kind: 'mock', name: 'Replay' } }, true);
        await trpc('settings.setDefault', { which: 'chat', model: { connectionId: 'mock', model: 'replay' } }, true);

        // delegate two: a builder and a researcher, wait_agents, the reports.
        const c = await trpc('chats.create', { projectId: pid }, true);
        let chunks = await send(pid, c.id, 'delegate two');
        await idle(pid, c.id);
        const text = chunks
            .filter((x) => x.type === 'text-delta')
            .map((x) => x.delta)
            .join('');
        const parent = chatOf(pid, c.id);
        const subs = parent.subagents || [];
        ok(
            'delegate: two sub-agents recorded on the parent',
            subs.length === 2,
            JSON.stringify(subs.map((s) => s.status))
        );
        ok(
            'delegate: app-owned, with the reference app statuses',
            subs.every((s) => s.origin === 'app_owned' && s.status === 'completed'),
            subs.map((s) => s.status).join()
        );
        ok(
            'delegate: wait_agents returned both reports',
            /Card completed/.test(text) && /Cases data completed/.test(text),
            text
        );
        const card = subs.find((s) => s.role === 'build')!;
        const cases = subs.find((s) => s.role === 'research')!;
        ok(
            'delegate: child ids are <chatId>:<id>',
            card.childChatId === `${c.id}:${card.id}` && card.pageKey === `agent:${card.id}`
        );
        const kid = chatOf(pid, card.childChatId);
        ok(
            'lineage: the child chat names its parent',
            kid.lineage?.parentChatId === c.id && kid.lineage?.relationship === 'subagent'
        );
        ok(
            'result: the child final report is the result',
            /Card report/.test(card.result || '') && /Cases report/.test(cases.result || '')
        );
        ok('delegate: the builder wrote inside its paths', existsSync(join(PROJ, 'components/@x_hr/card/main.tsx')));
        ok(
            'delegate: its portal.mjs write was refused',
            readFileSync(join(PROJ, 'portal.mjs'), 'utf8').includes('pages: []')
        );
        const refused = (kid.messages.at(-1)!.parts as any[]).find(
            (p) => p.type === 'tool-write_file' && p.input?.path === 'portal.mjs'
        );
        ok(
            'delegate: the refusal shows on the child row',
            refused?.state === 'output-error' && /owned by the parent/.test(refused.errorText),
            JSON.stringify(refused)?.slice(0, 200)
        );
        const list = await trpc('chats.list', { projectId: pid });
        ok('lineage: child chats are never listed', !list.some((x: any) => x.id.includes(':')));
        ok(
            'events: subagent events carry the record',
            events.some((e) => e.type === 'subagent' && e.chatId === c.id && e.subagent.id === card.id)
        );
        const edits = srv.ctx.ledger.all(pid).filter((r) => r.chatId === card.childChatId);
        ok(
            'ledger: the child edit carries the parent and its turn',
            edits.length > 0 && edits[0]!.parentChatId === c.id && edits[0]!.turnId === kid.lineage!.parentTurnId
        );
        const usage = await trpc('chats.usage', { projectId: pid, chatId: c.id });
        ok(
            'usage: child usage rows under the parent',
            Object.keys(usage.children || {}).length === 2 &&
                Object.values<any>(usage.children).every((u) => u.tokens > 0),
            JSON.stringify(usage.children)
        );
        const rows = readFileSync(join(HOME, 'projects', pid, 'usage.jsonl'), 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l));
        ok('usage: each child row names its parent', rows.filter((r) => r.parentChatId === c.id).length >= 2);
        const undo = await trpc(
            'edits.undoTurn',
            { projectId: pid, chatId: c.id, turnId: kid.lineage!.parentTurnId },
            true
        );
        ok(
            'undo: the parent turn undoes the children edits',
            undo.ok && !existsSync(join(PROJ, 'components/@x_hr/card/main.tsx')),
            JSON.stringify(undo)
        );

        // Overlapping owns are refused while the first runs.
        const c2 = await trpc('chats.create', { projectId: pid }, true);
        chunks = await send(pid, c2.id, 'delegate overlap');
        const t2 = chunks
            .filter((x) => x.type === 'text-delta')
            .map((x) => x.delta)
            .join('');
        // Tool results arrive in completion order: count them.
        const count = (t: string, w: string) => (t.match(new RegExp(w, 'g')) || []).length;
        ok('delegate: overlapping owns refused', count(t2, 'refused') === 1 && count(t2, 'started') === 1, t2);
        await idle(pid, c2.id);
        await until(() => !srv.ctx.runs.has(c2.id));
        await idle(pid, c2.id);

        // The cap: five researchers, the fifth refused.
        const c3 = await trpc('chats.create', { projectId: pid }, true);
        chunks = await send(pid, c3.id, 'delegate five');
        const t3 = chunks
            .filter((x) => x.type === 'text-delta')
            .map((x) => x.delta)
            .join('');
        ok('delegate: at most four run at once', count(t3, 'refused') === 1 && count(t3, 'started') === 4, t3);
        await idle(pid, c3.id);

        // Approval bubbling: a builder's delete waits; the parent row shows Approval; the parent answers; the wake.
        const c4 = await trpc('chats.create', { projectId: pid }, true);
        // In Ask mode a file delete asks (Workspace mode runs it: Undo restores a file); the child follows its parent.
        await trpc('chats.setApprovalMode', { projectId: pid, chatId: c4.id, mode: 'ask' }, true);
        await send(pid, c4.id, 'delegate deleter');
        await until(async () => (await trpc('chats.childApprovals', { projectId: pid, chatId: c4.id })).length > 0);
        const approvals = await trpc('chats.childApprovals', { projectId: pid, chatId: c4.id });
        const del = chatOf(pid, c4.id).subagents![0]!;
        ok(
            'approvals: the child approval reaches the parent',
            approvals.length === 1 && approvals[0].toolName === 'delete_path' && approvals[0].title === 'Deleter',
            JSON.stringify(approvals)
        );
        ok('approvals: the child waits', del.status === 'waiting');
        await until(async () => !srv.ctx.runs.has(c4.id));
        const row = (await trpc('chats.list', { projectId: pid })).find((x: any) => x.id === c4.id);
        ok('sidebar: the parent row shows Approval', row?.waiting === 'approval', JSON.stringify(row));
        await trpc(
            'chats.answerChild',
            {
                projectId: pid,
                chatId: c4.id,
                childChatId: del.childChatId,
                approvalId: approvals[0].approvalId,
                approved: true,
            },
            true
        );
        await until(() => chatOf(pid, c4.id).subagents![0]!.status === 'completed');
        ok('approvals: the approved delete ran in the child', !existsSync(join(PROJ, 'notes', 'a.txt')));
        const woke = await until(() => {
            const m = chatOf(pid, c4.id).messages;
            return (
                m.some(
                    (x) =>
                        x.role === 'user' &&
                        (x.parts as any[]).some((p) => String(p.text || '').startsWith('<subagent_results>'))
                ) &&
                m.at(-1)?.role === 'assistant' &&
                !srv.ctx.runs.has(c4.id)
            );
        });
        const last = chatOf(pid, c4.id).messages.at(-1)!;
        ok(
            'wake: the idle parent woke with the report',
            woke && (last.parts as any[]).some((p) => p.type === 'text' && /Got 1 report/.test(p.text))
        );
        ok('wake: the report is marked delivered', chatOf(pid, c4.id).subagents![0]!.delivered === true);

        // Stop: a running child is cancelled.
        const c5 = await trpc('chats.create', { projectId: pid }, true);
        process.env.FORGE_MOCK_DELAY_MS = '30';
        void send(pid, c5.id, 'delegate deleter');
        await until(() => (chatOf(pid, c5.id).subagents || []).length > 0);
        const s5 = chatOf(pid, c5.id).subagents![0]!;
        const stop = await trpc('chats.stopSubagent', { projectId: pid, chatId: c5.id, subagentId: s5.id }, true);
        await until(() => !srv.ctx.runs.has(s5.childChatId));
        ok('stop: the child is cancelled', stop.stopped && chatOf(pid, c5.id).subagents![0]!.status === 'cancelled');
        process.env.FORGE_MOCK_DELAY_MS = '0';
        await until(() => !srv.ctx.runs.has(c5.id));

        // Deleting the parent deletes its children.
        const before = readdirSync(join(HOME, 'projects', pid, 'chats')).filter((f) => f.startsWith(`${c.id}~`)).length;
        await trpc('chats.delete', { projectId: pid, chatId: c.id }, true);
        const after = readdirSync(join(HOME, 'projects', pid, 'chats')).filter((f) => f.startsWith(c.id)).length;
        ok('lineage: children are deleted with the parent', before === 2 && after === 0, `${before} → ${after}`);

        // BYOK children's dev_* tools: their own page of the agent browser (the MCP wrapper pins it).
        const calls: any[] = [];
        (srv.ctx.mcp as any).entry = async () => ({
            client: {
                callTool: async (c: any) => (calls.push(c), { content: [{ type: 'text', text: '{"ok":true}' }] }),
            },
            defs: [
                {
                    name: 'dev_open',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            workspace: { type: 'string' },
                            page: { type: 'string' },
                            route: { type: 'string' },
                        },
                    },
                    annotations: { readOnlyHint: true },
                },
                {
                    name: 'workspace_push',
                    inputSchema: { type: 'object', properties: { workspace: { type: 'string' } } },
                    annotations: { readOnlyHint: false },
                },
                {
                    name: 'search_docs',
                    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
                    annotations: { readOnlyHint: true },
                },
            ],
        });
        const safety = { remoteWrites: false, browserWrites: false };
        const mk = (key: string, role: 'build' | 'research') =>
            srv.ctx.mcp.tools(pid, safety, `x:${key}`, undefined, false, {
                child: { pageKey: `agent:${key}`, role, owns: ['components/@a/b/**'] },
            });
        const ta = await mk('d1', 'build');
        const tb = await mk('d2', 'research');
        const tp = await srv.ctx.mcp.tools(pid, safety, 'x', undefined, false, {});
        const opened: string[] = [];
        const off = srv.ctx.bus.on((e) => e.type === 'agent' && e.openedBy && opened.push(e.openedBy));
        await (ta.tools.dev_open as any).execute({ route: 'a' }, {});
        await (tb.tools.dev_open as any).execute({ route: 'b' }, {});
        await (tp.tools.dev_open as any).execute({ route: 'p', page: 'mine' }, {});
        ok(
            'browser: one agent browser page per child (BYOK)',
            calls[0]?.arguments.page === 'agent:d1' &&
                calls[1]?.arguments.page === 'agent:d2' &&
                calls[2]?.arguments.page === 'mine',
            JSON.stringify(calls.map((x) => x.arguments))
        );
        ok(
            'browser: the page key is not the child model to choose',
            !(ta.tools.dev_open as any).inputSchema.jsonSchema.properties.page
        );
        off();
        ok('browser: each dev_open says which chat opened the page', opened.join() === 'x:d1,x:d2,x', opened.join());
        // An own-key agent can plan a push, never make one (Claude's gate: test/claude.ts; the shell: test/commands.ts).
        const n = calls.length;
        const real = await (tp.tools.workspace_push as any).execute({ dryRun: false, planHash: 'abc' }, {});
        ok('mcp: a push with a plan hash is refused before it reaches rpf', real.refused && calls.length === n, real);
        await (tp.tools.workspace_push as any).execute({ dryRun: false, force: true }, {});
        ok(
            'mcp: any other workspace_push goes out as a dry run',
            calls.length === n + 1 && calls[n].arguments.dryRun === true,
            JSON.stringify(calls[n])
        );
        ok('mcp: children never get workspace_push', !ta.tools.workspace_push && !!tp.tools.workspace_push);
        ok('mcp: researchers keep the read tools', !!tb.tools.search_docs);
        delete (srv.ctx.mcp as any).entry;

        /* ---------------- Claude replay: two task_started children ---------------- */
        await trpc(
            'settings.saveConnection',
            { connection: { id: 'claude', kind: 'claude-subscription', name: 'Claude' } },
            true
        );
        process.env.FORGE_CLAUDE_REPLAY = join(
            import.meta.dir,
            'fixtures',
            'claude',
            'subagents',
            'claude_transcript.ndjson'
        );
        const cc = await trpc('chats.create', { projectId: pid }, true);
        await trpc(
            'chats.setModel',
            { projectId: pid, chatId: cc.id, model: { connectionId: 'claude', model: 'claude-sonnet-5-5' } },
            true
        );
        let sawApprovalRow = false;
        let answered = false;
        const sending = (async () => {
            const r = await fetch(`${srv.url}/api/chat`, {
                method: 'POST',
                headers: H,
                body: JSON.stringify({
                    projectId: pid,
                    chatId: cc.id,
                    message: {
                        id: crypto.randomUUID(),
                        role: 'user',
                        parts: [{ type: 'text', text: 'Build the HR card and research the case data in parallel' }],
                    },
                }),
            });
            return (await r.text())
                .split('\n')
                .filter((l) => l.startsWith('data: {'))
                .map((l) => JSON.parse(l.slice(6)));
        })();
        // The builder's command parks in the gate: its approval shows in the parent's view; answer it there.
        await until(async () => (await trpc('chats.childApprovals', { projectId: pid, chatId: cc.id })).length > 0);
        const ca = await trpc('chats.childApprovals', { projectId: pid, chatId: cc.id });
        sawApprovalRow =
            (await trpc('chats.list', { projectId: pid })).find((x: any) => x.id === cc.id)?.waiting === 'approval';
        if (ca[0]) {
            await trpc(
                'chats.answerChild',
                {
                    projectId: pid,
                    chatId: cc.id,
                    childChatId: ca[0].childChatId,
                    approvalId: ca[0].approvalId,
                    approved: true,
                },
                true
            );
            answered = true;
        }
        const cchunks = await sending;
        await until(() => !srv.ctx.runs.has(cc.id));
        const errs = cchunks.filter((x) => x.type === 'error');
        ok(
            'replay: no mismatch (agents option, launches, hooks, page keys)',
            !errs.length,
            JSON.stringify(errs).slice(0, 400)
        );
        const crec = chatOf(pid, cc.id);
        const csubs = crec.subagents || [];
        ok(
            'replay: two children registered on task_started',
            csubs.length === 2 && csubs.every((s) => s.origin === 'provider_native'),
            JSON.stringify(csubs.map((s) => [s.id, s.status]))
        );
        const a = csubs.find((s) => s.id === 'a1task');
        const b = csubs.find((s) => s.id === 'b2task');
        ok(
            'replay: child ids <chatId>:<taskId>',
            a?.childChatId === `${cc.id}:a1task` && b?.childChatId === `${cc.id}:b2task`
        );
        ok(
            'replay: roles and owned paths from the launch',
            a?.role === 'build' && a.owns?.[0] === 'components/@x_hr/card/**' && b?.role === 'research'
        );
        ok(
            'replay: both settled completed',
            a?.status === 'completed' && b?.status === 'completed',
            `${a?.status} ${b?.status}`
        );
        ok(
            'replay: the result is the Agent call final report',
            /Built components\/@x_hr\/card/.test(a?.result || '') && /Research report/.test(b?.result || '')
        );
        ok(
            'replay: the child model read from its messages',
            b?.executedModel === 'claude-haiku-5-5' && a?.executedModel === 'claude-sonnet-5-5'
        );
        const akid = chatOf(pid, a!.childChatId);
        const aparts = akid.messages.at(-1)!.parts as any[];
        ok(
            'replay: the early frame was buffered, then routed',
            aparts[0]?.type === 'text' && /Starting on the card/.test(aparts[0].text),
            JSON.stringify(aparts[0])
        );
        ok(
            'replay: child frames landed in the child chat',
            aparts.some((p) => p.type === 'tool-write_file') &&
                !(crec.messages.at(-1)!.parts as any[]).some((p) => p.type === 'tool-write_file')
        );
        const refusedEdit = aparts.find((p) => p.type === 'tool-edit_file');
        ok('replay: the portal.mjs edit was refused in the child', refusedEdit?.state === 'output-error');
        ok('replay: approval bubbled to the parent and was answered there', answered && sawApprovalRow);
        const npm = aparts.find((p) => p.type === 'tool-shell');
        ok('replay: the approved command ran', npm?.state === 'output-available');
        const parentRows = (crec.messages.at(-1)!.parts as any[]).filter((p) => p.type === 'tool-subagent');
        ok(
            'replay: the parent shows two sub-agent rows with the reports',
            parentRows.length === 2 && parentRows.every((p) => p.state === 'output-available' && p.output?.report)
        );
        const ce = srv.ctx.ledger.all(pid).filter((r) => r.chatId === a!.childChatId);
        ok(
            'replay: the child write is in the ledger under the parent',
            ce.length === 1 && ce[0]!.parentChatId === cc.id && ce[0]!.path === 'components/@x_hr/card/main.tsx'
        );
        const crows = readFileSync(join(HOME, 'projects', pid, 'usage.jsonl'), 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
            .filter((r) => r.parentChatId === cc.id);
        ok(
            'replay: child usage rows (in the parent total, not counted twice)',
            crows.length === 2 && crows.every((r) => r.inParent && r.input > 0)
        );
        const cu = await trpc('chats.usage', { projectId: pid, chatId: cc.id });
        ok('replay: the parent usage includes the children by tokens', Object.keys(cu.children).length === 2);
        ok(
            'replay: progress reached the record',
            events.some((e) => e.type === 'subagent' && e.subagent.progress === 'Reading sn_hr_core_case')
        );
        ok(
            'replay: children are not listed',
            !(await trpc('chats.list', { projectId: pid })).some((x: any) => x.id.includes(':'))
        );
    } finally {
        await srv.close();
    }
} finally {
    rmSync(TMP, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
