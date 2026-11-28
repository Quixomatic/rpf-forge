import type { SDKRateLimitInfo, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Tokens } from '../usage.ts';

/**
 * Turn usage, usage limits and result outcomes for Claude subscription turns (design §10a), following the reference
 * app's Claude handling:
 * - per-turn tokens count cache reads and writes as input (the SDK reports them apart from `input_tokens`);
 * - the result's `total_cost_usd` is an API-equivalent figure, never money spent;
 * - a `rate_limit_event` with status `rejected` (and no overage allowed) means the plan's limit is reached, shown as
 *   a banner with the reset time;
 * - a `result` can fail even with subtype `success` (`is_error`, an API error status, a terminal reason).
 */

/** Tokens of one turn from the SDK result's `usage`. */
export function turnTokens(result: SDKResultMessage): Tokens {
    const u: any = result.usage || {};
    const cacheRead = Number(u.cache_read_input_tokens || 0);
    const cacheWrite = Number(u.cache_creation_input_tokens || 0);
    const output = Number(u.output_tokens || 0);
    const thinking = Number(u.output_tokens_details?.thinking_tokens || 0);
    return {
        input: Number(u.input_tokens || 0) + cacheRead + cacheWrite,
        cachedInput: cacheRead,
        output,
        reasoning: Math.min(output, thinking),
    };
}

/**
 * One turn's API-equivalent cost. The SDK result's `total_cost_usd` adds up over a long-lived query session (the
 * reference app's sessions too), so each turn is the difference from the session's previous result. A total below
 * the previous one means a new Claude Code process (a reopened session counts from zero again).
 * @param total this result's `total_cost_usd`
 * @param previous the session's previous result total (undefined for its first turn)
 * @returns the turn's cost in USD (never negative)
 */
export function turnCost(total: number, previous: number | undefined): number {
    const t = Number(total) || 0;
    const p = Number(previous) || 0;
    return t >= p ? t - p : t;
}

/** Context tokens in use after a model response (the next request's size): input, cache and output. */
export function contextTokens(usage: any): number {
    if (!usage) return 0;
    return (
        Number(usage.input_tokens || 0) +
        Number(usage.cache_creation_input_tokens || 0) +
        Number(usage.cache_read_input_tokens || 0) +
        Number(usage.output_tokens || 0)
    );
}

/** A plan limit the SDK reported, as the banner shows it. */
export interface UsageLimit {
    blocked: boolean;
    /** "5-hour", "Weekly", "Weekly Sonnet" … */
    label: string;
    /** When it resets (ISO), if the SDK said. */
    resetsAt?: string;
    /** 0–100, if the SDK said. */
    utilization?: number;
    message: string;
}

const LIMIT_LABEL: Record<string, string> = {
    five_hour: '5-hour',
    seven_day: 'weekly',
    seven_day_opus: 'weekly Opus',
    seven_day_sonnet: 'weekly Sonnet',
    seven_day_overage_included: 'weekly',
    overage: 'extra usage',
};

/**
 * "3h 12m" until a time.
 * @param at epoch milliseconds
 */
export function untilText(at: number, now = Date.now()): string {
    const mins = Math.max(1, Math.round((at - now) / 60000));
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return h ? `${h}h ${m}m` : `${m}m`;
}

/**
 * Reads a rate limit event.
 * @returns the limit state, or null for an event that blocks nothing and warns of nothing
 */
export function readRateLimit(info: SDKRateLimitInfo, now = Date.now()): UsageLimit | null {
    const label = LIMIT_LABEL[info.rateLimitType || ''] || 'usage';
    const resetsMs = info.resetsAt ? info.resetsAt * 1000 : 0;
    const utilization = typeof info.utilization === 'number' ? Math.round(info.utilization * 100) : undefined;
    const blocked =
        info.status === 'rejected' && info.overageStatus !== 'allowed' && info.overageStatus !== 'allowed_warning';
    if (blocked)
        return {
            blocked,
            label,
            resetsAt: resetsMs ? new Date(resetsMs).toISOString() : undefined,
            utilization,
            message: resetsMs
                ? `Claude usage limit reached. This chat is paused until the ${label} limit resets in ${untilText(resetsMs, now)}.`
                : 'Claude usage limit reached. Send the message again once the limit resets.',
        };
    if (info.status === 'allowed_warning')
        return {
            blocked: false,
            label,
            resetsAt: resetsMs ? new Date(resetsMs).toISOString() : undefined,
            utilization,
            message: `You've used ${utilization ?? 'most'}${utilization !== undefined ? '%' : ''} of your ${label} Claude limit.`,
        };
    return null;
}

/** Why a turn stopped, from the result (the reference app's terminal reasons, in our words). */
const TERMINAL_TEXT: Record<string, string> = {
    prompt_too_long:
        "Claude stopped: the conversation is over the model's context window. Run /compact or start a new chat.",
    budget_exhausted: 'Claude stopped: the turn ran out of budget.',
    blocking_limit: 'Claude usage limit reached. Send the message again once the limit resets.',
    malformed_tool_use_exhausted: 'Claude stopped after repeated malformed tool calls.',
    image_error: 'Claude stopped: an image in the conversation could not be read.',
    model_error: 'Claude stopped: the model returned an error.',
    api_error: 'Claude stopped: the API returned an error.',
};

/** The outcome of a turn. */
export interface TurnOutcome {
    state: 'completed' | 'interrupted' | 'failed';
    /** The text the timeline shows for a failure. */
    error?: string;
    usageLimited?: boolean;
}

/**
 * Classifies a result message.
 * @param r the SDK result
 * @param limit the latest rate-limit state seen this turn
 */
export function outcomeOf(r: SDKResultMessage, limit: UsageLimit | null): TurnOutcome {
    const a: any = r;
    const reason: string = a.terminal_reason || '';
    if (reason === 'aborted_tools' || reason === 'aborted_streaming') return { state: 'interrupted' };
    if ((limit?.blocked || reason === 'blocking_limit') && (a.api_error_status == null || a.api_error_status === 429))
        return { state: 'failed', usageLimited: true, error: limit?.message || TERMINAL_TEXT.blocking_limit };
    if (r.subtype === 'success') {
        const status = a.api_error_status;
        if (r.is_error || status === 429 || status === 529 || (reason && TERMINAL_TEXT[reason])) {
            if (status === 401)
                return {
                    state: 'failed',
                    error: 'Claude Code is not signed in, or its sign-in expired. Run `claude auth login` and try again.',
                };
            return {
                state: 'failed',
                error: TERMINAL_TEXT[reason] || String(a.result || 'Claude stopped with an error'),
            };
        }
        return { state: 'completed' };
    }
    // Error subtypes: their `errors` text, minus internal diagnostics.
    const errors = (a.errors || []).filter((e: string) => !String(e).startsWith('[ede_diagnostic]'));
    const text = errors.join('\n');
    if (/interrupt/i.test(text)) return { state: 'interrupted' };
    if (r.subtype === 'error_max_turns')
        return { state: 'failed', error: 'Claude stopped: the turn hit its step limit.' };
    return { state: 'failed', error: text || TERMINAL_TEXT[reason] || 'Claude stopped with an error' };
}
