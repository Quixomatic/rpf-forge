import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { isPlanPath, problemsText, type PlanProblem } from '../../../../forge-core/src/plans.ts';

/**
 * The BYOK side of plans (.plans/forge-portal-builder.md §6.3, §6.4):
 *
 * - `propose_plan { markdown }`: plan mode's capture point, the counterpart of Claude's ExitPlanMode. Like `ask` it has
 *   no `execute`, so the run stops at the call; the server saves the plan to `.plans/<slug>.md` when the run ends and
 *   answers the call with the reference app's "captured" text (run.ts `captureProposedPlans`).
 * - `todo { todos }`: the agent's working list, the reference app's todo_list steps `{ id, text, status }` (Claude's
 *   TodoWrite renders the same way). It only records: the list lives in the tool call, shown as a quiet work row.
 * - `withPlanChecks`: write_file / edit_file on a plan file add the plan checks to their result, so the agent sees the
 *   problems right after its write and fixes them (Claude gets the same text from the PostToolUse hook).
 */

export const proposePlanTool = tool({
    description:
        'Plan mode only: present your finished implementation plan (Markdown in the plan format: the marker line, a # title, the sections that apply). Forge saves it to .plans/<slug>.md and shows it to the user for review. Then stop and wait for feedback or the go-ahead.',
    inputSchema: z.object({
        markdown: z.string().min(1).max(200_000).describe('the whole plan, as Markdown'),
    }),
});

export const todoTool = tool({
    description:
        'Keep your working list for this task: send the whole list each time, with each step pending, running or completed (one running at a time). The user sees it as "Tasks 3/7 · current step". Plan items are ticked in the plan file itself, not here.',
    inputSchema: z.object({
        todos: z
            .array(
                z.object({
                    id: z.string().max(40).optional(),
                    text: z.string().min(1).max(300),
                    status: z.enum(['pending', 'running', 'completed']),
                })
            )
            .max(50),
    }),
    execute: async ({ todos }) => ({ ok: true, steps: todos.length }),
});

/** The plan check a plan-file write adds to its result. */
export type PlanCheckHook = (rel: string) => Promise<{ id: string; problems: PlanProblem[] } | null>;

/**
 * Wraps write_file and edit_file so a write to a plan file carries the plan checks in its result
 * (`plan: { id, errors, warnings, report }`).
 * @param tools the run's tools (changed in place)
 * @param check runs the checks for a written path (null: not a plan)
 */
export function withPlanChecks(tools: ToolSet, check: PlanCheckHook): ToolSet {
    for (const name of ['write_file', 'edit_file']) {
        const t: any = tools[name];
        if (!t?.execute) continue;
        const inner = t.execute;
        tools[name] = {
            ...t,
            execute: async (input: any, opts: any) => {
                const out = await inner(input, opts);
                const rel = String(out?.path || '');
                if (!out || out.error || !isPlanPath(rel)) return out;
                const r = await check(rel).catch(() => null);
                if (!r) return out;
                const errors = r.problems.filter((p) => p.severity === 'error').length;
                return {
                    ...out,
                    plan: {
                        id: r.id,
                        errors,
                        warnings: r.problems.length - errors,
                        report: problemsText(rel, r.problems),
                    },
                };
            },
        };
    }
    return tools;
}
