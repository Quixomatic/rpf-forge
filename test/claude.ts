/**
 * Claude subscription tests (design §10a), replaying the authored transcripts in test/fixtures/claude: no Claude Code
 * process, no network. Each scenario checks both directions: what Forge sends (the query's isolation options,
 * prompts, permission answers, interrupts) is matched against the transcript, and what comes back must land in the
 * timeline, the ledger, usage and the chat record the same way a BYOK run does.
 *
 *   bun run test/claude.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startForge, type ForgeCore } from '#src/server/index.ts';
import { claudeTools, makeGate } from '#src/server/claude/gate.ts';
import { outcomeOf, readRateLimit, turnCost, turnTokens } from '#src/server/claude/usage.ts';
import { compileEffort } from '#src/server/claude/model-catalog.ts';
import { replayRunner, subsetMatches } from '#src/server/claude/query-runner.ts';
import {
    conversationHandoff,
    planSession,
    toolDiff,
    toolFingerprint,
    toolsChangedNote,
} from '#src/server/claude/tool-fingerprint.ts';
import { withNote } from '#src/server/claude/turn.ts';
import { toolsChangedLabel } from '#src/shared/tools-changed.ts';
import { expandBinaryPath, expandHomePath, resolveUserPath } from '#src/server/home-path.ts';
import { readUsage } from '#src/server/usage.ts';

process.env.FORGE_CLAUDE_REPLAY_DELAY_MS = '0';
let failed = 0;
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};
const FIX = join(import.meta.dir, 'fixtures', 'claude');
const use = (scenario: string) => (process.env.FORGE_CLAUDE_REPLAY = join(FIX, scenario, 'claude_transcript.ndjson'));

const TMP = mkdtempSync(join(tmpdir(), 'forge-claude-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
mkdirSync(PROJ, { recursive: true });
writeFileSync(join(PROJ, 'README.md'), '# Demo\n');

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

/**
 * Sends a user message and reads the UI message stream chunk by chunk.
 * @param onChunk called for each chunk (answers approvals while the stream is open)
 */
async function send(pid: string, chatId: string, text: string, onChunk: (c: any) => void | Promise<void> = () => {}) {
    const r = await fetch(`${srv.url}/api/chat`, {
        method: 'POST',
        headers: H,
        body: JSON.stringify({
            projectId: pid,
            chatId,
            message: { id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] },
        }),
    });
    if (!r.ok) return { status: r.status, body: await r.json(), chunks: [] as any[] };
    const chunks: any[] = [];
    const reader = r.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
            const c = JSON.parse(line.slice(6));
            chunks.push(c);
            await onChunk(c);
        }
    }
    return { status: 200, body: null, chunks };
}

const waitIdle = async (chatId: string) => {
    for (let i = 0; i < 100; i++) {
        const c = await trpc('chats.list', { projectId: pid });
        if (!c.find((x: any) => x.id === chatId)?.running) return;
        await new Promise((r) => setTimeout(r, 20));
    }
};

const pid = (await trpc('projects.list'))[0].id;

