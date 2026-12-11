/**
 * The agent's questions (shared/ask.ts, the own-key `ask` tool): choices as labels or with a description and a
 * preview, every question of an AskUserQuestion call, and two questions of one step answered together with the
 * development replay model. Claude's side through a transcript: test/claude.ts.
 *
 *   bun run test/ask.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startForge, type ForgeCore } from '#src/server/index.ts';
import { askTool } from '#src/server/agent/ask.ts';
import { ASK_LIMITS, askChoices, claudeQuestions, isTextLayout, othersOpen } from '#src/shared/ask.ts';

process.env.FORGE_MOCK_DELAY_MS = '0';
let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(
        `${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra).slice(0, 400)})` : ''}`
    );
};

/* ---------------- Reading choices and questions ---------------- */
{
    const c = askChoices(['Grid', { label: 'List', description: 'One per row', preview: '- a\n- b' }, 'Grid', {}, 7]);
    ok(
        'choices: labels and objects mix, unlabeled and repeated ones drop',
        c.map((x) => x.label).join() === 'Grid,List'
    );
    ok('choices: description and preview are kept', c[1]?.description === 'One per row' && c[1].preview === '- a\n- b');
    ok(
        'choices: a description that repeats the label is dropped',
        !askChoices([{ label: 'A', description: 'A' }])[0]!.description
    );
    ok('choices: at most six', askChoices([...'abcdefgh']).length === ASK_LIMITS.choices);
    ok(
        'choices: a long preview is cut',
        askChoices([{ label: 'A', preview: 'x'.repeat(9000) }])[0]!.preview!.length === ASK_LIMITS.preview + 1
    );
    ok('choices: none', askChoices(undefined).length === 0);
    const q = claudeQuestions({
        questions: [{ question: 'One?' }, { question: ' ' }, { question: 'Two?', header: 'H', multiSelect: true }],
    });
    ok(
        'questions: all with a text, numbered',
        q.length === 2 && q[0]!.step === 1 && q[1]!.step === 2 && q[1]!.steps === 2,
        q
    );
    ok('questions: header and multi-select', q[1]!.header === 'H' && q[1]!.multiSelect === true && !q[0]!.multiSelect);
    ok(
        'questions: a single one has no number',
        claudeQuestions({ questions: [{ question: 'One?' }] })[0]!.steps === undefined
    );
    ok('questions: an empty call can still be answered', claudeQuestions({}).length === 1);
    ok(
        'previews: a mockup keeps its layout',
        isTextLayout('┌──┐\n│ a│') && isTextLayout('Name     State\nA        Open')
    );
    ok(
        'previews: markdown is rendered',
        !isTextLayout('**Bold** and\n\n- a list') && !isTextLayout('```tsx\n<A   b />\n```')
    );
    const schema = askTool.inputSchema as any;
    ok('ask tool: plain labels', schema.safeParse({ question: 'Q?', choices: ['A', 'B'] }).success);
    ok(
        'ask tool: choices with details',
        schema.safeParse({
            question: 'Q?',
            header: 'H',
            choices: [{ label: 'A', description: 'd', preview: 'p' }, 'B'],
        }).success
    );
    ok(
        'ask tool: a choice needs a label',
        !schema.safeParse({ question: 'Q?', choices: [{ description: 'd' }] }).success
    );
}

/* ---------------- Two questions in one step, answered together ---------------- */
const TMP = mkdtempSync(join(tmpdir(), 'forge-ask-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
mkdirSync(PROJ, { recursive: true });
writeFileSync(join(PROJ, 'README.md'), '# Ask test\n');
const core: ForgeCore = {
    version: 'ask-test',
    home: HOME,
    secrets: null,
    findWorkspace: () => '',
    workspaceFacts: () => null,
    mcpCommand: () => ({ command: 'false', args: [] }),
    agentGuide: () => '',
};
const srv = await startForge({ core, appDir: join(TMP, 'noapp'), open: PROJ, devMock: true });
try {
    const st = JSON.parse(readFileSync(join(HOME, 'forge-server.json'), 'utf8'));
    const headers = {
        cookie: `forge_run=${st.run}; forge_csrf=${st.csrf}`,
        'x-forge-token': st.csrf,
        'content-type': 'application/json',
    };
    /** A tRPC mutation. */
    const call = async (path: string, input: unknown) =>
        (
            (await (
                await fetch(`${srv.url}/api/trpc/${path}`, { method: 'POST', headers, body: JSON.stringify(input) })
            ).json()) as any
        ).result.data;
    const pid = srv.ctx.store.projects()[0]!.id;
    await call('settings.saveConnection', { connection: { id: 'mock', kind: 'mock', name: 'Replay' } });
    await call('settings.setDefault', { which: 'chat', model: { connectionId: 'mock', model: 'replay' } });
    const chat = await call('chats.create', { projectId: pid });
    /** Posts one message and waits for the turn to end. */
    const post = async (message: unknown) => {
        const r = await fetch(`${srv.url}/api/chat`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ projectId: pid, chatId: chat.id, message }),
        });
        const body = await r.text();
        for (let i = 0; i < 100 && srv.ctx.runs.has(chat.id); i++) await new Promise((res) => setTimeout(res, 20));
        return body;
    };
    await post({ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'ask me in detail' }] });
    const stored = srv.ctx.store.chat(pid, chat.id)!.messages.at(-1)!;
    const asks = (stored.parts as any[]).filter((p) => p.type === 'tool-ask');
    ok(
        'two questions are open after one step',
        asks.length === 2 && asks.every((p) => p.state === 'input-available'),
        asks
    );
    ok(
        'a choice keeps its description and preview on the way',
        /^Number/.test(asks[0]?.input.choices[0].preview || '')
    );
    ok('answering the first waits for the second', othersOpen(stored.parts, asks[0].toolCallId));
    asks[0].state = 'output-available';
    asks[0].output = { answer: 'Table' };
    ok('answering the second sends both', !othersOpen(stored.parts, asks[1].toolCallId));
    asks[1].state = 'output-available';
    asks[1].output = { answer: 'No' };
    const body = await post(stored);
    const said = body
        .split('\n')
        .filter((l) => l.startsWith('data: {'))
        .map((l) => JSON.parse(l.slice(6)))
        .filter((x) => x.type === 'text-delta')
        .map((x) => x.delta)
        .join('');
    ok('both answers reach the model', said === 'You chose Table and No.', said || body.slice(-300));
} finally {
    await srv.close();
    rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
