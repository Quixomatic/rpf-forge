import { tool } from 'ai';
import { z } from 'zod';
import { ASK_LIMITS } from '#src/shared/ask.ts';

/**
 * `ask`: the agent's question to the user (design §3.5), with optional choices: plain labels, or labels with a
 * description and a preview (shared/ask.ts). It has no `execute`: the stream stops at the call, the timeline shows the
 * question card, and the user's answer comes back as the tool's output (the server accepts it only for a question it
 * has open, see run.ts `applyAnswers`).
 */
export const askTool = tool({
    description:
        'Ask the user a question when you need a decision you cannot make from the files (a choice between approaches, a missing requirement). Offer short choices when you can; when a label alone would not say enough, give each choice a description, and a preview when seeing it helps. Use it sparingly.',
    inputSchema: z.object({
        question: z.string().min(1).max(1000),
        header: z.string().max(80).optional().describe('a short title over the question, a word or two'),
        choices: z
            .array(
                z.union([
                    z.string().min(1).max(200),
                    z.object({
                        label: z.string().min(1).max(200).describe('the answer sent back when the user picks it'),
                        description: z
                            .string()
                            .max(ASK_LIMITS.description)
                            .optional()
                            .describe('what picking it means, in a sentence or two'),
                        preview: z
                            .string()
                            .max(ASK_LIMITS.preview)
                            .optional()
                            .describe('what it would look like: markdown, code or a text mockup'),
                    }),
                ])
            )
            .max(ASK_LIMITS.choices)
            .optional()
            .describe('suggested answers (the user can also type one)'),
    }),
    outputSchema: z.object({ answer: z.string() }),
});
