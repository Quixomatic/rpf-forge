import type { LanguageModelV4, LanguageModelV4Prompt, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { parseBuildMessage } from '@quixomatic/rpf-core/build-message.ts';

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
 * - `write plan <slug>` / `write checked plan <slug>`: write `.plans/<slug>.md` (MOCK_PLAN, whose Data query was
 *   never checked, or MOCK_PLAN_CLEAN), then report (tests: plan recognition, the checks in the write's result);
 * - `revise plan <slug>`: change an item's text in that plan (a real change, not progress);
 * - `propose plan <title>`: plan mode's propose_plan with a two-phase plan (tests: the capture);
 * - `PLEASE IMPLEMENT PHASE <n> OF THIS PLAN (<path>):…`: tick phase n's items in the plan file (edit_file built
 *   from the plan text in the message), then report the phase done (tests: auto-continue);
 * - `keep todos`: one todo call with three steps (tests: the todo row);
 * - `review comments?`: say how many review comments the message carried (tests: comments reach the model);
 * - `annotations?`: say how many preview annotations the message carried, the first one's component and the images
 *   (tests: annotations and their screenshots reach the model);
 * - `attachments?`: say how many images and saved-path lines and reference entries the message carried (tests:
 *   attachments and `@ref:` mentions reach the model);
 * - the vision helper's describe prompt: a fixed caption naming how many images it got (tests: captions, no network);
 * - sub-agents (.plans/forge-portal-builder.md §8, tests): `delegate two` (a builder and a researcher, then
 *   wait_agents, then their statuses), `delegate overlap` (two builders owning the same folder), `delegate five`
 *   (five researchers: the cap), `delegate deleter` (a builder whose delete waits for approval, then the turn ends);
 *   children: `write card` (a write inside its paths, then one to portal.mjs), `research cases` (a read, then a
 *   report); a wake turn (`<subagent_results>`) answers with how many reports it got;
 * - anything else: list the project root, read a README if there is one, then summarize.
 */

/** A plan whose Data query this chat never checked with data_query (one check error), patterns list-page / home-search. */
export const MOCK_PLAN = `<!-- forge-plan -->
# Replay portal

## Summary
A two-phase plan from the replay model.

## Pages
| Route | Purpose | Pattern | Primitives | Data |
|---|---|---|---|---|
| home | Landing | \`home-search\` | search | — |
| cases | My cases | \`list-page\` | app/data-table | — |

## Data
| Table | Query | Roles |
|---|---|---|
| incident | \`active=true\` | itil |

## Phases
### Phase 1: Shell and home
- [ ] P1.1 Layout
- [ ] P1.2 Home page
### Phase 2: Cases
- [ ] P2.1 Cases list
`;

/** The same plan without the unchecked query: no errors once the patterns are known. */
export const MOCK_PLAN_CLEAN = MOCK_PLAN.replace(/## Data[\s\S]*?(?=## Phases)/, '');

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

/** Image parts in the last user message. */
function lastUserImages(prompt: LanguageModelV4Prompt): number {
    for (let i = prompt.length - 1; i >= 0; i--) {
        const m = prompt[i]!;
        if (m.role === 'user')
            return m.content.filter((p: any) => p.type === 'file' && /^image\//.test(String(p.mediaType))).length;
    }
    return 0;
}

/** The tool results since the last user message, in order (name + output value). */
function resultsSinceUser(prompt: LanguageModelV4Prompt): { name: string; output: any }[] {
    const out: { name: string; output: any }[] = [];
    for (let i = prompt.length - 1; i >= 0; i--) {
        const m = prompt[i]!;
        if (m.role === 'user') break;
        // One message holds every result of a step: keep them in call order.
        if (m.role === 'tool')
            out.unshift(
                ...m.content.flatMap((p) =>
                    p.type === 'tool-result'
                        ? [
                              {
                                  name: p.toolName,
                                  // A declined approval comes back as an `execution-denied` output with no value.
                                  output:
                                      (p.output as any)?.type === 'execution-denied'
                                          ? { denied: true }
                                          : (p.output as any)?.value,
                              },
                          ]
                        : []
                )
            );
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
    const writePlan = /^write (checked )?plan (\S+)$/i.exec(user);
    if (writePlan) {
        if (done.length === 0)
            return {
                text: 'I wrote the plan for your review.',
                calls: [
                    {
                        name: 'write_file',
                        input: {
                            path: `.plans/${writePlan[2]}.md`,
                            content: writePlan[1] ? MOCK_PLAN_CLEAN : MOCK_PLAN,
                        },
                    },
                ],
            };
        const plan = done[0]!.output?.plan;
        return { text: plan ? `Plan checks: ${plan.errors} errors.` : 'The plan is written.' };
    }
    const revise = /^revise plan (\S+)$/i.exec(user);
    if (revise) {
        if (done.length === 0)
            return {
                calls: [
                    {
                        name: 'edit_file',
                        input: {
                            path: `.plans/${revise[1]}.md`,
                            edits: [{ oldText: 'P2.1 Cases list', newText: 'P2.1 Cases list with filters' }],
                        },
                    },
                ],
            };
        return { text: 'Revised the plan.' };
    }
    const propose = /^propose plan (.+)$/i.exec(user);
    if (propose) {
        return {
            text: 'Here is the plan.',
            calls: [
                {
                    name: 'propose_plan',
                    input: {
                        markdown: `# ${propose[1]}\n\n## Phases\n### Phase 1: First\n- [ ] P1.1 Do the first thing\n### Phase 2: Second\n- [ ] P2.1 Do the second thing\n`,
                    },
                },
            ],
        };
    }
    const build = parseBuildMessage(user);
    if (build?.phase) {
        if (done.length === 0) {
            // The plan arrives in the message: tick this phase's open items in the file.
            const lines = user.split(/\r?\n/).filter((l) => new RegExp(`^- \\[ \\] P${build.phase}\\.`).test(l));
            if (!lines.length) return { text: `Phase ${build.phase} has nothing open.` };
            return {
                calls: [
                    {
                        name: 'edit_file',
                        input: {
                            path: build.path,
                            edits: lines.map((l) => ({ oldText: l, newText: l.replace('- [ ]', '- [x]') })),
                        },
                    },
                ],
            };
        }
        return { text: `Phase ${build.phase} is done.` };
    }
    if (/^keep todos$/i.test(user)) {
        if (done.length === 0)
            return {
                calls: [
                    {
                        name: 'todo',
                        input: {
                            todos: [
                                { text: 'Read the plan', status: 'completed' },
                                { text: 'Build the layout', status: 'running' },
                                { text: 'Tick the plan items', status: 'pending' },
                            ],
                        },
                    },
                ],
            };
        return { text: 'Working through the list.' };
    }
    const sub = subagentStep(user, done);
    if (sub) return sub;
    if (user.startsWith('Describe this reference image')) {
        const n = lastUserImages(prompt);
        return { text: `Replay caption: a page with a dark header, a centered search and three cards (${n} image).` };
    }
    if (/^attachments\?/i.test(user)) {
        const images = lastUserImages(prompt);
        const saved = (user.match(/\[Attached (?:image|file) "[^"]+" is saved at: /g) || []).length;
        const refs = (user.match(/<context kind="reference" id="[^"]+">/g) || []).length;
        return {
            text: `I see ${images} image${images === 1 ? '' : 's'}, ${saved} saved path${saved === 1 ? '' : 's'} and ${refs} reference${refs === 1 ? '' : 's'}.`,
        };
    }
    if (/^annotations\?/i.test(user)) {
        const n = (user.match(/<context kind="preview-annotation" id="[^"]+">/g) || []).length;
        const component = /^ {2}portal component: (.+)$/m.exec(user)?.[1] || '';
        const images = lastUserImages(prompt);
        return {
            text: `I see ${n} preview annotation${n === 1 ? '' : 's'}${component ? ` on ${component}` : ''} and ${images} image${images === 1 ? '' : 's'}.`,
        };
    }
    if (/^review comments\?/i.test(user)) {
        const n = (user.match(/<review_comment /g) || []).length;
        const path = /filePath="([^"]+)"/.exec(user)?.[1] || '';
        return { text: `I see ${n} review comment${n === 1 ? '' : 's'}${path ? ` on ${path}` : ''}.` };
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
    // Two questions in one step, with a header, descriptions and a preview.
    if (/^ask me in detail$/i.test(user)) {
        if (done.length === 0)
            return {
                text: 'Two questions before I start.',
                calls: [
                    {
                        name: 'ask',
                        input: {
                            question: 'How should the cases page open?',
                            header: 'Layout',
                            choices: [
                                {
                                    label: 'Table',
                                    description:
                                        'Dense rows with sorting and filters. Best for agents with many cases.',
                                    preview:
                                        'Number     Subject        State\n---------  -------------  -----\nHRC001042  Parental leave Open',
                                },
                                { label: 'Cards', description: 'One card per case with its state and next step.' },
                            ],
                        },
                    },
                    { name: 'ask', input: { question: 'Show closed cases too?', choices: ['Yes', 'No'] } },
                ],
            };
        return { text: `You chose ${done.map((d) => String(d.output?.answer ?? '?')).join(' and ')}.` };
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

/**
 * The sub-agent scripts (tests of delegate / wait_agents, ownership and the wake turn).
 * @param user the last user message
 * @param done the tool results since it
 * @returns the step, or null when the message isn't one of them
 */
function subagentStep(user: string, done: { name: string; output: any }[]): Step | null {
    const card = { title: 'Card', role: 'build', owns: ['components/@x_hr/card/**'], prompt: 'write card' };
    const cases = { title: 'Cases data', role: 'research', prompt: 'research cases' };
    if (user.startsWith('<subagent_results>'))
        return { text: `Got ${(user.match(/<subagent /g) || []).length} report(s).` };
    if (/^delegate two$/i.test(user)) {
        if (done.length === 0)
            return {
                text: 'Starting two sub-agents.',
                calls: [
                    { name: 'delegate', input: card },
                    { name: 'delegate', input: cases },
                ],
            };
        if (done.length === 2) return { calls: [{ name: 'wait_agents', input: {} }] };
        const agents: any[] = done[2]?.output?.agents || [];
        return { text: `Reports: ${agents.map((a) => `${a.title} ${a.status}`).join('; ')}.` };
    }
    if (/^delegate overlap$/i.test(user)) {
        if (done.length === 0)
            return {
                calls: [
                    { name: 'delegate', input: { ...card, prompt: 'research cases' } },
                    { name: 'delegate', input: { ...card, title: 'Card 2', prompt: 'research cases' } },
                ],
            };
        return { text: `Overlap: ${done.map((d) => (d.output?.refused ? 'refused' : 'started')).join(', ')}.` };
    }
    if (/^delegate five$/i.test(user)) {
        if (done.length === 0)
            return {
                calls: [1, 2, 3, 4, 5].map((n) => ({
                    name: 'delegate',
                    input: { ...cases, title: `Research ${n}`, completionWake: 'settled_only' },
                })),
            };
        if (done.length === 5) return { calls: [{ name: 'wait_agents', input: {} }] };
        return {
            text: `Cap: ${done
                .slice(0, 5)
                .map((d) => (d.output?.refused ? 'refused' : 'started'))
                .join(', ')}.`,
        };
    }
    if (/^delegate deleter$/i.test(user)) {
        if (done.length === 0)
            return {
                calls: [
                    {
                        name: 'delegate',
                        input: { title: 'Deleter', role: 'build', owns: ['notes/**'], prompt: 'delete notes/a.txt' },
                    },
                ],
            };
        return { text: 'Started the deleter.' };
    }
    if (/^write card$/i.test(user)) {
        if (done.length === 0)
            return {
                calls: [
                    {
                        name: 'write_file',
                        input: {
                            path: 'components/@x_hr/card/main.tsx',
                            content: 'export default function Card() {}\n',
                        },
                    },
                ],
            };
        if (done.length === 1)
            return { calls: [{ name: 'write_file', input: { path: 'portal.mjs', content: 'export default {};\n' } }] };
        return { text: 'Card report: wrote components/@x_hr/card/main.tsx; portal.mjs was refused.' };
    }
    if (/^research cases$/i.test(user)) {
        if (done.length === 0) return { calls: [{ name: 'read_file', input: { path: 'README.md' } }] };
        return { text: 'Cases report: use sn_hr_core_case.' };
    }
    return null;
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
