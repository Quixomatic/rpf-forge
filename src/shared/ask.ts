/**
 * The agent's questions to the user, shared by the server and the question card: Claude's `AskUserQuestion` calls and
 * the own-key models' `ask` tool both become an `ask` row whose input is an {@link AskInput}. No Node imports (the
 * client bundles this file).
 */

/** A suggested answer with more than a label. */
export interface AskChoice {
    /** The text a click sends back. */
    label: string;
    /** What picking it means. */
    description?: string;
    /** What it would look like: markdown, code, or a text mockup. */
    preview?: string;
}

/** One question as its card gets it. Chats from before 1.0.11 have plain-text choices only. */
export interface AskInput {
    question: string;
    /** A short title over the question. */
    header?: string;
    choices?: (string | AskChoice)[];
    /** Several choices may be picked. */
    multiSelect?: boolean;
    /** Where the question stands when one call asked several: 1-based. */
    step?: number;
    /** How many questions that call asked. */
    steps?: number;
}

/** The limits a card keeps to: choices, and characters of a description and a preview. */
export const ASK_LIMITS = { choices: 6, description: 800, preview: 8000 } as const;

/**
 * A text field of a model's input, without trailing space and shortened to a limit.
 * @param value the field
 * @param max the longest text kept
 * @returns the text, or undefined when there is none
 */
function field(value: unknown, max: number): string | undefined {
    const text = typeof value === 'string' ? value.trimEnd() : '';
    if (!text.trim()) return undefined;
    return text.length > max ? text.slice(0, max) + '…' : text;
}

/**
 * Reads a question's choices, whatever mix of labels and objects the model sent. Unlabeled and repeated ones are
 * dropped, and a description that only says the label again.
 * @param raw the choices
 * @returns at most {@link ASK_LIMITS}.choices choices
 */
export function askChoices(raw: unknown): AskChoice[] {
    const byLabel = new Map<string, AskChoice>();
    for (const item of Array.isArray(raw) ? raw : []) {
        const o = typeof item === 'string' ? { label: item } : item && typeof item === 'object' ? item : {};
        const label = field(o.label, 200)?.trim();
        if (!label || byLabel.has(label)) continue;
        const description = field(o.description, ASK_LIMITS.description)?.trim();
        const preview = field(o.preview, ASK_LIMITS.preview);
        byLabel.set(label, {
            label,
            ...(description && description !== label ? { description } : {}),
            ...(preview ? { preview } : {}),
        });
    }
    return [...byLabel.values()].slice(0, ASK_LIMITS.choices);
}

/**
 * The questions of an `AskUserQuestion` call, in order.
 * @param input the call's input
 * @returns one card input per question; a single generic one when the call names no question, so it can be answered
 */
export function claudeQuestions(input: Record<string, unknown>): AskInput[] {
    const asked = (Array.isArray(input.questions) ? input.questions : []).filter(
        (q) => typeof q?.question === 'string' && q.question.trim()
    ) as Record<string, unknown>[];
    if (!asked.length) return [{ question: 'Claude has a question', choices: [] }];
    return asked.map((q, i) => {
        const header = field(q.header, 80)?.trim();
        return {
            // As sent: Claude Code matches the answers to the questions by this text.
            question: String(q.question),
            ...(header ? { header } : {}),
            choices: askChoices(q.options),
            ...(q.multiSelect === true ? { multiSelect: true } : {}),
            ...(asked.length > 1 ? { step: i + 1, steps: asked.length } : {}),
        };
    });
}

/**
 * Whether a preview is laid out with spaces or line-drawing characters (a mockup, a tree, columns), which markdown
 * would reflow: the card shows it in a fixed-width block instead.
 * @param preview the preview
 */
export function isTextLayout(preview: string): boolean {
    if (preview.includes('```')) return false;
    return /[\u2500-\u257f]|[+|]-{3,}|^\s{2,}\S|\S {3,}\S/m.test(preview);
}

/**
 * Whether a message still has something for the user to answer besides one question. The answers of one step go back
 * together: a request with an open call is refused by the provider.
 * @param parts the message's parts
 * @param toolCallId the question being answered now
 */
export function othersOpen(parts: readonly unknown[], toolCallId: string): boolean {
    return (parts as { type?: string; state?: string; toolCallId?: string }[]).some(
        (p) =>
            p.toolCallId !== toolCallId &&
            (p.state === 'approval-requested' || (p.type === 'tool-ask' && p.state === 'input-available'))
    );
}
