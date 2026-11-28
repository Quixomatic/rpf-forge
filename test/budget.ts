/**
 * Context budget replay: rebuilds every step's model request of a recorded chat run through the same code a run uses
 * (`modelRequest` in agent/run.ts, the provider package's own request conversion) and measures what would be sent.
 * Nothing reaches a provider: the provider package gets a fetch that captures the request body and answers with an
 * empty completion. The recorded chat and its blobs are only read.
 *
 *   bun run test/budget.ts --chat <chat.json> --blobs <blobs folder> --workspace <workspace folder> [--kind zai|anthropic]
 *
 * Token counts are estimates: characters divided by a per-class ratio (prose and JSON ~3.6 characters a token; base64
 * image data, when a provider stringifies it, ~1.5, the ratio that reproduces the recorded run's billed input).
 * "Cacheable" is the part of each request that repeats the previous request's prefix byte for byte (message by
 * message), which is what implicit prefix caches can reuse.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateText, isStepCount } from 'ai';
import { startForge } from '../src/server/index.ts';
import { modelRequest } from '../src/server/agent/run.ts';
import { languageModel } from '../src/server/agent/providers.ts';
import { projectDir } from '../src/server/paths.ts';
import type { ForgeUIMessage } from '../src/server/store.ts';
import type { Connection } from '../src/server/settings.ts';

const arg = (name: string, fallback = '') => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1]! : fallback;
};
const chatFile = arg('chat');
const blobsDir = arg('blobs');
const workspace = arg('workspace');
const kind = arg('kind', 'zai') as 'zai' | 'anthropic';
const out = arg('out');
if (!chatFile || !workspace) {
    console.error('usage: bun run test/budget.ts --chat <chat.json> --blobs <dir> --workspace <dir> [--kind zai]');
    process.exit(2);
}

/** Characters per token for each class of request text (see the header). */
const TEXT_RATIO = 3.6;
const BASE64_RATIO = 1.5;
/** Tokens a native image part is billed (the screenshot's pixel count / 750 on Anthropic). */
const IMAGE_TOKENS = 1_600;
/** Prices per million tokens for the cost column (GLM 5.3 list prices; Anthropic: Sonnet-class list prices). */
const PRICE = kind === 'zai' ? { input: 1.4, cached: 0.26 } : { input: 3, cached: 0.3 };

