import type { ModelInfo } from '#src/server/settings.ts';

/**
 * The Claude models a subscription connection offers (design §10a), with their reasoning ("effort") options, the way
 * the reference app's Claude catalog describes them: one select labeled "Reasoning" with the SDK's effort levels plus
 * "Ultrathink", which the reference sends as a prompt prefix instead of an option. Models Claude Code reports at
 * start-up (its init `models`) are merged in by the provider; this list is what shows before the first probe.
 */

/** An effort option of the Reasoning select. */
export interface EffortOption {
    id: string;
    label: string;
    description?: string;
}

/** The SDK's effort levels (`Options.effort`). */
export const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** The Reasoning select's options, in menu order. */
export const CLAUDE_EFFORTS: EffortOption[] = [
    { id: 'low', label: 'Low' },
    { id: 'medium', label: 'Medium' },
    { id: 'high', label: 'High' },
    { id: 'xhigh', label: 'Extra High' },
    { id: 'max', label: 'Max' },
    { id: 'ultrathink', label: 'Ultrathink', description: 'Asks for the deepest reasoning in the prompt itself' },
];

/** A catalog entry: the picker's model info plus its default effort. */
export interface ClaudeModel extends ModelInfo {
    defaultEffort: string;
    /** The oldest Claude Code version that serves it. */
    minVersion: string;
}

/** The current models, newest first within a family. The default chat model is the first. */
export const CLAUDE_MODELS: ClaudeModel[] = [
    {
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        context: 1_000_000,
        vision: true,
        reasoning: true,
        defaultEffort: 'medium',
        minVersion: '2.1.280',
    },
    {
        id: 'claude-sonnet-5-5',
        name: 'Claude Sonnet 5.5',
        context: 1_000_000,
        vision: true,
        reasoning: true,
        defaultEffort: 'high',
        minVersion: '2.1.284',
    },
    {
        id: 'claude-fable-5-2',
        name: 'Claude Fable 5.2',
        context: 1_000_000,
        vision: true,
        reasoning: true,
        defaultEffort: 'medium',
        minVersion: '2.1.321',
    },
    {
        id: 'claude-haiku-5-5',
        name: 'Claude Haiku 5.5',
        context: 1_000_000,
        vision: true,
        reasoning: true,
        defaultEffort: 'medium',
        minVersion: '2.1.293',
    },
];

/** The oldest Claude Code version Forge drives, and the one it recommends. */
export const CLAUDE_MIN_VERSION = '2.1.111';
export const CLAUDE_RECOMMENDED_VERSION = '2.1.301';

/**
 * Compares two dotted versions.
 * @returns negative, zero or positive like a sort comparator
 */
export function compareVersions(a: string, b: string): number {
    const pa = a.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
    const pb = b.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] || 0) - (pb[i] || 0);
        if (d) return d;
    }
    return 0;
}

/**
 * Turns a model choice's effort into what the SDK takes: an `effort` option, or (Ultrathink) a prompt prefix.
 * @param modelId the Claude model
 * @param effort the picker's effort ('' = the model's default)
 */
export function compileEffort(
    modelId: string,
    effort?: string
): { effort?: (typeof CLAUDE_EFFORT_LEVELS)[number]; promptPrefix: string } {
    const m = CLAUDE_MODELS.find((x) => x.id === modelId);
    const e = effort || m?.defaultEffort || 'medium';
    if (e === 'ultrathink') return { promptPrefix: 'Ultrathink:\n' };
    return {
        effort: (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(e) ? (e as any) : undefined,
        promptPrefix: '',
    };
}
