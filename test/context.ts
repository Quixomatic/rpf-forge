/**
 * Context management and usage (design §4.1, §4.2, §10): output trimming with read_output, image pruning, re-read
 * dedupe, the compaction cut, cost math and the usage report, and the same-file warning between running chats.
 *
 *   bun run test/context.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tool } from 'ai';
import { z } from 'zod';
import { Ledger, sha } from '#src/server/ledger.ts';
import {
    CORE_TOOLS,
    NO_VISION_NOTE,
    TRIM_CHARS,
    applyCleared,
    compactionCut,
    dedupeReads,
    deferredTools,
    imageMode,
    loadToolsTool,
    markCacheTail,
    placeImages,
    stripOldReasoning,
    updateCleared,
    pruneImages,
    readOutputTool,
    trimText,
    trimTools,
    visibleFrom,
} from '#src/server/agent/context.ts';
import { costOf, recordUsage, readAllUsage, totals, usageReport } from '#src/server/usage.ts';
import { overlaps } from '#src/server/diffs.ts';
import { grepForModel, readForModel } from '#src/server/agent/file-tools.ts';
import { classifyMcpTool, digestDev, recordCreated } from '#src/server/agent/mcp.ts';
import { systemPrompt } from '#src/server/agent/prompt.ts';
import { effectiveModel } from '#src/server/agent/providers.ts';
import { agentPlace } from '#src/client/components/preview.tsx';
import { foldPlan } from '#src/client/components/chat/fold.ts';

let failed = 0;
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};
const TMP = mkdtempSync(join(tmpdir(), 'forge-context-'));
const home = join(TMP, 'home');
const pid = 'p1';
const L = new Ledger(home);

try {
    // Trimming: head + digest + tail, the full text stored and readable by id.
    const big = Array.from({ length: 3000 }, (_, i) => `line ${i + 1} ${'x'.repeat(10)}`).join('\n');
    const t = trimText(big, (full) => L.putText(pid, full)!);
    const id = /id: "([0-9a-f]{16})"/.exec(t)?.[1] || '';
    ok(
        'trim: long output cut to head and tail',
        t.length < big.length && t.includes('line 1 ') && t.includes('line 3000')
    );
    ok('trim: short output untouched', trimText('short', () => '') === 'short');
    const ro: any = readOutputTool(L, pid);
    const part = await ro.execute({ id, from: 1500, to: 1502 }, {} as any);
    ok(
        'read_output: lines of the stored output',
        part.content === 'line 1500 xxxxxxxxxx\nline 1501 xxxxxxxxxx\nline 1502 xxxxxxxxxx'
    );
    const wrapped: any = trimTools(
        { big: tool({ description: 'x', inputSchema: z.object({}), execute: async () => ({ text: big }) }) },
        L,
        pid
    );
    const mo = await wrapped.big.toModelOutput({ output: { text: big }, toolCallId: 'c', input: {} });
    ok(
        'trimTools: JSON outputs over the limit become trimmed text',
        mo.type === 'text' && mo.value.length < TRIM_CHARS
    );

    // Image pruning: only the two newest images stay.
    const img = (n: number) => ({
        role: 'tool',
        content: [
            {
                type: 'tool-result',
                toolCallId: `c${n}`,
                toolName: 'dev_screenshot',
                output: {
                    type: 'content',
                    value: [
                        { type: 'text', text: `shot ${n}` },
                        { type: 'file', mediaType: 'image/png', data: 'x' },
                    ],
                },
            },
        ],
    });
    const pruned: any[] = pruneImages([img(1), img(2), img(3)] as any);
    const kinds = pruned.map((m) => m.content[0].output.value[1].type);
    ok('images: only the newest kept, older become text', kinds.join() === 'text,text,file', kinds.join());

    // Re-read dedupe: an unchanged file read in full earlier answers "unchanged".
    const content = 'a\nb';
    const chat: any = {
        messages: [
            { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
            {
                id: 'a1',
                role: 'assistant',
                parts: [
                    {
                        type: 'tool-read_file',
                        state: 'output-available',
                        input: { path: 'f.txt' },
                        output: { path: 'f.txt', totalLines: 2, from: 1, to: 2, content },
                    },
                ],
            },
        ],
    };
    let reads = 0;
    const tools: any = dedupeReads(
        {
            read_file: tool({
                description: 'r',
                inputSchema: z.object({
                    path: z.string(),
                    offset: z.number().optional(),
                    limit: z.number().optional(),
                }),
                execute: async ({ path }) => {
                    reads++;
                    return { path, totalLines: 2, from: 1, to: 2, content };
                },
            }),
        },
        chat,
        () => sha(content),
        sha
    );
    const r1 = await tools.read_file.execute({ path: 'f.txt' }, {});
    const readsAfterFirst = reads;
    const r2 = await tools.read_file.execute({ path: 'f.txt', force: true }, {});
    ok(
        're-read: unchanged file answered without reading',
        r1.unchanged === true && /turn 1/.test(r1.note) && readsAfterFirst === 0,
        JSON.stringify(r1)
    );
    ok('re-read: force reads again', r2.content === content && reads === 1);

    // Compaction cut: the newest four user turns stay.
    const turns = (n: number) =>
        Array.from({ length: n }, (_, i) => [
            { id: `u${i}`, role: 'user', parts: [] },
            { id: `a${i}`, role: 'assistant', parts: [] },
        ]).flat();
    ok('compaction: nothing to cut with four turns', compactionCut({ messages: turns(4) } as any) === null);
    ok('compaction: cut before the fourth-newest turn', compactionCut({ messages: turns(6) } as any) === 'a1');
    ok(
        'compaction: the model sees what follows the cut',
        visibleFrom({ messages: turns(6), compactions: [{ upTo: 'a1' }] } as any) === 4
    );

    // Cost and usage report.
    const tk = { input: 1_000_000, cachedInput: 400_000, output: 100_000, reasoning: 0 };
    ok(
        'cost: uncached + cached + output',
        Math.abs(costOf(tk, { input: 1.4, cached: 0.26, output: 4.4 })! - (0.84 + 0.104 + 0.44)) < 1e-9
    );
    ok('cost: unknown price is null', costOf(tk, null) === null);
    const row = (over: any) => ({
        at: '2026-11-27T10:00:00.000Z',
        projectId: pid,
        chatId: 'c1',
        messageId: 'm',
        kind: 'run' as const,
        connectionId: 'z',
        connectionKind: 'zai',
        model: 'glm-5.3',
        input: 100,
        cachedInput: 0,
        output: 10,
        reasoning: 0,
        cost: 0.01,
        ...over,
    });
    recordUsage(home, row({}));
    recordUsage(home, row({ chatId: 'c2', model: 'x', connectionId: 'o', cost: null, at: '2026-11-26T10:00:00.000Z' }));
    const all = readAllUsage(home);
    const rep = usageReport(all, '', { [pid]: 'Proj' });
    ok('usage: rows read back', all.length === 2);
    ok(
        'usage: totals with unpriced tokens',
        totals(all).cost === 0.01 && totals(all).unpricedTokens === 110 && totals(all).chats === 2
    );
    ok(
        'usage: by day, model, project',
        rep.days.length === 2 && rep.models.length === 2 && rep.projects[0]!.name === 'Proj'
    );
    ok('usage: since filter', usageReport(all, '2026-11-27', {}).totals.calls === 1);

    // Same-file warning: two chats' latest turns edited one file, one of them running.
    const recs = [
        { chatId: 'c1', turnId: 'u1', path: 'main.tsx', kind: 'agent' },
        { chatId: 'c2', turnId: 'v1', path: 'main.tsx', kind: 'agent' },
        { chatId: 'c2', turnId: 'v1', path: 'other.ts', kind: 'agent' },
    ];
    const chats: Record<string, any> = {
        c1: { id: 'c1', title: 'One', messages: [{ id: 'u1', role: 'user' }] },
        c2: { id: 'c2', title: 'Two', messages: [{ id: 'v1', role: 'user' }] },
    };
    const runs = new Map<string, any>([['c2', {}]]);
    const fake: any = {
        store: { chat: (_p: string, id: string) => chats[id], chats: () => Object.values(chats) },
        ledger: { all: () => recs },
        runs,
    };
    const ov = overlaps(fake, pid, 'c1');
    ok(
        'overlap: shared file with a running chat',
        ov.length === 1 && ov[0]!.path === 'main.tsx' && ov[0]!.title === 'Two'
    );
    runs.clear();
    ok('overlap: none when neither runs', overlaps(fake, pid, 'c1').length === 0);
    // Request shaping (the cost fixes measured by test/budget.ts).
    {
        const shot = (id: string) => ({
            role: 'tool',
            content: [
                {
                    type: 'tool-result',
                    toolCallId: id,
                    toolName: 'dev_screenshot',
                    output: {
                        type: 'content',
                        value: [
                            { type: 'text', text: 'shot' },
                            { type: 'file', mediaType: 'image/png', data: { type: 'data', data: 'AAAA' } },
                        ],
                    },
                },
            ],
        });
        ok(
            'image mode: GLM 5.3 (no vision) gets a line, Claude native, a vision model on z.ai a user message',
            imageMode({ kind: 'zai' }, undefined) === 'none' &&
                imageMode({ kind: 'anthropic' }, { vision: true }) === 'native' &&
                imageMode({ kind: 'zai' }, { vision: true }) === 'user'
        );
        const none: any[] = placeImages([shot('a')] as any, 'none');
        ok(
            'images, no vision: the screenshot becomes the no-vision line (no base64 reaches the provider)',
            none[0].content[0].output.value[1].text === NO_VISION_NOTE && !JSON.stringify(none).includes('AAAA')
        );
        const user: any[] = placeImages([shot('a'), shot('b')] as any, 'user');
        ok(
            'images, text-only tool messages: the newest image follows as a user message, older ones are a line',
            user.length === 3 &&
                user[2].role === 'user' &&
                user[2].content[1].type === 'file' &&
                user[0].content[0].output.value[1].type === 'text' &&
                user[1].content[0].output.value[1].type === 'text',
            JSON.stringify(user.map((m) => m.role))
        );

        // Clearing: nothing below the floor; above it, one batch of the older large results, then stable.
        const big = 'x'.repeat(9_000);
        const turnOf = (n: number) =>
            Array.from({ length: n }, (_, i) => [
                {
                    role: 'assistant',
                    content: [
                        { type: 'tool-call', toolCallId: `c${i}`, toolName: 'read_file', input: { path: `f${i}` } },
                    ],
                },
                {
                    role: 'tool',
                    content: [
                        {
                            type: 'tool-result',
                            toolCallId: `c${i}`,
                            toolName: 'read_file',
                            output: { type: 'text', value: big },
                        },
                    ],
                },
            ]).flat() as any[];
        const small = new Set<string>();
        ok('clearing: nothing while the history is under the floor', !updateCleared(turnOf(10), small) && !small.size);
        const cleared = new Set<string>();
        const long = turnOf(26);
        ok(
            'clearing: one batch of the results older than the newest 8',
            updateCleared(long, cleared) && cleared.size === 18 && !cleared.has('c25')
        );
        ok('clearing: the next step adds nothing (prefix stays stable)', !updateCleared(long, cleared));
        const stored: string[] = [];
        const stubbed: any[] = applyCleared(long, cleared, (t) => {
            stored.push(t);
            return sha(t);
        });
        const stub = stubbed[1].content[0].output.value as string;
        ok(
            'clearing: a stub names the input and a read_output id, and the full text is stored',
            /read_file \(path: f0\)/.test(stub) &&
                /read_output\(\{ id: "[0-9a-f]{16}" \}\)/.test(stub) &&
                stored[0] === big,
            stub
        );

        const reasoned: any[] = stripOldReasoning([
            { role: 'user', content: 'one' },
            {
                role: 'assistant',
                content: [
                    { type: 'reasoning', text: 'old' },
                    { type: 'text', text: 'a' },
                ],
            },
            { role: 'user', content: 'two' },
            { role: 'assistant', content: [{ type: 'reasoning', text: 'new' }] },
        ] as any);
        ok(
            'reasoning: earlier turns lose it, the current turn keeps it',
            reasoned[1].content.length === 1 && reasoned[3].content[0].text === 'new'
        );
        const marked: any[] = markCacheTail([
            { role: 'user', content: 'a' },
            { role: 'user', content: 'b' },
        ] as any);
        ok(
            'anthropic: the newest message is a cache breakpoint',
            marked[1].providerOptions.anthropic.cacheControl.type === 'ephemeral' && !marked[0].providerOptions
        );

        const fake = (d: string) => tool({ description: d, inputSchema: z.object({}), execute: async () => ({}) });
        const deferred = deferredTools({
            read_file: fake('r'),
            get_theme: fake('Read a theme. More.'),
            dev_act: fake('Click.'),
        });
        ok(
            'deferred tools: core tools stay, the rest are listed by name with their first sentence, sorted',
            deferred.map((t) => t.name).join() === 'dev_act,get_theme' && deferred[1]!.summary === 'Read a theme.'
        );
        const loaded = new Set<string>();
        const lt: any = loadToolsTool(['get_theme'], loaded);
        const lr = await lt.execute({ names: ['get_theme', 'nope'] }, {});
        ok('load_tools: loads listed tools only', loaded.has('get_theme') && lr.unknown[0] === 'nope');

        const g: any = grepForModel({
            pattern: 'x',
            files: 2,
            truncated: false,
            matches: [
                { path: 'a.ts', line: 1, text: '    const x = 1;' },
                { path: 'a.ts', line: 9, text: 'x'.repeat(400) },
                { path: 'b.ts', line: 2, text: 'x' },
            ],
        });
        ok(
            'grep for the model: grouped by file, lines trimmed and cut',
            g.type === 'text' && g.value.includes('a.ts\n  1: const x = 1;') && !g.value.includes('x'.repeat(200)),
            g.value
        );
        const rd: any = readForModel({ path: 'a.ts', totalLines: 2, from: 1, to: 2, content: 'say "hi"\nok' });
        ok('read for the model: raw text with a header', rd.value === 'a.ts (lines 1-2 of 2)\nsay "hi"\nok');

        const dev = digestDev({
            url: 'u',
            serverLog: [
                { kind: 'execute', status: 200 },
                { kind: 'execute', status: 500 },
            ],
            amb: { state: { connection: 'open' }, channels: [{ channel: 'c', status: 'subscribed' }] },
        });
        ok(
            'dev digest: channel table and successful calls become counts; failures stay',
            dev.amb.channels === 1 && dev.serverLog.ok === 1 && dev.serverLog.failed[0].status === 500
        );

        // The system prompt: Forge's push flow, the verify step, the skill's hard rules, no CLI push steps.
        const guide =
            '# Skill\n\n## 5. Push\n\nrpforge push --plan-hash x\n\n## 6. The hard rules (summary)\n\nDetails and reasons in [r](r.md).\n\n- no array spread\n';
        const sp = systemPrompt('/p', null, guide, { deferred });
        ok(
            'prompt: push through workspace_push and the push dialog; README push steps named as not for Forge',
            /workspace_push/.test(sp) && /push dialog/.test(sp) && /npm run seed/.test(sp) && /Don.t run them/.test(sp)
        );
        ok('prompt: verify in the dev browser after changes', /dev_open the page with screenshot: true/.test(sp));
        ok(
            'prompt: text in the DOM is not proof it is visible (screenshot, or dev_inspect find)',
            /not proof it is visible/.test(sp) && /dev_inspect find/.test(sp)
        );
        ok(
            'prompt: dev_snapshot refs drive dev_act, observe instead of re-reading',
            /dev_snapshot/.test(sp) && /`@e12`/.test(sp) && /observe lists what changed/.test(sp)
        );
        ok(
            'prompt: workspace_push only when workspace_check did not run',
            /only when you didn.t run workspace_check/.test(sp)
        );
        ok(
            'prompt: where to look (layout options, header slots, grep the route)',
            /concepts\/layouts, heading "Layout options"/.test(sp) &&
                /primitives\/header-slots/.test(sp) &&
                /route: '<name>'/.test(sp)
        );
        ok('prompt: focused reads and batched edits', /about 40 lines/.test(sp) && /edits\[\]/.test(sp));
        ok(
            'prompt: Claude turns load rpf tools in one ToolSearch call',
            /one ToolSearch call/.test(systemPrompt('/p', null, guide, { claude: true })) &&
                !/one ToolSearch call/.test(sp)
        );
        ok(
            'prompt: the hard rules come from the skill, its CLI push steps and reference links don’t',
            /no array spread/.test(sp) && !/plan-hash/.test(sp) && !/r\.md/.test(sp) && /## Hard rules/.test(sp)
        );
        ok('prompt: deferred tools listed once', (sp.match(/- get_theme:/g) || []).length === 1);
        ok(
            'prompt: Claude turns name the MCP prefix',
            /mcp__rpf__/.test(systemPrompt('/p', null, guide, { claude: true }))
        );
        ok(
            'prompt: byte-identical between calls (cacheable)',
            systemPrompt('/p', null, guide, { deferred }) === systemPrompt('/p', null, guide, { deferred })
        );

        // Layer 2 is rpf's orientation when Forge has one (forge-core orient, the same text as `rpf orient`).
        const orientation =
            '# React Portal orientation (rpf 0.3.2)\n\n## Component anatomy\n\n- serverMode (file) vs server_mode (record)\n\n## Reading list\n\n- concepts/layouts';
        const facts = { portal: 'hr', scope: 'x_acme_hr', instances: ['https://dev1.example.com'] } as any;
        const so = systemPrompt('/p', facts, guide, { deferred, orientation });
        const layers = so.split('\n\n---\n\n');
        ok(
            'prompt: the orientation is layer 2, after the rules, replacing the short guide',
            layers[1]!.startsWith('# React Portal orientation') && !/# React Portal in Forge/.test(so)
        );
        ok(
            'prompt: the anatomy card reaches the agent through the orientation (BYOK and Claude)',
            /server_mode/.test(so) &&
                /server_mode/.test(systemPrompt('/p', facts, guide, { claude: true, orientation }))
        );
        ok(
            'prompt: Forge’s loop follows the orientation',
            /# Working in Forge/.test(layers[1]!) && /dev_stage/.test(layers[1]!)
        );
        ok(
            'prompt: the project layer drops what the orientation already says',
            /Instances: https:\/\/dev1/.test(layers[2]!) && !/App scope:/.test(layers[2]!)
        );
        ok(
            'prompt: without an orientation the short guide and hard rules stand in',
            /# React Portal in Forge/.test(sp) && /## Hard rules/.test(sp)
        );
        ok(
            'prompt: new components from scaffold_component; component workspaces preview on the stage before the summary',
            /scaffold_component/.test(sp) &&
                /dev_stage/.test(sp) &&
                /route "stage"/.test(sp) &&
                /before you write the summary/.test(sp)
        );
        ok(
            'prompt: with an orientation, byte-identical between calls (cacheable)',
            so === systemPrompt('/p', facts, guide, { deferred, orientation })
        );
        ok(
            'prompt: Claude turns name the preloaded rpf tools (dev_stage, scaffold_component)',
            /dev_stage, find_pattern, read_doc, scaffold_component and workspace_check are loaded/.test(
                systemPrompt('/p', null, guide, { claude: true })
            )
        );

        // scaffold_component: a local create (no click, like write_file), its files recorded in the ledger.
        ok(
            'effects: scaffold_component is a local write; dev_stage a read; workspace tools unchanged',
            classifyMcpTool('scaffold_component', false) === 'local-write' &&
                classifyMcpTool('dev_stage', false) === 'read' &&
                classifyMcpTool('workspace_resolve', false) === 'workspace-write' &&
                classifyMcpTool('create_component', false) === 'remote-write'
        );
        ok(
            'effects: workspace_check is a read (it only reports), whatever its annotation says',
            classifyMcpTool('workspace_check', false) === 'read' && classifyMcpTool('workspace_check', true) === 'read'
        );
        ok(
            'core tools: scaffold_component and dev_stage are sent up front',
            CORE_TOOLS.has('scaffold_component') && CORE_TOOLS.has('dev_stage')
        );
        // B3: patterns and the data checks up front; search_catalog replaces list_components; the rest deferred.
        ok(
            'core tools: find_pattern, show_example, search_catalog, data_find_tables, describe_table, data_query',
            [
                'find_pattern',
                'show_example',
                'search_catalog',
                'data_find_tables',
                'describe_table',
                'data_query',
            ].every((n) => CORE_TOOLS.has(n)) && !CORE_TOOLS.has('list_components')
        );
        ok(
            'deferred: the other discovery tools load with load_tools',
            ['data_relations', 'data_sample', 'data_stats', 'data_graphql', 'data_table_api', 'where_used'].every(
                (n) => !CORE_TOOLS.has(n)
            )
        );
        ok(
            'effects: the discovery tools are reads (no approval)',
            ['find_pattern', 'search_catalog', 'data_query', 'data_graphql', 'where_used'].every(
                (n) => classifyMcpTool(n, true) === 'read'
            )
        );
        ok(
            'prompt RULES: find_pattern and show_example before a new component or page; data_query checks queries',
            /Before you create a component or a page, call find_pattern/.test(systemPrompt('/p', null, guide)) &&
                /show_example/.test(systemPrompt('/p', null, guide)) &&
                /data_query for every encoded query/.test(systemPrompt('/p', null, guide))
        );
        const proj = mkdtempSync(join(tmpdir(), 'forge-created-'));
        mkdirSync(join(proj, 'components', '@x', 'w'), { recursive: true });
        writeFileSync(join(proj, 'components', '@x', 'w', 'main.tsx'), 'export default 1;\n');
        const created: [string, string][] = [];
        recordCreated(
            proj,
            {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify({
                            files: ['components/@x/w/main.tsx', 'components/@x/w/gone.js', '../outside'],
                        }),
                    },
                ],
            },
            (rel, text) => created.push([rel, text])
        );
        ok(
            'ledger: created files reported by scaffold_component are recorded (missing and outside paths skipped)',
            created.length === 1 &&
                created[0]![0] === 'components/@x/w/main.tsx' &&
                created[0]![1] === 'export default 1;\n',
            JSON.stringify(created)
        );
        rmSync(proj, { recursive: true, force: true });
    }
    // The Preview's follow chip: the agent's page on the same dev server, as a route label.
    {
        const dev = 'http://127.0.0.1:64358';
        const page = agentPlace('http://127.0.0.1:64358/x/312987/portal/site/saleswon/params/page-id/pipeline', dev);
        ok('follow: the agent on /pipeline', page?.label === '/pipeline' && page.path.endsWith('/page-id/pipeline'));
        ok(
            'follow: the portal home',
            agentPlace('http://localhost:64358/x/312987/portal/site/saleswon', dev)?.label === 'Home'
        );
        ok(
            'follow: another server is not followed',
            agentPlace('http://127.0.0.1:9999/x/312987/portal/site/a', dev) === null
        );
        ok(
            'follow: about:blank or nothing',
            agentPlace(undefined, dev) === null && agentPlace('about:blank', dev) === null
        );
    }
    // Turn folds (the reference app's rules): finished turns fold, approvals included; stopped or streaming turns
    // don't; the final text, answered questions and trailing failures stay in view.
    {
        const tool = (name: string, state: string, extra: any = {}) => ({
            kind: 'tool',
            key: name + state,
            part: { type: `tool-${name}`, toolCallId: name, state, ...extra },
        });
        const text = (t: string) => ({ kind: 'text', key: t, text: t });
        const approved = tool('workspace_check', 'output-available', { approval: { id: 'a', approved: true } });
        const list: any[] = [tool('read_file', 'output-available'), approved, text('Done.')];
        const plan = foldPlan(list, { streaming: false, finished: true });
        ok(
            'fold: a finished turn with an approval folds its work, keeps the final text',
            !!plan && plan.has(0) && plan.has(1) && !plan.has(2)
        );
        ok(
            'fold: a stopped turn (no finish time) stays open',
            foldPlan(list, { streaming: false, finished: false }) === null
        );
        ok('fold: a streaming turn stays open', foldPlan(list, { streaming: true, finished: true }) === null);
        const waiting: any[] = [tool('shell', 'approval-requested'), text('x')];
        ok(
            'fold: a turn waiting for approval stays open',
            foldPlan(waiting, { streaming: false, finished: true }) === null
        );
        const asked: any[] = [
            tool('ask', 'output-available'),
            tool('read_file', 'output-available'),
            text('ok'),
            tool('grep', 'output-error'),
        ];
        const p2 = foldPlan(asked, { streaming: false, finished: true })!;
        ok(
            'fold: answered questions and failures after the final text stay in view',
            !p2.has(0) && p2.has(1) && !p2.has(3)
        );
    }
    // Model capabilities: z.ai's documented values win over a connection's stored copy; the user's images switch wins.
    {
        const old = { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', context: 200_000, reasoning: true };
        const flash = effectiveModel('zai', old);
        ok(
            'models: GLM 5.3 Flash sees images and has a 1M window, whatever the stored copy says',
            flash.vision === true && flash.context === 1_000_000
        );
        ok('models: Flash screenshots go to z.ai as a user message', imageMode({ kind: 'zai' }, flash) === 'user');
        ok('models: GLM 5.3 is text only', effectiveModel('zai', { id: 'glm-5.3' }).vision === false);
        ok(
            'models: the user turning images off wins',
            effectiveModel('zai', { ...old, vision: false, visionSet: true }).vision === false
        );
        ok(
            'models: custom models are taken as they are',
            effectiveModel('zai', { id: 'glm-5.3', custom: true, context: 5 }).context === 5
        );
    }
} finally {
    rmSync(TMP, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
