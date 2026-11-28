import type { LanguageModelV4, LanguageModelV4Prompt, LanguageModelV4StreamPart } from '@ai-sdk/provider';

/**
 * A scripted language model for development and tests: no network, no cost. It reads the conversation and plays a
 * small script, so the whole loop (streaming text, reasoning, tool calls, approvals, persistence) runs for real
 * against Forge's tools. Only reachable through a `mock` connection, which Forge offers when FORGE_DEV_MOCK=1.
 *
 * Scripts, chosen from the last user message:
 * - `edit <path>`: read the file, then replace its first line with itself plus a marker comment, then report;
 * - `delete <path>`: ask to delete the file (an approval row), then report;
 * - `list tools`: reply with the names of the tools this run sends (tests);
 * - `list deferred tools`: reply with the names the system prompt lists under "More tools" (tests);
 * - `fail`: the model call fails (tests: the error reaches the turn's message);
 * - `delete <path> then fail`: ask to delete, and fail on the call after the answer (tests: an approval continuation
 *   that fails);
 * - anything else: list the project root, read a README if there is one, then summarize.
 */

/** Text of the last user message. */
function lastUserText(prompt: LanguageModelV4Prompt): string {
    for (let i = prompt.length - 1; i >= 0; i--) {
        const m = prompt[i]!;
        if (m.role === 'user')
            return m.content
                .map((p) => (p.type === 'text' ? p.text : ''))
                .join(' ')
                .trim();
    }
    return '';
}

/** The tool results since the last user message, in order (name + output value). */
function resultsSinceUser(prompt: LanguageModelV4Prompt): { name: string; output: any }[] {
    const out: { name: string; output: any }[] = [];
    for (let i = prompt.length - 1; i >= 0; i--) {
        const m = prompt[i]!;
        if (m.role === 'user') break;
        if (m.role === 'tool')
            for (const p of m.content)
                if (p.type === 'tool-result')
                    out.unshift({
                        name: p.toolName,
                        // A declined approval comes back as an `execution-denied` output with no value.
                        output:
                            (p.output as any)?.type === 'execution-denied'
                                ? { denied: true }
                                : (p.output as any)?.value,
                    });
    }
    return out;
}

/** One scripted step: optional reasoning, text, and tool calls. */
interface Step {
    reasoning?: string;
    text?: string;
    calls?: { name: string; input: Record<string, unknown> }[];
    /** The model call fails with this message (the `fail` scripts). */
    fail?: string;
}

/**
 * Decides the next step from the conversation so far.
 * @param prompt the AI SDK's model prompt
 * @param toolNames the tools this run offers (for the `list tools` script)
 */
export function nextStep(prompt: LanguageModelV4Prompt, toolNames: string[] = []): Step {
    const system = prompt.find((m) => m.role === 'system');
    if (system && typeof system.content === 'string' && system.content.startsWith('You are compacting'))
        return {
            text: '## Goal\nReplay conversation (development).\n## Decisions\n- none\n## Files touched\n- none\n## Open problems\n- none\n## Last push plan\n- none\n## User preferences\n- none',
        };
    const user = lastUserText(prompt);
    const done = resultsSinceUser(prompt);
    const edit = /\bedit\s+(\S+)/i.exec(user);
    const del = /\bdelete\s+(\S+)/i.exec(user);
    if (/^fail$/i.test(user)) return { fail: 'Replay model failure (scripted)' };
    if (/\bthen fail$/i.test(user) && done.length > 0)
        return { fail: 'Replay model failure after the answer (scripted)' };
    if (/^list tools$/i.test(user)) return { text: 'Tools: ' + toolNames.slice().sort().join(', ') };
    if (/^list deferred tools$/i.test(user)) {
        const text = system && typeof system.content === 'string' ? system.content : '';
        const more = text.split('# More tools')[1] || '';
        const names = [...more.matchAll(/^- ([a-z_]+):/gm)].map((m) => m[1]!);
        return { text: 'Deferred: ' + names.sort().join(', ') };
    }
    const run = /^run (.+)$/i.exec(user);
    if (run) {
        if (done.length === 0) return { calls: [{ name: 'shell', input: { command: run[1]! } }] };
        const o = done[0]!.output;
        return { text: o?.denied ? 'The command was not run.' : `Exit code ${o?.exitCode ?? '?'}.` };
    }
    if (/^plan a push$/i.test(user)) {
        if (done.length === 0)
            return {
                text: 'I’ll dry-run the push so you can review it.',
                calls: [{ name: 'workspace_push', input: { dryRun: true } }],
            };
        return { text: 'The plan is ready: review it in the push dialog. Only you can push.' };
    }
    if (/^ask me$/i.test(user)) {
        if (done.length === 0)
            return {
                text: 'One question first.',
                calls: [{ name: 'ask', input: { question: 'Grid or list layout?', choices: ['Grid', 'List'] } }],
            };
        return { text: `You chose ${String(done[0]!.output?.answer ?? '?')}.` };
    }
    if (edit) {
        const path = edit[1]!;
        if (done.length === 0)
            return {
                reasoning: `The user wants a change in ${path}. Read it first.`,
                calls: [{ name: 'read_file', input: { path } }],
            };
        if (done.length === 1) {
            // read_file reaches the model as text: a header line, then the file.
            const o = done[0]!.output;
            const content = typeof o === 'string' ? o.split('\n').slice(1).join('\n') : String(o?.content ?? '');
            const first = content.split('\n')[0] ?? '';
            if (!first) return { text: `${path} is empty or missing, so there is nothing to edit.` };
            return {
                text: `I'll mark the first line of ${path}.`,
                calls: [
                    { name: 'edit_file', input: { path, edits: [{ oldText: first, newText: `${first} // forge` }] } },
                ],
            };
        }
        return { text: `Done: the first line of \`${path}\` now ends with a \`// forge\` marker.` };
    }
    if (del) {
        const path = del[1]!;
        if (done.length === 0)
            return { text: `Deleting ${path} needs your approval.`, calls: [{ name: 'delete_path', input: { path } }] };
        if (done[0]!.output?.denied) return { text: `You declined, so \`${path}\` is still there.` };
        return { text: `Deleted \`${path}\`.` };
    }
    if (done.length === 0)
        return {
            reasoning: 'Start by looking at what is in the project folder.',
            text: 'Let me look around the project first.',
            calls: [{ name: 'list_dir', input: { path: '.' } }],
        };
    if (done.length === 1) {
        const entries: { name: string }[] = done[0]!.output?.entries || [];
        const readme = entries.find((e) => /^readme\.md$/i.test(e.name));
        const pkg = entries.find((e) => e.name === 'package.json');
        const pick = readme || pkg;
        if (pick) return { calls: [{ name: 'read_file', input: { path: pick.name } }] };
    }
    const entries: { name: string; type: string }[] = done[0]!.output?.entries || [];
    const dirs = entries.filter((e) => e.type === 'dir').map((e) => '`' + e.name + '/`');
    const files = entries.filter((e) => e.type === 'file').length;
    return {
        text:
            `The project root has **${dirs.length} folders** and **${files} files**.\n\n` +
            (dirs.length ? `Folders: ${dirs.slice(0, 8).join(', ')}${dirs.length > 8 ? ', …' : ''}.\n\n` : '') +
            'This reply came from the development replay model, so no tokens were spent.',
    };
}