// An isolated home and a copy of the workspace (the agent browser profile lands in the project's .forge/).
const TMP = mkdtempSync(join(tmpdir(), 'forge-budget-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'workspace');
cpSync(workspace, PROJ, { recursive: true, filter: (src) => !/[\\/](\.forge|node_modules|\.git)([\\/]|$)/.test(src) });
Object.assign(process.env, {
    RPFORGE_HOME: HOME,
    RPFORGE_KEY_SOURCE: 'env',
    RPFORGE_ENCRYPTION_KEY: 'budget-replay-key-budget-replay-key-0123',
    // An env-mode instance so `rpf mcp` lists its tools; no instance tool is called.
    RP_INSTANCE: 'https://forge-budget.invalid',
    RP_AUTH: 'basic',
    RP_USER: 'probe',
    RP_PASSWORD: 'probe',
});
// rpf's own core (guide, workspace facts, the MCP command), untyped: rpforge is typechecked with its own settings.
const forgeModule = '../../rpforge/src/commands/forge.ts';
const { makeForgeCore } = (await import(forgeModule)) as { makeForgeCore: () => any };
const core = makeForgeCore();
// No profiles in the temporary home: the env-mode instance stands in, and the browser is never launched.
core.findBrowser = () => '';

const srv = await startForge({ core, appDir: join(TMP, 'noapp'), open: PROJ, devMock: true });
const ctx = srv.ctx;
const project = ctx.store.project(srv.projectId!)!;
if (blobsDir && existsSync(blobsDir)) {
    const dst = join(projectDir(HOME, project.id), 'blobs');
    mkdirSync(dst, { recursive: true });
    for (const f of readdirSync(blobsDir)) cpSync(join(blobsDir, f), join(dst, f));
}

const recorded = JSON.parse(readFileSync(chatFile, 'utf8')) as { messages: ForgeUIMessage[] };
const user = recorded.messages.find((m) => m.role === 'user')!;
const assistant = recorded.messages.find((m) => m.role === 'assistant')!;
const conn: Connection = {
    id: kind,
    kind,
    name: kind,
    enabled: true,
    models: [],
} as unknown as Connection;
const model = kind === 'zai' ? 'glm-5.3' : 'claude-sonnet-5-5';

/** Step boundaries: the index of each step-start part in the recorded assistant message. */
const starts = (assistant.parts as any[]).flatMap((p, i) => (p.type === 'step-start' ? [i] : []));

interface Row {
    step: number;
    total: number;
    tools: number;
    system: number;
    history: number;
    base64: number;
    reasoning: number;
    images: number;
    cacheable: number;
}
const rows: Row[] = [];
let previous: string[] = [];
// The run's context state (cleared outputs, loaded tools) carries from step to step, as it does inside a run.
let state: any = undefined;

/** A fetch that records the request body and answers with an empty, finished completion. */
let captured: any = null;
const capture: typeof fetch = (async (_url: any, init: any) => {
    captured = JSON.parse(String(init?.body || '{}'));
    const body =
        kind === 'zai'
            ? {
                  id: 'b',
                  object: 'chat.completion',
                  created: 0,
                  model,
                  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
                  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
              }
            : {
                  id: 'b',
                  type: 'message',
                  role: 'assistant',
                  model,
                  content: [{ type: 'text', text: 'ok' }],
                  stop_reason: 'end_turn',
                  usage: { input_tokens: 1, output_tokens: 1 },
              };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const B64 = /[A-Za-z0-9+/]{400,}={0,2}/g;
/** Estimated tokens of a text (base64 runs counted at their own ratio). */
function tokens(text: string): number {
    let b = 0;
    for (const m of text.match(B64) || []) b += m.length;
    return Math.round((text.length - b) / TEXT_RATIO + b / BASE64_RATIO);
}

for (let k = 0; k < starts.length; k++) {
    const parts = (assistant.parts as any[]).slice(0, starts[k]);
    const chat = ctx.store.createChat(project.id, null);
    chat.messages = [user, ...(parts.length ? [{ ...assistant, parts }] : [])] as ForgeUIMessage[];
    if (state) chat.context = state;
    const req = await modelRequest(ctx, project, chat, conn, { connectionId: conn.id, model });
    const prepared = req.prepareStep({ messages: req.messages, stepNumber: k });
    state = (req as any).state ? (req as any).state() : undefined;
    captured = null;
    await generateText({
        model: languageModel(conn, model, 'budget-replay', capture),
        system: req.system as any,
        messages: prepared.messages,
        tools: req.tools,
        ...((prepared as any).activeTools ? { activeTools: (prepared as any).activeTools } : {}),
        stopWhen: isStepCount(1),
    });
    const body = captured as any;
    const toolsText = JSON.stringify(body.tools || []);
    if (k === 0 && process.argv.includes('--tools'))
        for (const t of [...(body.tools || [])].sort(
            (a: any, b: any) => JSON.stringify(b).length - JSON.stringify(a).length
        ))
            console.log(String(tokens(JSON.stringify(t))).padStart(6), t.function?.name || t.name);
    const msgs: any[] = kind === 'zai' ? body.messages : body.messages;
    const systemText =
        kind === 'zai' ? JSON.stringify(msgs.filter((m) => m.role === 'system')) : JSON.stringify(body.system || '');
    const historyMsgs = kind === 'zai' ? msgs.filter((m) => m.role !== 'system') : msgs;
    // Cache markers move every step and aren't content; a real image part is billed by its size (Anthropic: about
    // width × height / 750, ~1,600 tokens for a 1280 × 900 screenshot), so it is counted as a fixed placeholder.
    const serialized = historyMsgs.map((m) =>
        JSON.stringify(m, (key, v) => (key === 'cache_control' ? undefined : v)).replace(
            /"type":"base64","media_type":"image\/[a-z]+","data":"[A-Za-z0-9+/=]+"/g,
            `"image":"${'~'.repeat(Math.round(IMAGE_TOKENS * TEXT_RATIO))}"`
        )
    );
    const historyText = serialized.join(',');
    let base64 = 0;
    for (const m of historyText.match(B64) || []) base64 += m.length;
    const reasoning = historyMsgs.reduce((n, m) => n + String(m.reasoning_content || '').length, 0);
    const images = (historyText.match(/"type":"image_url"|"image":"/g) || []).length;
    // The prefix shared with the previous request, message by message (tools and system first).
    const head = [toolsText, systemText, ...serialized];
    let same = 0;
    while (same < head.length && same < previous.length && head[same] === previous[same]) same++;
    const cacheable = head.slice(0, same).reduce((n, t) => n + tokens(t), 0);
    previous = head;
    const row: Row = {
        step: k + 1,
        tools: tokens(toolsText),
        system: tokens(systemText),
        history: tokens(historyText),
        base64: Math.round(base64 / BASE64_RATIO),
        reasoning: Math.round(reasoning / TEXT_RATIO),
        images,
        total: 0,
        cacheable: k === 0 ? 0 : cacheable,
    };
    row.total = row.tools + row.system + row.history;
    rows.push(row);
}

const pad = (v: unknown, n = 9) => String(v).padStart(n);
console.log(
    `${kind} · ${model} · ${rows.length} steps · tools offered: ${Object.keys((await modelRequest(ctx, project, ctx.store.createChat(project.id, null), conn, { connectionId: conn.id, model })).tools).length}`
);
console.log(
    ['step', 'total', 'tools', 'system', 'history', 'base64', 'reason', 'images', 'cacheable', 'hit']
        .map((h) => pad(h))
        .join('')
);
for (const r of rows)
    console.log(
        [r.step, r.total, r.tools, r.system, r.history, r.base64, r.reasoning, r.images, r.cacheable]
            .map((v) => pad(v))
            .join('') + pad(r.step === 1 ? '-' : `${Math.round((100 * r.cacheable) / r.total)}%`, 6)
    );
const sum = (f: (r: Row) => number) => rows.reduce((n, r) => n + f(r), 0);
const input = sum((r) => r.total);
const cached = sum((r) => r.cacheable);
const cost = ((input - cached) * PRICE.input + cached * PRICE.cached) / 1e6;
console.log(
    `\ninput ${input.toLocaleString()} · cacheable ${cached.toLocaleString()} · first step ${rows[0]!.total.toLocaleString()} (tools ${rows[0]!.tools.toLocaleString()}, system ${rows[0]!.system.toLocaleString()}) · last step ${rows.at(-1)!.total.toLocaleString()} · input cost ≈ $${cost.toFixed(3)}`
);
if (out) writeFileSync(out, JSON.stringify({ kind, model, rows, input, cached, cost }, null, 2));

await srv.close();
rmSync(TMP, { recursive: true, force: true });
process.exit(0);
