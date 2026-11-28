import { tool } from 'ai';
import { z } from 'zod';

/**
 * `ask`: the agent's question to the user (design §3.5), with optional choices. It has no `execute`: the stream stops
 * at the call, the timeline shows the question card, and the user's answer comes back as the tool's output (the
 * server accepts it only for a question it has open, see run.ts `applyAnswers`).
 */
export const askTool = tool({
    description:
        'Ask the user a question when you need a decision you cannot make from the files (a choice between approaches, a missing requirement). Offer short choices when you can. Use it sparingly.',
    inputSchema: z.object({
        question: z.string().min(1).max(1000),
        choices: z
            .array(z.string().min(1).max(200))
            .max(6)
            .optional()
            .describe('suggested answers (the user can also type one)'),
    }),
    outputSchema: z.object({ answer: z.string() }),
});