try {
    // A session's tool fingerprint: key order, whitespace and tool order don't change it; a definition does.
    {
        const defA = {
            name: 'create_page',
            description: 'Creates a page.\n  Kinds: list,  form.',
            inputSchema: {
                type: 'object',
                properties: { kind: { type: 'string', enum: ['list', 'form'] }, route: { type: 'string' } },
                required: ['kind', 'route'],
            },
        };
        const defB = { name: 'list_portals', description: 'Lists portals', inputSchema: { type: 'object' } };
        const reordered = {
            inputSchema: {
                required: ['route', 'kind'],
                properties: { route: { type: 'string' }, kind: { enum: ['list', 'form'], type: 'string' } },
                type: 'object',
            },
            description: 'Creates a page. Kinds: list, form.',
            name: 'create_page',
        };
        const fp = (tools: any[], v = '1.0.15') => toolFingerprint([{ server: 'rpf', tools }], v);
        const base = fp([defA, defB]);
        ok(
            'fingerprint: stable across key order, whitespace and tool order; the rpf version alone changes nothing',
            fp([defB, reordered]).hash === base.hash && fp([defA, defB], '1.0.16').hash === base.hash
        );
        const schemaed = fp([
            {
                ...defA,
                inputSchema: {
                    ...defA.inputSchema,
                    properties: {
                        ...defA.inputSchema.properties,
                        kind: { type: 'string', enum: ['list', 'form', 'kanban'] },
                    },
                },
            },
            defB,
        ]);
        const described = fp([{ ...defA, description: 'Creates a page. Kinds: list, form, kanban.' }, defB]);
        const grown = fp([defA, defB, { name: 'where_used', description: 'Where used', inputSchema: {} }]);
        ok(
            'fingerprint: a changed description, schema or a new tool differs',
            described.hash !== base.hash && schemaed.hash !== base.hash && grown.hash !== base.hash
        );
        const diff = toolDiff(base, fp([{ ...defA, description: 'Changed' }, { name: 'where_used' }], '1.0.16'));
        ok(
            'fingerprint: the diff names what was added, changed and removed, and the versions',
            diff.added.join() === 'where_used' &&
                diff.changed.join() === 'create_page' &&
                diff.removed.join() === 'list_portals' &&
                diff.from === '1.0.15' &&
                diff.to === '1.0.16',
            JSON.stringify(diff)
        );
        const restartPlan = planSession({ resume: 's', stored: base, now: schemaed });
        ok(
            'plan: new without a session, resume on the same fingerprint or unknown tools, restart on a change, record for old chats',
            planSession({ now: base }).kind === 'new' &&
                planSession({ resume: 's', stored: base, now: fp([defB, reordered]) }).kind === 'resume' &&
                planSession({ resume: 's', stored: base, now: null }).kind === 'resume' &&
                restartPlan.kind === 'restart' &&
                restartPlan.changed.changed.join() === 'create_page' &&
                JSON.stringify(planSession({ resume: 's', now: base })) ===
                    JSON.stringify({ kind: 'resume', record: true }),
            JSON.stringify(restartPlan)
        );
        ok(
            'row and note: the label counts what changed; the note is one line naming the tools',
            toolsChangedLabel({ added: ['a', 'b'], changed: ['c'], removed: [] }) ===
                'Tools changed since this chat started: session restarted (2 added, 1 changed)' &&
                !toolsChangedNote({ added: ['x'], changed: [], removed: [] }).includes('\n') &&
                toolsChangedNote({ added: ['x'], changed: ['y'], removed: [] }).includes('added x; changed y')
        );
        const hist: any[] = [
            { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Build the cases page' }] },
            {
                id: 'a1',
                role: 'assistant',
                parts: [
                    { type: 'reasoning', text: 'secret thoughts' },
                    {
                        type: 'tool-create_page',
                        state: 'output-available',
                        input: { route: 'cases' },
                        output: { ok: true, big: 'x'.repeat(2000) },
                    },
                    { type: 'text', text: 'Built it.' },
                ],
            },
        ];
        const ho = conversationHandoff(hist);
        ok(
            'handoff: the conversation in order, tool calls shortened, reasoning left out',
            ho.indexOf('User: Build the cases page') < ho.indexOf('Built it.') &&
                ho.includes('[tool create_page {"route":"cases"}') &&
                !ho.includes('secret thoughts') &&
                ho.length < 1500,
            ho
        );
        const many = Array.from({ length: 50 }, (_, i) => ({
            id: `m${i}`,
            role: i % 2 ? 'assistant' : 'user',
            parts: [{ type: 'text', text: `message ${i} ${'y'.repeat(200)}` }],
        })) as any[];
        const capped = conversationHandoff(many, [], 2000);
        ok(
            'handoff: over the limit the newest messages stay, with a count of the rest',
            capped.includes('message 49') && !capped.includes('message 0 ') && /earlier messages left out/.test(capped)
        );
        ok(
            'note: goes before the text, after images',
            withNote<string>('hi', 'N') === 'N\n\nhi' &&
                JSON.stringify(withNote([{ type: 'image' }, 'hi'] as any, 'N')) ===
                    JSON.stringify([{ type: 'image' }, 'N', 'hi'])
        );
    }
    // MCP servers reach Claude Code over stdin when its version allows, else on the command line, set explicitly.
    {
        const { ClaudeProvider } = await import('#src/server/claude/provider.ts');
        const prov = new ClaudeProvider({ host: {} } as any);
        ok('delivery: the bundled build gets the servers over stdin', (await prov.mcpDelivery()) === 'initialize');
        ok(
            'delivery: a binary whose version is unknown keeps the command line',
            (await prov.mcpDelivery({
                id: 'x',
                kind: 'claude-subscription',
                binaryPath: join(TMP, 'no-such-claude'),
            } as any)) === 'argv'
        );
    }
    // "Allow for this chat" grants a rule, read on every call: it applies to the next call of the same session at
    // once. A never-automatic command (an install, a write outside the project) asks every time and offers no grant,
    // whatever else is granted or whichever mode the chat is in; the mode itself is also read per call.
    {
        const grants: string[] = [];
        let mode: 'ask' | 'workspace' | 'full' = 'ask';
        const reasons: string[] = [];
        const g = makeGate({
            root: PROJ,
            hosts: [],
            safety: { remoteWrites: false, browserWrites: false },
            mode: () => mode,
            grants: () => grants,
            grant: (k) => grants.push(k),
            mcpReadOnly: () => true,
            mcpPinned: () => false,
            ask: async (r) => {
                reasons.push(r.reason);
                return { approved: true, always: true };
            },
        });
        const sh = process.platform === 'win32' ? 'PowerShell' : 'Bash';
        await g(sh, { command: 'git commit -m one' });
        const second = await g(sh, { command: 'git add README.md' });
        const chained = await g(sh, { command: 'git add README.md; Remove-Item -Recurse C:/tmp/x' });
        await g(sh, { command: 'npm install left-pad' });
        const asksBefore = reasons.length;
        mode = 'workspace';
        const edit = await g(sh, { command: 'git stash' });
        ok(
            'gate: Allow for this chat grants a rule that applies at once; never-automatic lines ask with no grant',
            second.behavior === 'allow' &&
                chained.behavior === 'allow' &&
                reasons.length === asksBefore &&
                grants.join() === 'shell:edit' &&
                /^\[grant=shell:edit\] command: /.test(reasons[0]!) &&
                reasons.slice(1).every((r) => !r.startsWith('[grant=')) &&
                edit.behavior === 'allow',
            JSON.stringify({ reasons, grants })
        );
    }
    // Pure parts first: the gate, usage, limits, effort, the replay matcher.
    {
        const asked: string[] = [];
        const reasons: string[] = [];
        const gate = makeGate({
            root: PROJ,
            hosts: ['acme.service-now.com'],
            safety: { remoteWrites: false, browserWrites: false },
            mode: () => 'ask',
            grants: () => ['shell:build'],
            mcpReadOnly: (n) => (n === 'create_component' || n === 'workspace_rename' ? false : true),
            mcpPinned: (n) => n.startsWith('workspace_'),
            ask: async (r) => {
                asked.push(r.kind);
                reasons.push(r.reason);
                return { approved: true };
            },
        });
        ok(
            'gate: read inside the project',
            (await gate('Read', { file_path: join(PROJ, 'README.md') })).behavior === 'allow'
        );
        ok('gate: read outside refused', (await gate('Read', { file_path: join(TMP, 'x.txt') })).behavior === 'deny');
        ok(
            'gate: write to .git refused',
            (await gate('Write', { file_path: join(PROJ, '.git', 'config'), content: '' })).behavior === 'deny'
        );
        ok(
            'gate: forge.workspace.json refused',
            (await gate('Edit', { file_path: join(PROJ, 'forge.workspace.json') })).behavior === 'deny'
        );
        ok('gate: web tools off', (await gate('WebFetch', { url: 'https://x' })).behavior === 'deny');
        ok(
            'gate: rpf push refused without asking',
            (await gate('Bash', { command: 'rpf push' })).behavior === 'deny' && !asked.length
        );
        ok(
            'gate: git status runs',
            (await gate('Bash', { command: 'git status' })).behavior === 'allow' && !asked.length
        );
        ok(
            'gate: a granted rule runs (the project’s build tools)',
            (await gate('Bash', { command: 'npm test -- --watch=false' })).behavior === 'allow' && !asked.length
        );
        await gate('Bash', { command: 'npm install x' });
        await gate('Bash', { command: 'curl https://acme.service-now.com/api' });
        ok('gate: command and instance ask with their kind', asked.join(',') === 'command,instance', asked.join(','));
        // B9 Run A: a workspace tool's approval said "instance: workspace_rename"; it changes local files only.
        await gate('mcp__rpf__workspace_rename', { from: 'page:a', to: 'page:b' });
        ok(
            'gate: a workspace write asks as a local workspace change, not an instance one',
            asked[asked.length - 1] === 'workspace' &&
                /^\[grant=tool:workspace_rename\] workspace: .*instance is untouched/.test(
                    reasons[reasons.length - 1]!
                ),
            reasons.join(' | ')
        );
        const pinned: any = await gate('mcp__rpf__workspace_status', { workspace: '/elsewhere' });
        ok(
            'gate: rpf tools get the workspace pinned',
            pinned.behavior === 'allow' && pinned.updatedInput.workspace === PROJ
        );
        const docs: any = await gate('mcp__rpf__search_docs', { query: 'subheader' });
        ok(
            'gate: rpf tools without a workspace argument get none (their schema rejects extra fields)',
            docs.behavior === 'allow' && !('workspace' in docs.updatedInput)
        );
        ok(
            'gate: PowerShell follows the command rules like Bash',
            (await gate('PowerShell', { command: 'git status' })).behavior === 'allow' &&
                (await gate('PowerShell', { command: 'rpf push' })).behavior === 'deny'
        );
        ok(
            'tools: one shell per platform (PowerShell on Windows, Bash elsewhere)',
            claudeTools('win32').includes('PowerShell') &&
                !claudeTools('win32').includes('Bash') &&
                claudeTools('linux').includes('Bash') &&
                !claudeTools('darwin').includes('PowerShell')
        );
        const bg: any = await gate('PowerShell', { command: 'git log', run_in_background: true });
        ok('gate: shell commands run in the foreground', bg.updatedInput.run_in_background === false);
        // workspace_check only reports: no approval in any Safety mode or plan mode, even when an older rpf
        // annotates it as a local write; sub-agents leave it to the parent (its dry run replaces the push plan).
        {
            const before = asked.length;
            const modes = [
                { safety: { remoteWrites: false, browserWrites: false } },
                { safety: { remoteWrites: true, browserWrites: true } },
                { safety: { remoteWrites: false, browserWrites: false }, planMode: true },
            ];
            const answers: any[] = [];
            for (const m of modes) {
                const g = makeGate({
                    root: PROJ,
                    hosts: [],
                    mcpReadOnly: (n) => n !== 'workspace_check',
                    mcpPinned: (n) => n.startsWith('workspace_'),
                    ask: async (r) => {
                        asked.push(r.kind);
                        return { approved: true };
                    },
                    ...m,
                });
                answers.push(await g('mcp__rpf__workspace_check', { tsc: true }));
            }
            ok(
                'gate: workspace_check runs without an approval in every Safety mode and in plan mode',
                answers.every((a) => a.behavior === 'allow' && a.updatedInput.workspace === PROJ) &&
                    asked.length === before,
                JSON.stringify(answers)
            );
            const kid = makeGate({
                root: PROJ,
                hosts: [],
                safety: { remoteWrites: false, browserWrites: false },
                mcpReadOnly: () => true,
                mcpPinned: () => true,
                ask: async () => ({ approved: true }),
                child: () => ({ role: 'build', owns: ['components/@x/card/**'], pageKey: 'agent:k' }),
            });
            ok(
                'gate: a sub-agent leaves workspace_check to the parent',
                (await kid('mcp__rpf__workspace_check', {}, { agentID: 'a1' })).behavior === 'deny'
            );
        }
        const push: any = await gate('mcp__rpf__workspace_push', { planHash: 'abc' });
        ok('gate: a real workspace_push is refused', push.behavior === 'deny');
        const forced: any = await gate('mcp__rpf__workspace_push', { dryRun: false, force: true });
        ok('gate: dryRun: false is turned into a dry run', forced.updatedInput?.dryRun === true);
        const dry: any = await gate('mcp__rpf__workspace_push', {});
        ok('gate: workspace_push runs as a dry run', dry.behavior === 'allow' && dry.updatedInput.dryRun === true);
        ok('gate: remote writes hidden while Safe', (await gate('mcp__rpf__create_component', {})).behavior === 'deny');
        ok('gate: switch_app never', (await gate('mcp__rpf__switch_app', {})).behavior === 'deny');

        const t = turnTokens({
            usage: {
                input_tokens: 100,
                cache_read_input_tokens: 50,
                cache_creation_input_tokens: 25,
                output_tokens: 10,
            },
        } as any);
        ok('usage: cache reads and writes count as input', t.input === 175 && t.cachedInput === 50 && t.output === 10);
        ok(
            'usage: a turn costs the difference from the session total; a lower total is a new process',
            turnCost(0.5, undefined) === 0.5 &&
                Math.abs(turnCost(0.677, 0.624) - 0.053) < 1e-9 &&
                turnCost(0.09, 0.7) === 0.09
        );
        const lim = readRateLimit({
            status: 'rejected',
            rateLimitType: 'seven_day_sonnet',
            resetsAt: Date.now() / 1000 + 3600 * 2 + 120,
        });
        ok(
            'limit: rejected blocks with a reset time',
            !!lim?.blocked && /weekly Sonnet limit resets in 2h/.test(lim.message),
            lim?.message
        );
        ok(
            'limit: allowed with overage does not block',
            !readRateLimit({ status: 'rejected', overageStatus: 'allowed' })?.blocked
        );
        ok(
            'outcome: success is completed',
            outcomeOf({ subtype: 'success', is_error: false } as any, null).state === 'completed'
        );
        ok(
            'outcome: aborted streaming is interrupted',
            outcomeOf(
                { subtype: 'error_during_execution', terminal_reason: 'aborted_streaming', errors: [] } as any,
                null
            ).state === 'interrupted'
        );
        ok(
            'effort: ultrathink is a prompt prefix',
            compileEffort('claude-opus-5-5', 'ultrathink').promptPrefix === 'Ultrathink:\n'
        );
        ok('effort: default from the catalog', compileEffort('claude-sonnet-5-5').effort === 'high');
        ok(
            'replay matcher: subset',
            subsetMatches({ a: [], b: { c: 1 } }, { a: [], b: { c: 1, d: 2 }, e: 3 }) &&
                !subsetMatches({ a: [] }, { a: [1] })
        );
        // The replay checks the query options: a query without isolation fails the transcript.
        let mismatch = '';
        try {
            const s = replayRunner(join(FIX, 'simple', 'claude_transcript.ndjson')).open({
                settingSources: ['user'],
                canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
            } as any);
            for await (const _ of s) void _;
        } catch (e) {
            mismatch = (e as Error).message;
        }
        ok('replay: options without isolation are a mismatch', /query options differ/.test(mismatch), mismatch);
    }

    // A Claude connection, its status (the replay's signed-in account), and the picker.
    await trpc(
        'settings.saveConnection',
        { connection: { id: 'claude', kind: 'claude-subscription', name: 'Claude' } },
        true
    );
    use('simple');
    const st = await trpc('claude.refresh', undefined, true);
    ok(
        'status: ready from the probe',
        st.status === 'ready' && /Authenticated · Claude Max Subscription/.test(st.headline),
        st.headline
    );
    ok('status: bundled Claude Code version', /^\d+\.\d+\.\d+$/.test(st.version), st.version);
    const models = await trpc('models');
    const cm = models.find((g: any) => g.kind === 'claude-subscription');
    ok(
        'picker: Claude models with Reasoning options',
        cm?.ready &&
            cm.models.some((m: any) => m.id === 'claude-opus-5-5') &&
            cm.efforts.some((e: any) => e.id === 'xhigh')
    );
    const sel = { connectionId: 'claude', model: 'claude-sonnet-5-5' };

    // simple
    let c = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setModel', { projectId: pid, chatId: c.id, model: sel }, true);
    let r = await send(pid, c.id, 'Say hello');
    const types = r.chunks.map((x) => x.type);
    ok(
        'simple: reasoning and text stream',
        types.includes('reasoning-delta') && types.includes('text-delta'),
        types.join(',')
    );
    ok('simple: start carries the claude runner', r.chunks[0]?.messageMetadata?.runner === 'claude');
    const fin = r.chunks.find((x) => x.type === 'finish');
    ok(
        'simple: finish has usage with the API-equivalent cost',
        fin?.messageMetadata?.usage?.apiEquivalent === 0.0123 && fin.messageMetadata.usage.cost === null
    );
    await waitIdle(c.id);
    let rec = await trpc('chats.get', { projectId: pid, chatId: c.id });
    ok(
        'simple: persisted with the SDK session id',
        rec.messages.length === 2 && rec.sdkSessionId === '0f0e0d0c-0b0a-4909-8807-060504030201'
    );
    ok('simple: text persisted', JSON.stringify(rec.messages[1].parts).includes('What should we build today?'));
    const u = await trpc('chats.usage', { projectId: pid, chatId: c.id });
    ok(
        'simple: usage row (tokens, no money)',
        u.totals.calls === 1 && u.totals.cost === 0 && u.totals.input > 0,
        JSON.stringify(u.totals)
    );

    // multi_turn: the second prompt goes to the same open session.
    use('multi_turn');
    c = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setModel', { projectId: pid, chatId: c.id, model: sel }, true);
    await send(pid, c.id, 'First question');
    await waitIdle(c.id);
    r = await send(pid, c.id, 'Second question');
    ok('multi-turn: second answer on the same session', JSON.stringify(r.chunks).includes('same session'));
    await waitIdle(c.id);
    rec = await trpc('chats.get', { projectId: pid, chatId: c.id });
    ok('multi-turn: four messages', rec.messages.length === 4);
    {
        // total_cost_usd is cumulative for the session (0.0123, then 0.03): each turn stores its own share.
        const costs = rec.messages
            .filter((m: any) => m.role === 'assistant')
            .map((m: any) => m.metadata?.usage?.apiEquivalent);
        ok(
            'multi-turn: each turn costs its own share of the session total',
            costs[0] === 0.0123 && Math.abs(costs[1] - 0.0177) < 1e-9,
            JSON.stringify(costs)
        );
    }

    // multi_turn_writes: the session's hooks are made by its first turn; a write on the second turn must still be
    // recorded under the second turn (per-turn undo, diffs and rewind read the ledger's turnId).
    use('multi_turn_writes');
    c = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setModel', { projectId: pid, chatId: c.id, model: sel }, true);
    await send(pid, c.id, 'Write the first note');
    await waitIdle(c.id);
    r = await send(pid, c.id, 'Write the second note');
    ok('multi-turn writes: no replay mismatch', !r.chunks.some((x) => x.type === 'error'));
    await waitIdle(c.id);
    {
        rec = await trpc('chats.get', { projectId: pid, chatId: c.id });
        const users = rec.messages.filter((m: any) => m.role === 'user').map((m: any) => m.id);
        const edits = srv.ctx.ledger.all(pid).filter((e) => e.chatId === c.id);
        const turnOf = (path: string) => edits.find((e) => e.path === path)?.turnId;
        ok('multi-turn writes: two ledger records', edits.length === 2, JSON.stringify(edits));
        ok('multi-turn writes: turn 1 write under turn 1', turnOf('notes-a.md') === users[0], turnOf('notes-a.md'));
        ok('multi-turn writes: turn 2 write under turn 2', turnOf('notes-b.md') === users[1], turnOf('notes-b.md'));
    }

    // tool_allowed: a read-only command and a write, recorded in the ledger.
    use('tool_allowed');
    c = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setModel', { projectId: pid, chatId: c.id, model: sel }, true);
    r = await send(pid, c.id, 'Update the readme');
    const inputs = r.chunks.filter((x) => x.type === 'tool-input-available');
    ok(
        'allowed: tools under Forge names',
        inputs.map((x) => x.toolName).join(',') === 'shell,write_file',
        inputs.map((x) => x.toolName).join(',')
    );
    ok('allowed: no approvals asked', !r.chunks.some((x) => x.type === 'tool-approval-request'));
    const wout = r.chunks.find((x) => x.type === 'tool-output-available' && x.output?.editId);
    ok(
        'allowed: the write has an editId and line stats',
        !!wout && wout.output.path === 'README.md' && wout.output.added >= 1
    );
    ok('allowed: the file changed', readFileSync(join(PROJ, 'README.md'), 'utf8').includes('Updated by Claude'));
    await waitIdle(c.id);
    const d = await trpc('edits.diff', { projectId: pid, editId: wout?.output.editId });
    ok('allowed: ledger has before and after', d.old === '# Demo\n' && d.new.includes('Updated by Claude'));
    const undo = await trpc('edits.undo', { projectId: pid, chatId: c.id, editId: wout?.output.editId }, true);
    ok('allowed: undo restores the file', undo.ok && readFileSync(join(PROJ, 'README.md'), 'utf8') === '# Demo\n');

    // rpf_tools: rpf's lookups run with exactly the model's input (no `workspace` added), workspace tools get the
    // project pinned, and the tools that don't apply are left out of Claude's list. The definitions stand in for
    // `rpf mcp`'s list (this test has no profile): the same names, effect classes and `workspace` arguments.
    const realDefs = srv.ctx.mcp.definitions.bind(srv.ctx.mcp);
    srv.ctx.mcp.definitions = async () => [
        { name: 'search_docs', readOnly: true, effect: 'read', pinned: false },
        { name: 'read_doc', readOnly: true, effect: 'read', pinned: false },
        { name: 'lookup_api', readOnly: true, effect: 'read', pinned: false },
        { name: 'workspace_status', readOnly: true, effect: 'read', pinned: true },
        { name: 'create_component', readOnly: false, effect: 'remote-write', pinned: false },
        { name: 'switch_app', readOnly: false, effect: 'never', pinned: false },
    ];
    use('rpf_tools');
    c = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setModel', { projectId: pid, chatId: c.id, model: sel }, true);
    r = await send(pid, c.id, 'Look up the subheader docs');
    const rpfRows = r.chunks.filter((x) => x.type === 'tool-input-available').map((x) => x.toolName);
    ok(
        'rpf tools: search_docs, read_doc, lookup_api and workspace_status run under their own names',
        rpfRows.join(',') === 'search_docs,read_doc,lookup_api,workspace_status',
        rpfRows.join(',')
    );
    ok(
        'rpf tools: none failed (the replay checked each one ran with exactly the expected input)',
        !r.chunks.some((x) => x.type === 'tool-output-error' || x.type === 'error'),
        JSON.stringify(r.chunks.filter((x) => x.type === 'tool-output-error' || x.type === 'error')).slice(0, 300)
    );
    await waitIdle(c.id);
    srv.ctx.mcp.definitions = realDefs;

    // resume_stall: Claude Code never answers after the prompt. The turn fails visibly within the first-event
    // timeout, the chat is free again (no "already running"), and the stored session id is dropped.
    {
        process.env.FORGE_CLAUDE_FIRST_EVENT_MS = '800';
        use('resume_stall');
        const cs = await trpc('chats.create', { projectId: pid }, true);
        await trpc('chats.setModel', { projectId: pid, chatId: cs.id, model: sel }, true);
        const t0 = Date.now();
        const rs = await send(pid, cs.id, 'revert the changes');
        const err = rs.chunks.find((x) => x.type === 'error');
        ok(
            'stall: the turn fails visibly within the first-event timeout',
            !!err && /didn.t respond/.test(err.errorText) && Date.now() - t0 < 10_000,
            JSON.stringify(err)
        );
        await waitIdle(cs.id);
        const listed = (await trpc('chats.list', { projectId: pid })).find((x: any) => x.id === cs.id);
        ok('stall: the chat is free again', listed && !listed.running);
        delete process.env.FORGE_CLAUDE_FIRST_EVENT_MS;
    }

    // tool_denied: the composer declines while the stream is open; rpf push is refused by the gate.
    use('tool_denied');
    c = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setModel', { projectId: pid, chatId: c.id, model: sel }, true);
    let reason = '';
    r = await send(pid, c.id, 'Install a package', async (ch) => {
        if (ch.type !== 'tool-approval-request') return;
        reason = ch.reason;
        await trpc('chats.answerSdk', { chatId: c.id, approvalId: ch.approvalId, approved: false }, true);
    });
    ok(
        'denied: one approval, kind command',
        r.chunks.filter((x) => x.type === 'tool-approval-request').length === 1 && /^command:/.test(reason),
        reason
    );
    ok(
        'denied: approval id is sdk-prefixed',
        r.chunks.find((x) => x.type === 'tool-approval-request')?.approvalId.startsWith('sdk:')
    );
    ok(
        'denied: response and denied output',
        r.chunks.some((x) => x.type === 'tool-approval-response' && x.approved === false) &&
            r.chunks.some((x) => x.type === 'tool-output-denied')
    );
    ok(
        'denied: rpf push shows as a failed command',
        r.chunks.some((x) => x.type === 'tool-output-error' && /push dialog/.test(x.errorText))
    );
    let late = '';
    try {
        await trpc('chats.answerSdk', { chatId: c.id, approvalId: 'sdk:nope', approved: true }, true);
    } catch (e) {
        late = (e as Error).message;
    }
    ok('denied: unknown approval id refused', /Nothing is waiting/.test(late));
    await waitIdle(c.id);

    // ask_user: AskUserQuestion becomes the ask card; the answer goes back through answerSdk.
    use('ask_user');
    c = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setModel', { projectId: pid, chatId: c.id, model: sel }, true);
    r = await send(pid, c.id, 'Pick a color', async (ch) => {
        if (ch.type === 'tool-input-available' && ch.toolName === 'ask')
            await trpc('chats.answerSdk', { chatId: c.id, toolCallId: ch.toolCallId, answer: 'Green' }, true);
    });
    const askIn = r.chunks.find((x) => x.type === 'tool-input-available' && x.toolName === 'ask');
    ok(
        'ask: question with choices',
        askIn?.input.question === 'Which accent color?' &&
            askIn.input.header === 'Color' &&
            askIn.input.choices.map((x: any) => x.label).join() === 'Blue,Green',
        JSON.stringify(askIn?.input)
    );
    ok(
        'ask: answer is the output',
        r.chunks.some((x) => x.type === 'tool-output-available' && x.output?.answer === 'Green')
    );
    await waitIdle(c.id);

    // ask_many: one call with three questions. Each becomes a card once the one before it is answered, and all the
    // answers go back together (the transcript checks the tool's input against them).
    use('ask_many');
    c = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setModel', { projectId: pid, chatId: c.id, model: sel }, true);
    const replies = ['Table', 'Teal, like the logo', 'Number, State'];
    const order: string[] = [];
    r = await send(pid, c.id, 'Plan the page', async (ch) => {
        if (ch.type === 'tool-output-available' && ch.output?.answer) order.push(`answer ${ch.output.answer}`);
        if (ch.type !== 'tool-input-available' || ch.toolName !== 'ask') return;
        order.push(`ask ${ch.input.question}`);
        await trpc(
            'chats.answerSdk',
            { chatId: c.id, toolCallId: ch.toolCallId, answer: replies[ch.input.step - 1] },
            true
        );
    });
    const cards = r.chunks.filter((x) => x.type === 'tool-input-available' && x.toolName === 'ask');
    ok(
        'ask: every question of a call is asked, one after the other',
        order.join(' | ') ===
            'ask How should the cases page open? | answer Table | ask Which accent color? | answer Teal, like the logo | ask Which columns? | answer Number, State',
        order.join(' | ')
    );
    ok(
        'ask: cards keep headers, descriptions, previews, multi-select and their place',
        cards[0]?.input.header === 'Layout' &&
            cards[0].input.choices[0].description === 'Dense rows with sorting and filters.' &&
            /^Number {5}State\n/.test(cards[0].input.choices[0].preview) &&
            cards[2]?.input.multiSelect === true &&
            cards[2].input.step === 3 &&
            cards[2].input.steps === 3,
        JSON.stringify(cards.map((x) => x.input))
    );
    ok(
        'ask: every answer reached Claude and the turn went on',
        r.chunks.some((x) => x.type === 'text-delta' && /Noted/.test(x.delta)) &&
            !r.chunks.some((x) => x.type === 'error'),
        JSON.stringify(r.chunks.slice(-4))
    );
    await waitIdle(c.id);

    // interrupt: Stop interrupts the query; the turn ends and the session closes.
    use('interrupt');
    c = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setModel', { projectId: pid, chatId: c.id, model: sel }, true);
    let stopped = false;
    r = await send(pid, c.id, 'Write a long essay', async (ch) => {
        if (ch.type === 'text-delta' && !stopped) {
            stopped = true;
            await trpc('chats.stop', { chatId: c.id }, true);
        }
    });
    ok('interrupt: stream ended after Stop', stopped && r.chunks.some((x) => x.type === 'finish'));
    ok('interrupt: no error shown for a stop', !r.chunks.some((x) => x.type === 'error'));
    await waitIdle(c.id);
    rec = await trpc('chats.get', { projectId: pid, chatId: c.id });
    ok('interrupt: partial text kept', JSON.stringify(rec.messages).includes('Once upon a time') && !rec.running);

    // Steering (the reference app's native steer): a message sent while the turn runs goes into the live query with
    // priority "next", shows in the turn where it was sent, and is delivered once Claude echoes its uuid.
    {
        /** The steer chunks of a stream: its id and every status it went through. */
        const steerChunks = (chunks: any[]) => chunks.filter((x) => x.type === 'data-steer');
        /** The turn's assistant message as saved, its parts reduced to their kinds and texts. */
        const savedParts = async (chatId: string) => {
            const saved = await trpc('chats.get', { projectId: pid, chatId });
            const a = saved.messages[saved.messages.length - 1];
            return (a.parts as any[])
                .filter((p) => p.type !== 'step-start')
                .map((p) =>
                    p.type === 'data-steer'
                        ? `steer:${p.data.text}:${p.data.status}`
                        : p.type === 'text'
                          ? `text:${p.text.trim()}`
                          : p.type
                );
        };

        use('steer');
        let sc = await trpc('chats.create', { projectId: pid }, true);
        await trpc('chats.setModel', { projectId: pid, chatId: sc.id, model: sel }, true);
        let answer: any = null;
        let sr = await send(pid, sc.id, 'Build the card', async (ch) => {
            if (ch.type === 'tool-output-available' && !answer)
                answer = await trpc(
                    'chats.steer',
                    { projectId: pid, chatId: sc.id, text: 'Use the blue accent' },
                    true
                );
        });
        let steers = steerChunks(sr.chunks);
        ok(
            'steer: the running turn takes it (the transcript checked priority "next")',
            answer?.steered === true && typeof answer.id === 'string',
            JSON.stringify(answer)
        );
        ok(
            'steer: shown pending, then delivered once Claude echoes its uuid',
            steers.length === 2 &&
                steers.every((x) => x.id === answer?.id) &&
                steers[0].data.status === 'pending' &&
                steers[1].data.status === 'delivered' &&
                steers[0].data.text === 'Use the blue accent',
            JSON.stringify(steers)
        );
        ok('steer: the turn finishes normally', !sr.chunks.some((x) => x.type === 'error'));
        await waitIdle(sc.id);
        let parts = await savedParts(sc.id);
        ok(
            'steer: saved where it was sent, the reply to it after',
            parts.join(' | ') ===
                'tool-shell | steer:Use the blue accent:delivered | text:Switching to the blue accent.',
            parts.join(' | ')
        );
        const late = await trpc('chats.steer', { projectId: pid, chatId: sc.id, text: 'Too late' }, true);
        ok(
            'steer: after the turn ended it is refused (the composer sends it as the next turn)',
            late.steered === false
        );

        // Claude ends its native turn before reading the steer: the turn keeps reading and the answer joins it.
        use('steer_late');
        sc = await trpc('chats.create', { projectId: pid }, true);
        await trpc('chats.setModel', { projectId: pid, chatId: sc.id, model: sel }, true);
        answer = null;
        sr = await send(pid, sc.id, 'Say done', async (ch) => {
            if (ch.type === 'text-end' && !answer)
                answer = await trpc('chats.steer', { projectId: pid, chatId: sc.id, text: 'Also add a footer' }, true);
        });
        const fin = sr.chunks.find((x) => x.type === 'finish');
        ok(
            'steer late: one turn with both replies, the steer between them',
            answer?.steered === true && sr.chunks.filter((x) => x.type === 'finish').length === 1,
            JSON.stringify(answer)
        );
        await waitIdle(sc.id);
        parts = await savedParts(sc.id);
        ok(
            'steer late: saved in order, delivered',
            parts.join(' | ') === 'text:Done. | steer:Also add a footer:delivered | text:Footer added.',
            parts.join(' | ')
        );
        // Each result counts only its own native turn: 2600 in (900 cached) and 120 out, twice. The cost is the
        // difference of Claude's running total ($0.05 for a fresh session).
        const lu = fin?.messageMetadata?.usage;
        ok(
            'steer late: usage adds both segments, the cost is the running total',
            lu?.input === 5200 &&
                lu.cachedInput === 1800 &&
                lu.output === 240 &&
                Math.abs(lu.apiEquivalent - 0.05) < 1e-9,
            JSON.stringify(lu)
        );
        const lrec = await trpc('chats.get', { projectId: pid, chatId: sc.id });
        const lusage = await trpc('chats.usage', { projectId: pid, chatId: sc.id });
        ok(
            'steer late: one usage row, the chat keeps the running total',
            lusage.totals.calls === 1 && lrec.sdkCostTotal === 0.05 && !lrec.running,
            JSON.stringify(lusage.totals)
        );

        // A result cut short by the steer (aborted_streaming) is a segment, not the end.
        use('steer_cut');
        sc = await trpc('chats.create', { projectId: pid }, true);
        await trpc('chats.setModel', { projectId: pid, chatId: sc.id, model: sel }, true);
        answer = null;
        sr = await send(pid, sc.id, 'Write the page', async (ch) => {
            if (ch.type === 'text-delta' && !answer)
                answer = await trpc(
                    'chats.steer',
                    { projectId: pid, chatId: sc.id, text: 'Make it two columns' },
                    true
                );
        });
        const cu2 = sr.chunks.find((x) => x.type === 'finish')?.messageMetadata?.usage;
        ok(
            'steer cut: the turn goes on after the cut-off reply',
            !sr.chunks.some((x) => x.type === 'error') &&
                cu2?.input === 5200 &&
                Math.abs(cu2.apiEquivalent - 0.03) < 1e-9,
            JSON.stringify(cu2)
        );
        await waitIdle(sc.id);
        parts = await savedParts(sc.id);
        ok(
            'steer cut: the cut-off text, the steer, then the answer',
            parts.join(' | ') ===
                'text:Starting the page | steer:Make it two columns:delivered | text:Two columns it is.',
            parts.join(' | ')
        );

        // Stop while the steer is unread: dropped (the composer sends it next).
        use('steer_stop');
        sc = await trpc('chats.create', { projectId: pid }, true);
        await trpc('chats.setModel', { projectId: pid, chatId: sc.id, model: sel }, true);
        answer = null;
        sr = await send(pid, sc.id, 'Write a long essay', async (ch) => {
            if (ch.type === 'text-delta' && !answer) {
                answer = await trpc('chats.steer', { projectId: pid, chatId: sc.id, text: 'Make it short' }, true);
                await trpc('chats.stop', { chatId: sc.id }, true);
            }
        });
        steers = steerChunks(sr.chunks);
        ok(
            'steer stop: the unread steer is dropped',
            answer?.steered === true && steers[steers.length - 1]?.data.status === 'dropped',
            JSON.stringify(steers)
        );
        await waitIdle(sc.id);
        parts = await savedParts(sc.id);
        ok('steer stop: saved as dropped', parts.includes('steer:Make it short:dropped'), parts.join(' | '));

        // Claude never starts the steer: the held result ends the turn after the hold, the steer dropped.
        process.env.FORGE_CLAUDE_STEER_HOLD_MS = '300';
        use('steer_unread');
        sc = await trpc('chats.create', { projectId: pid }, true);
        await trpc('chats.setModel', { projectId: pid, chatId: sc.id, model: sel }, true);
        answer = null;
        const t0 = Date.now();
        sr = await send(pid, sc.id, 'Say done', async (ch) => {
            if (ch.type === 'text-end' && !answer)
                answer = await trpc('chats.steer', { projectId: pid, chatId: sc.id, text: 'One more thing' }, true);
        });
        delete process.env.FORGE_CLAUDE_STEER_HOLD_MS;
        steers = steerChunks(sr.chunks);
        const uu = sr.chunks.find((x) => x.type === 'finish')?.messageMetadata?.usage;
        ok(
            'steer unread: the turn ends after the hold with the held result, the steer dropped',
            answer?.steered === true &&
                Date.now() - t0 >= 300 &&
                steers[steers.length - 1]?.data.status === 'dropped' &&
                uu?.input === 2600 &&
                Math.abs(uu.apiEquivalent - 0.02) < 1e-9 &&
                !sr.chunks.some((x) => x.type === 'error'),
            JSON.stringify({ steers, uu })
        );
        await waitIdle(sc.id);

        const none = await trpc('chats.steer', { projectId: pid, chatId: 'no-such-chat', text: 'Hi' }, true);
        ok('steer: a chat without a running Claude turn refuses it', none.steered === false);
    }

    // Usage accounting (B9 Run A): a resumed session reports Claude's running total, and a stopped turn has no result.
    {
        use('cost_first');
        const cc = await trpc('chats.create', { projectId: pid }, true);
        await trpc('chats.setModel', { projectId: pid, chatId: cc.id, model: sel }, true);
        await send(pid, cc.id, 'First run');
        await waitIdle(cc.id);
        let crec = await trpc('chats.get', { projectId: pid, chatId: cc.id });
        ok('cost: the running total is saved on the chat', crec.sdkCostTotal === 0.4, String(crec.sdkCostTotal));
        // A Safety change reopens the session, resuming the same conversation.
        await trpc(
            'chats.setSafety',
            { projectId: pid, chatId: cc.id, safety: { remoteWrites: false, browserWrites: true } },
            true
        );
        use('cost_stop');
        let halted = false;
        const sr = await send(pid, cc.id, 'Second run', async (ch) => {
            if (ch.type === 'text-delta' && !halted) {
                halted = true;
                await trpc('chats.stop', { chatId: cc.id }, true);
            }
        });
        const sfin = sr.chunks.find((x) => x.type === 'finish');
        const su = sfin?.messageMetadata?.usage;
        // The stream's tokens: 1000 uncached + 2000 cache reads in, 60 out. Priced at the first turn's rate:
        // $0.40 for (1700 + 900×0.1 + 120×5) units → 1000 + 200 + 300 units.
        const est = (0.4 / (1700 + 90 + 600)) * (1000 + 200 + 300);
        ok(
            'cost: a stopped turn records its tokens',
            halted && su?.input === 3000 && su.cachedInput === 2000 && su.output === 60,
            JSON.stringify(su)
        );
        ok(
            'cost: a stopped turn gets an estimate, marked as one',
            su?.estimated === true && Math.abs(su.apiEquivalent - est) < 1e-9,
            JSON.stringify(su)
        );
        await waitIdle(cc.id);
        let cu = await trpc('chats.usage', { projectId: pid, chatId: cc.id });
        ok('cost: the stopped turn has a usage row', cu.totals.calls === 2, JSON.stringify(cu.totals));
        use('cost_resume');
        const tr = await send(pid, cc.id, 'Third run');
        const tcost = tr.chunks.find((x) => x.type === 'finish')?.messageMetadata?.usage?.apiEquivalent;
        ok(
            "cost: a resumed turn costs the difference from the chat's total, not Claude's cumulative total",
            Math.abs(tcost - (0.8 - 0.4 - est)) < 1e-9,
            String(tcost)
        );
        await waitIdle(cc.id);
        cu = await trpc('chats.usage', { projectId: pid, chatId: cc.id });
        crec = await trpc('chats.get', { projectId: pid, chatId: cc.id });
        ok(
            "cost: the turns add up to Claude's own session total",
            cu.totals.calls === 3 && Math.abs(cu.totals.apiEquivalent - 0.8) < 1e-9 && crec.sdkCostTotal === 0.8,
            JSON.stringify(cu.totals)
        );
        const report = await trpc('usage.report', { days: 0 });
        ok(
            'cost: the Usage report carries the API-equivalent estimate per connection and day',
            Object.values(report.connectionDays).some((d: any) => d.apiEquivalent > 0),
            JSON.stringify(report.connectionDays)
        );
    }

    // usage_limit: the banner state and a refusal to start another turn while blocked.
    use('usage_limit');
    c = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setModel', { projectId: pid, chatId: c.id, model: sel }, true);
    r = await send(pid, c.id, 'Keep going');
    const err = r.chunks.find((x) => x.type === 'error');
    ok(
        'limit: the turn fails with the limit message',
        /usage limit reached/i.test(err?.errorText || ''),
        err?.errorText
    );
    await waitIdle(c.id);
    const st2 = await trpc('claude.status');
    ok('limit: status carries the banner', st2.limit?.blocked && /5-hour/.test(st2.limit.message));
    const again = await send(pid, c.id, 'Keep going');
    ok('limit: a new turn is refused while blocked', again.status === 429 && again.body.code === 'usage_limit');

    // Reset the limit for the remaining scenarios (a successful turn clears it in normal use).
    use('compaction');
    c = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setModel', { projectId: pid, chatId: c.id, model: sel }, true);
    // The limit blocks new turns until a turn succeeds; clear it the way the UI's Retry would after the reset time.
    await trpc('claude.clearLimit', undefined, true);
    r = await send(pid, c.id, 'Continue the refactor');
    ok(
        'compaction: turn completes',
        r.chunks.some((x) => x.type === 'finish') && !r.chunks.some((x) => x.type === 'error')
    );
    await waitIdle(c.id);
    rec = await trpc('chats.get', { projectId: pid, chatId: c.id });
    const cp = rec.compactions?.[0];
    ok('compaction: divider recorded with token counts', cp?.before === 27445 && cp.after === 1192, JSON.stringify(cp));

    // redirect: a message sent while an approval waits declines it with the message as feedback (the replay checks
    // the deny text Claude gets), and an image in a tool result shows on the row as a saved screenshot.
    use('redirect');
    c = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setModel', { projectId: pid, chatId: c.id, model: sel }, true);
    r = await send(pid, c.id, 'Look at the preview', async (ch) => {
        if (ch.type !== 'tool-approval-request') return;
        await trpc(
            'chats.answerSdk',
            {
                chatId: c.id,
                approvalId: ch.approvalId,
                approved: false,
                feedback: 'use the existing date picker instead',
            },
            true
        );
    });
    ok(
        'redirect: no replay mismatch (the deny message carries the words)',
        !r.chunks.some((x) => x.type === 'error'),
        JSON.stringify(r.chunks.filter((x) => x.type === 'error'))
    );
    ok(
        'redirect: the declined row keeps the words',
        r.chunks.some(
            (x) =>
                x.type === 'tool-approval-response' &&
                x.approved === false &&
                x.reason === 'use the existing date picker instead'
        ),
        JSON.stringify(r.chunks.filter((x) => x.type === 'tool-approval-response'))
    );
    const shot = r.chunks.find((x) => x.type === 'tool-output-available' && Array.isArray(x.output?.screenshots));
    ok(
        'redirect: the image the agent saw shows on its row, placeholders gone',
        shot?.output.screenshots.length === 1 &&
            /^[0-9a-f]{64}\.png$/.test(shot.output.screenshots[0]) &&
            !JSON.stringify(shot.output).includes('Image: source'),
        JSON.stringify(shot?.output)
    );
    await waitIdle(c.id);

    // api_error: the status, the code and its meaning replace Claude Code's guess at a cause.
    use('api_error');
    c = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setModel', { projectId: pid, chatId: c.id, model: sel }, true);
    r = await send(pid, c.id, 'Say hello');
    const ae = r.chunks.find((x) => x.type === 'error');
    ok(
        'api error: HTTP 403 and oauth_org_not_allowed named, no guess shown',
        /HTTP 403 · oauth_org_not_allowed/.test(ae?.errorText || '') &&
            !r.chunks.some((x) => JSON.stringify(x).includes('plan has ended')),
        JSON.stringify(r.chunks.filter((x) => x.type === 'error' || x.type === 'text-delta'))
    );
    await waitIdle(c.id);

    // tools_restart: a session records the rpf tool definitions it was given. The next turn resumes while they match;
    // once a definition changes, the turn starts a fresh session that carries the conversation over, tells the agent
    // which tools changed, and shows one row. The listing is swapped per step; the MCP server never starts (replay).
    {
        const claude = srv.ctx.claude;
        const realListing = srv.ctx.mcp.listing.bind(srv.ctx.mcp);
        const realDefs = srv.ctx.mcp.definitions.bind(srv.ctx.mcp);
        const v1 = [
            { name: 'create_page', description: 'Creates a page: list, form', inputSchema: { type: 'object' } },
            { name: 'list_portals', description: 'Lists portals', inputSchema: { type: 'object' } },
        ];
        let listed: any[] = v1;
        srv.ctx.mcp.listing = async () => listed;
        srv.ctx.mcp.definitions = async () =>
            listed.map((d) => ({ name: d.name, readOnly: true, effect: 'read' as const, pinned: false }));
        core.profileFor = () => 'dev';
        const opened: any[] = [];
        const offered: any[] = [];
        claude.setRunner({
            get kind() {
                return `replay:${process.env.FORGE_CLAUDE_REPLAY}`;
            },
            open(o: any) {
                opened.push(o);
                const q = replayRunner(process.env.FORGE_CLAUDE_REPLAY!, { delayMs: 0 }).open(o);
                const offer = q.offer.bind(q);
                q.offer = (text: any, opts: any) => {
                    offered.push(text);
                    offer(text, opts);
                };
                return q;
            },
        } as any);
        const tc = await trpc('chats.create', { projectId: pid }, true);
        await trpc('chats.setModel', { projectId: pid, chatId: tc.id, model: sel }, true);
        use('tools_s1');
        const t1 = await send(pid, tc.id, 'Build the cases page');
        await waitIdle(tc.id);
        let rec = await trpc('chats.get', { projectId: pid, chatId: tc.id });
        ok(
            'tools: the first turn records the fingerprint with the session, MCP servers over stdin',
            opened.length === 1 &&
                !opened[0].resume &&
                opened[0].mcpServersDelivery === 'initialize' &&
                rec.sdkSessionId === '1a1a1a1a-0000-4000-8000-000000000001' &&
                !!rec.sdkTools?.hash &&
                !t1.chunks.some((x) => x.type === 'data-tools-changed'),
            JSON.stringify({ n: opened.length, s: rec.sdkSessionId, t: rec.sdkTools, d: opened[0]?.mcpServersDelivery })
        );
        // Same definitions, listed in another order with other formatting: the session resumes.
        claude.closeSession(tc.id);
        listed = [
            { inputSchema: { type: 'object' }, description: 'Lists  portals', name: 'list_portals' },
            { name: 'create_page', description: 'Creates a page:\n list, form', inputSchema: { type: 'object' } },
        ];
        use('tools_s1');
        const t2 = await send(pid, tc.id, 'And the title');
        await waitIdle(tc.id);
        ok(
            'tools: unchanged definitions resume the session, with no row and no carried history',
            opened.length === 2 &&
                opened[1].resume === '1a1a1a1a-0000-4000-8000-000000000001' &&
                !t2.chunks.some((x) => x.type === 'data-tools-changed') &&
                JSON.stringify(offered[1]) === JSON.stringify('And the title'),
            JSON.stringify({ resume: opened[1]?.resume, offered: offered[1] })
        );
        // create_page gains a kind and where_used appears, while the session is still open: it restarts.
        listed = [
            { name: 'create_page', description: 'Creates a page: list, form, kanban', inputSchema: { type: 'object' } },
            { name: 'list_portals', description: 'Lists portals', inputSchema: { type: 'object' } },
            { name: 'where_used', description: 'Where a component is used', inputSchema: { type: 'object' } },
        ];
        use('tools_s2');
        const t3 = await send(pid, tc.id, 'Now add a kanban');
        await waitIdle(tc.id);
        rec = await trpc('chats.get', { projectId: pid, chatId: tc.id });
        const row = t3.chunks.find((x) => x.type === 'data-tools-changed');
        const first = String(offered[2] || '');
        ok(
            'tools: a changed definition starts a fresh session (no resume)',
            opened.length === 3 && !opened[2].resume && !!opened[2].sessionId,
            JSON.stringify({ n: opened.length, resume: opened[2]?.resume })
        );
        ok(
            'tools: one row naming the added and changed tools',
            t3.chunks.filter((x) => x.type === 'data-tools-changed').length === 1 &&
                row?.data.added.join() === 'where_used' &&
                row?.data.changed.join() === 'create_page',
            JSON.stringify(row)
        );
        ok(
            'tools: the first prompt carries the conversation, then the note, then the message',
            first.includes('<previous_conversation>') &&
                first.indexOf('User: Build the cases page') < first.indexOf('Answer from the first session.') &&
                first.includes('User: And the title') &&
                first.indexOf('added where_used') > first.indexOf('</previous_conversation>') &&
                first.endsWith('Now add a kanban'),
            first.slice(0, 600)
        );
        ok(
            'tools: the chat keeps its history and records the new session and fingerprint',
            rec.messages.length === 6 &&
                rec.sdkSessionId === '2b2b2b2b-0000-4000-8000-000000000002' &&
                rec.sdkTools?.hash !== undefined &&
                rec.messages[5].parts.some((p: any) => p.type === 'data-tools-changed'),
            JSON.stringify({ n: rec.messages.length, s: rec.sdkSessionId })
        );
        // The next turn with the same definitions resumes the new session: no second restart.
        claude.closeSession(tc.id);
        use('tools_s2');
        const t4 = await send(pid, tc.id, 'Thanks');
        await waitIdle(tc.id);
        ok(
            'tools: after the restart, the same tools resume the new session',
            opened.length === 4 &&
                opened[3].resume === '2b2b2b2b-0000-4000-8000-000000000002' &&
                !t4.chunks.some((x) => x.type === 'data-tools-changed') &&
                JSON.stringify(offered[3]) === JSON.stringify('Thanks'),
            JSON.stringify({ resume: opened[3]?.resume, offered: offered[3] })
        );
        claude.closeSession(tc.id);
        claude.setRunner(null);
        srv.ctx.mcp.listing = realListing;
        srv.ctx.mcp.definitions = realDefs;
        delete core.profileFor;
    }

    // result_error: success subtype with is_error and a 401.
    use('result_error');
    c = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setModel', { projectId: pid, chatId: c.id, model: sel }, true);
    r = await send(pid, c.id, 'Say hello');
    const e2 = r.chunks.find((x) => x.type === 'error');
    ok('result error: sign-in message', /claude auth login/.test(e2?.errorText || ''), e2?.errorText);
    await waitIdle(c.id);

    // Plans (.plans/forge-portal-builder.md §6.3, B4). plan_mode: the chat in Plan mode opens the query with
    // permissionMode 'plan' and ExitPlanMode (the transcript checks both); a command outside the read list is refused;
    // ExitPlanMode's plan is saved to .plans/ and the call denied with the reference app's text (checked exactly).
    {
        use('plan_mode');
        const pc = await trpc('chats.create', { projectId: pid }, true);
        await trpc('chats.setModel', { projectId: pid, chatId: pc.id, model: sel }, true);
        await trpc('chats.setInteractionMode', { projectId: pid, chatId: pc.id, mode: 'plan' }, true);
        const pr = await send(pid, pc.id, 'Plan an HR portal');
        ok(
            'plan mode: no replay mismatch (permissionMode plan, ExitPlanMode offered, denial texts exact)',
            !pr.chunks.some((x) => x.type === 'error'),
            JSON.stringify(pr.chunks.filter((x) => x.type === 'error'))
        );
        const proposed = pr.chunks.find((x) => x.type === 'tool-input-available' && x.toolName === 'propose_plan');
        ok(
            'plan mode: ExitPlanMode shows as propose_plan',
            /# HR employee portal/.test(proposed?.input?.markdown || '')
        );
        const captured = pr.chunks.find(
            (x) => x.type === 'tool-output-available' && x.toolCallId === 'toolu_exit1' && x.output?.captured
        );
        ok('plan mode: the denied call shows as captured', captured?.output?.path === '.plans/hr-employee-portal.md');
        const planFile = join(PROJ, '.plans', 'hr-employee-portal.md');
        ok(
            'plan mode: saved to .plans/<slug>.md with the marker',
            readFileSync(planFile, 'utf8').startsWith('<!-- forge-plan -->\n# HR employee portal')
        );
        ok(
            'plan mode: the refused command shows as failed',
            pr.chunks.some((x) => x.type === 'tool-output-error' && /Plan mode is read-only/.test(x.errorText))
        );
        await waitIdle(pc.id);
        const plans = await trpc('plans.list', { projectId: pid, chatId: pc.id });
        ok(
            'plan mode: one plan-mode draft',
            plans.length === 1 && plans[0].source === 'plan-mode' && plans[0].status === 'draft',
            plans
        );
        const listed = (await trpc('chats.list', { projectId: pid })).find((x: any) => x.id === pc.id);
        ok('plan mode: Plan Ready', listed?.planReady === true);

        // Approve and build: the build message, the chat back in Build mode; the session reopens with permissionMode
        // 'default' (plan_build's query.open) and the prompt is exactly the prefix + path + phase + plan.
        const approved = await trpc('plans.approve', { projectId: pid, chatId: pc.id, planId: plans[0].id }, true);
        ok(
            'approve: the reference app prefix with the path and phase 1',
            approved.text.startsWith('PLEASE IMPLEMENT PHASE 1 OF THIS PLAN (.plans/hr-employee-portal.md):\n')
        );
        use('plan_build');
        const br = await send(pid, pc.id, approved.text);
        ok(
            'build: the session reopened in default mode and the prompt matched (no replay mismatch)',
            !br.chunks.some((x) => x.type === 'error'),
            JSON.stringify(br.chunks.filter((x) => x.type === 'error'))
        );
        const todo = br.chunks.find((x) => x.type === 'tool-input-available' && x.toolName === 'todo');
        ok('build: TodoWrite becomes a todo row', todo?.input?.todos?.[0]?.content === 'Build the layout');
        await waitIdle(pc.id);
        ok('build: P1.1 ticked in the file', /- \[x\] P1\.1/.test(readFileSync(planFile, 'utf8')));
        const after = (await trpc('plans.list', { projectId: pid, chatId: pc.id }))[0];
        ok(
            'build: the tick is not a change since approval',
            after.changedSinceApproval === false && after.status === 'implementing'
        );
        const next = await trpc('plans.next', { projectId: pid, chatId: pc.id }, true);
        ok(
            'build: auto-continue goes on to phase 2',
            next.action === 'continue' && /PHASE 2 OF THIS PLAN/.test(next.text),
            next
        );
    }

    // plan_file: the default flow. A plan file written with Write in Build mode is recorded, and its checks travel
    // with the write's output (an item without an id is an error).
    {
        use('plan_file');
        const fc = await trpc('chats.create', { projectId: pid }, true);
        await trpc('chats.setModel', { projectId: pid, chatId: fc.id, model: sel }, true);
        const fr = await send(pid, fc.id, 'Write a plan for the HR portal');
        const w = fr.chunks.find((x) => x.type === 'tool-output-available' && x.output?.path === '.plans/file-plan.md');
        ok('plan file: the write carries the plan checks', w?.output?.plan?.errors === 1, w?.output);
        await waitIdle(fc.id);
        const fp = await trpc('plans.list', { projectId: pid, chatId: fc.id });
        ok('plan file: recorded as a file draft', fp[0]?.source === 'file' && fp[0].title === 'File plan');
        let blocked = '';
        try {
            await trpc('plans.approve', { projectId: pid, chatId: fc.id, planId: fp[0].id }, true);
        } catch (e) {
            blocked = (e as Error).message;
        }
        ok('plan file: Approve blocked by the error', /block Approve/.test(blocked), blocked);
    }

    // A prompt that differs from the transcript fails the replay (Forge's side is checked too).
    use('simple');
    c = await trpc('chats.create', { projectId: pid }, true);
    await trpc('chats.setModel', { projectId: pid, chatId: c.id, model: sel }, true);
    r = await send(pid, c.id, 'Something else');
    ok(
        'replay: a different prompt is a mismatch',
        r.chunks.some((x) => x.type === 'error' && /expected the prompt/.test(x.errorText))
    );
    await waitIdle(c.id);

    // Several Claude connections (the reference app's "Multiple accounts"): paths expand, each connection probes and
    // caches its own status with its own CLAUDE_CONFIG_DIR, a chat on the second runs with its folder, and a chat's
    // Claude session only continues on a connection sharing that folder.
    {
        const H0 = join(TMP, 'userhome');
        ok('paths: ~ is the home folder', expandHomePath('~', H0) === H0);
        ok('paths: ~/ expands', expandHomePath('~/.claude_alt', H0) === join(H0, '.claude_alt'));
        ok('paths: ~\\ expands', expandHomePath('~\\.claude_alt', H0) === join(H0, '.claude_alt'));
        ok('paths: ~user is left alone', expandHomePath('~other/x', H0) === '~other/x');
        ok('paths: absolute is unchanged', expandHomePath(join(H0, 'x'), H0) === join(H0, 'x'));
        ok(
            'paths: a folder resolves to absolute',
            resolveUserPath('  ~/.claude_alt  ', H0) === join(H0, '.claude_alt')
        );
        ok(
            'paths: a relative folder resolves from the working folder',
            resolveUserPath('rel/dir', H0) === resolve('rel/dir')
        );
        ok('paths: empty stays empty', resolveUserPath('', H0) === '' && expandBinaryPath(undefined, H0) === '');
        ok('paths: a bare binary name stays a PATH lookup', expandBinaryPath('claude', H0) === 'claude');
        ok('paths: a binary under ~ expands', expandBinaryPath('~/bin/claude', H0) === join(H0, 'bin', 'claude'));

        const claude = srv.ctx.claude;
        const altDir = join(homedir(), '.forge-test-claude-alt');
        await trpc(
            'settings.saveConnection',
            {
                connection: {
                    id: 'claude-alt',
                    kind: 'claude-subscription',
                    name: 'Claude Alt',
                    homePath: '~/.forge-test-claude-alt',
                },
            },
            true
        );
        const saved = (await trpc('settings.get')).connections.find((x: any) => x.id === 'claude-alt');
        ok('paths: the stored folder keeps what the user typed', saved?.homePath === '~/.forge-test-claude-alt');
        ok(
            'paths: the connection env carries the expanded folder',
            claude.env(claude.connection('claude-alt')).CLAUDE_CONFIG_DIR === altDir
        );
        ok(
            'paths: the default connection sets no folder',
            !claude.env(claude.connection('claude')).CLAUDE_CONFIG_DIR || !!process.env.CLAUDE_CONFIG_DIR
        );
        ok(
            'continuation: two folders, two keys',
            claude.continuationKey(claude.connection('claude')) !==
                claude.continuationKey(claude.connection('claude-alt'))
        );

        // A probe that answers by config folder, as Claude Code does: each folder is its own account.
        const probed: { id: string; dir: string | undefined }[] = [];
        claude.setProbe(async ({ connection, env }) => {
            probed.push({ id: connection.id, dir: env.CLAUDE_CONFIG_DIR });
            const alt = env.CLAUDE_CONFIG_DIR === altDir;
            return {
                models: [],
                account: alt
                    ? { email: 'alt@example.test', subscriptionType: 'max', tokenSource: 'oauth' }
                    : { email: 'main@example.test', subscriptionType: 'max20', tokenSource: 'oauth' },
            } as any;
        });
        const peekBefore = await trpc('claude.statuses');
        ok(
            'status: both connections listed, unchecked after a probe change',
            peekBefore.claude?.status === 'unknown' && peekBefore['claude-alt']?.status === 'unknown',
            JSON.stringify(peekBefore)
        );
        const all = await trpc('claude.refreshAll', undefined, true);
        ok(
            'status: each connection shows its own account',
            all.claude?.message === 'Signed in as main@example.test' &&
                all['claude-alt']?.message === 'Signed in as alt@example.test' &&
                /Ultra/.test(all.claude.headline) &&
                /Max/.test(all['claude-alt'].headline),
            JSON.stringify(all)
        );
        ok(
            'status: each probe ran with its own CLAUDE_CONFIG_DIR',
            probed.length === 2 &&
                probed.find((p) => p.id === 'claude-alt')?.dir === altDir &&
                probed.find((p) => p.id === 'claude')?.dir !== altDir,
            JSON.stringify(probed)
        );
        ok('status: the folder shown is the expanded one', all['claude-alt'].configDir === altDir);
        const one = await trpc('claude.status', { connectionId: 'claude-alt' });
        ok('status: one connection by id', one.message === 'Signed in as alt@example.test');
        await trpc('claude.refreshAll', { force: false }, true);
        ok('cache: a fresh probe is reused per connection', probed.length === 2, String(probed.length));
        await trpc('claude.refresh', { connectionId: 'claude-alt' }, true);
        ok(
            'cache: Refresh on one card probes only that connection',
            probed.length === 3 && probed[2]!.id === 'claude-alt',
            JSON.stringify(probed)
        );
        // A changed folder makes that connection's cached status stale (the UI probes it again).
        await trpc(
            'settings.saveConnection',
            {
                connection: {
                    id: 'claude-alt',
                    kind: 'claude-subscription',
                    name: 'Claude Alt',
                    homePath: '~/.forge-test-claude-other',
                },
            },
            true
        );
        const stale = await trpc('claude.statuses');
        ok(
            'cache: a settings change makes only that connection stale',
            stale['claude-alt'].status === 'unknown' && stale.claude.status === 'ready',
            JSON.stringify(stale)
        );
        await trpc(
            'settings.saveConnection',
            {
                connection: {
                    id: 'claude-alt',
                    kind: 'claude-subscription',
                    name: 'Claude Alt',
                    homePath: '~/.forge-test-claude-alt',
                },
            },
            true
        );
        const models2 = await trpc('models');
        const mm = models2.find((g: any) => g.connectionId === 'claude');
        const ma = models2.find((g: any) => g.connectionId === 'claude-alt');
        ok(
            'picker: each Claude connection carries its own continuation key',
            !!mm?.continuationKey && !!ma?.continuationKey && mm.continuationKey !== ma.continuationKey
        );
        claude.setProbe(null);

        // A chat on the second connection: its session runs with that folder, and usage names the connection.
        use('simple');
        const base = replayRunner(process.env.FORGE_CLAUDE_REPLAY!, { delayMs: 0 });
        const opened: any[] = [];
        claude.setRunner({
            kind: base.kind,
            open(o) {
                opened.push(o);
                return base.open(o);
            },
        });
        const altSel = { connectionId: 'claude-alt', model: 'claude-sonnet-5-5' };
        const ac = await trpc('chats.create', { projectId: pid }, true);
        await trpc('chats.setModel', { projectId: pid, chatId: ac.id, model: altSel }, true);
        const ar = await send(pid, ac.id, 'Say hello');
        ok(
            'alt: the turn completes',
            ar.chunks.some((x) => x.type === 'finish') && !ar.chunks.some((x) => x.type === 'error'),
            JSON.stringify(ar.chunks.filter((x) => x.type === 'error'))
        );
        await waitIdle(ac.id);
        ok(
            'alt: the session runs with the expanded CLAUDE_CONFIG_DIR',
            opened.length === 1 && opened[0].env?.CLAUDE_CONFIG_DIR === altDir,
            opened[0]?.env?.CLAUDE_CONFIG_DIR
        );
        const arec = await trpc('chats.get', { projectId: pid, chatId: ac.id });
        ok(
            'alt: the chat records the session folder key',
            arec.sdkSessionId && arec.sdkContinuationKey === ma.continuationKey,
            arec.sdkContinuationKey
        );
        const rows = readUsage(HOME, pid).filter((x) => x.chatId === ac.id);
        ok(
            'alt: usage records the connection',
            rows.length > 0 && rows.every((x) => x.connectionId === 'claude-alt'),
            JSON.stringify(rows.map((x) => x.connectionId))
        );
        // Moving the chat to a connection with another folder is refused (its session lives in the other folder).
        await trpc('chats.setModel', { projectId: pid, chatId: ac.id, model: sel }, true);
        const moved = await send(pid, ac.id, 'Say hello');
        ok(
            'continuation: another folder cannot resume the chat',
            moved.status === 409 && moved.body.code === 'claude_account_mismatch',
            JSON.stringify(moved.body)
        );
        ok('continuation: no session opened for the refused turn', opened.length === 1);
        // Plan limits are per connection: a limit on the second account does not block the first.
        claude.setLimit('claude-alt', {
            blocked: true,
            message: 'Alt limit',
            resetsAt: new Date(Date.now() + 3600_000).toISOString(),
        } as any);
        const lm = await trpc('claude.status', { connectionId: 'claude' });
        const la = await trpc('claude.status', { connectionId: 'claude-alt' });
        ok('limit: per connection', !lm.limit && la.limit?.message === 'Alt limit');
        await trpc('claude.clearLimit', { connectionId: 'claude-alt' }, true);
        ok('limit: cleared per connection', !(await trpc('claude.status', { connectionId: 'claude-alt' })).limit);
        claude.setRunner(null);
        await trpc('settings.removeConnection', { id: 'claude-alt' }, true);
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