/** Splits text into small deltas so the UI streams it the way a real model would. */
function chunks(text: string): string[] {
    return text.match(/\S+\s*|\s+/g) || [text];
}

/**
 * The scripted model (provider "forge-mock").
 * @param modelId shown in the picker
 * @param delayMs pause between stream parts (0 in tests)
 */
export function mockModel(modelId: string, delayMs = Number(process.env.FORGE_MOCK_DELAY_MS ?? 25)): LanguageModelV4 {
    let callNo = 0;
    return {
        specificationVersion: 'v4',
        provider: 'forge-mock',
        modelId,
        supportedUrls: {},
        // Non-streaming calls (compaction summaries): the same script, text only.
        async doGenerate(options) {
            const step = nextStep(options.prompt, []);
            const inTok = JSON.stringify(options.prompt).length >> 2;
            const outTok = (step.text || '').length >> 2;
            return {
                content: [{ type: 'text', text: step.text || '' }],
                finishReason: { unified: 'stop', raw: undefined },
                usage: {
                    inputTokens: { total: inTok, noCache: inTok, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: outTok, text: outTok, reasoning: 0 },
                },
                warnings: [],
            } as any;
        },
        async doStream(options) {
            const step = nextStep(
                options.prompt,
                (options.tools || []).map((t: any) => t.name)
            );
            const n = ++callNo;
            if (step.fail) throw new Error(step.fail);
            const parts: LanguageModelV4StreamPart[] = [{ type: 'stream-start', warnings: [] }];
            if (step.reasoning) {
                parts.push({ type: 'reasoning-start', id: `r${n}` });
                for (const d of chunks(step.reasoning)) parts.push({ type: 'reasoning-delta', id: `r${n}`, delta: d });
                parts.push({ type: 'reasoning-end', id: `r${n}` });
            }
            if (step.text) {
                parts.push({ type: 'text-start', id: `t${n}` });
                for (const d of chunks(step.text)) parts.push({ type: 'text-delta', id: `t${n}`, delta: d });
                parts.push({ type: 'text-end', id: `t${n}` });
            }
            (step.calls || []).forEach((c, i) => {
                const id = `call_${n}_${i}`;
                const input = JSON.stringify(c.input);
                parts.push({ type: 'tool-input-start', id, toolName: c.name });
                parts.push({ type: 'tool-input-delta', id, delta: input });
                parts.push({ type: 'tool-input-end', id });
                parts.push({ type: 'tool-call', toolCallId: id, toolName: c.name, input });
            });
            const inTok = JSON.stringify(options.prompt).length >> 2;
            const outTok = ((step.text || '').length + (step.reasoning || '').length) >> 2;
            parts.push({
                type: 'finish',
                finishReason: { unified: step.calls?.length ? 'tool-calls' : 'stop', raw: undefined },
                usage: {
                    inputTokens: { total: inTok, noCache: inTok, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: outTok, text: outTok, reasoning: 0 },
                },
            });
            const stream = new ReadableStream<LanguageModelV4StreamPart>({
                async start(ctl) {
                    for (const p of parts) {
                        if (options.abortSignal?.aborted) break;
                        ctl.enqueue(p);
                        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
                    }
                    ctl.close();
                },
            });
            return { stream };
        },
    };
}
