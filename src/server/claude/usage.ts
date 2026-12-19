import type { SDKRateLimitInfo, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Tokens } from '#src/server/usage.ts';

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
 * Adds two token counts (a steered turn's segments: each result's usage covers only its own native turn).
 * @param a the counts so far
 * @param b the counts to add
 */
export function addTokens(a: Tokens, b: Tokens): Tokens {
    return {
        input: a.input + b.input,
        cachedInput: a.cachedInput + b.cachedInput,
        output: a.output + b.output,
        reasoning: a.reasoning + b.reasoning,
    };
}

/**
 * Client uuids a frame says Claude Code has read (`user_message_uuids`, else `user_message_uuid`): how a steer is
 * known to be delivered. Empty for frames that carry none and for CLIs that don't echo.
 * @param m an SDK frame
 */
export function echoedUuids(m: any): string[] {
    if (Array.isArray(m?.user_message_uuids)) return m.user_message_uuids.filter((u: unknown) => typeof u === 'string');
    return typeof m?.user_message_uuid === 'string' ? [m.user_message_uuid] : [];
}

/**
 * One turn's API-equivalent cost. The SDK result's `total_cost_usd` adds up over the whole Claude session, and a
 * resumed session (after a Stop, 15 idle minutes, or a Safety/mode change reopened it) restores that running total
 * from its transcript, so each turn is the difference from the chat's previous total (`ChatRecord.sdkCostTotal`), not
 * from zero. A total below the previous one means a session that really did start from zero (a fresh one).
 * @param total this result's `total_cost_usd`
 * @param previous the chat's running total before this turn (undefined for a fresh session's first turn)
 * @returns the turn's cost in USD (never negative)
 */
export function turnCost(total: number, previous: number | undefined): number {
    const t = Number(total) || 0;
    const p = Number(previous) || 0;
    return t >= p ? t - p : t;
}

/** One API call's usage as the stream reports it (message_start, then message_delta). */
interface CallUsage {
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
}

/**
 * Adds up a turn's API calls from the stream events, for a turn that ends without a result (a Stop, Claude Code
 * exiting): the SDK only reports usage in the result, so without this a stopped turn would record nothing although
 * every call it made was billed against the plan.
 */
export class TurnMeter {
    private calls = new Map<string, CallUsage>();

    /**
     * Reads one call's usage: `message_start` carries the input and cache figures, `message_delta` the output so far
     * (newer APIs repeat the input figures too). Later non-zero values win.
     * @param id the API message id
     * @param usage the event's usage object
     */
    add(id: string, usage: any): void {
        if (!id || !usage) return;
        const c = this.calls.get(id) || { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
        const pick = (v: unknown, old: number) => (Number(v) > 0 ? Number(v) : old);
        c.input = pick(usage.input_tokens, c.input);
        c.cacheRead = pick(usage.cache_read_input_tokens, c.cacheRead);
        c.cacheWrite = pick(usage.cache_creation_input_tokens, c.cacheWrite);
        c.output = pick(usage.output_tokens, c.output);
        this.calls.set(id, c);
    }

    /** How many API calls were seen. */
    get count(): number {
        return this.calls.size;
    }

    /** The calls' tokens in Forge's shape (cache reads and writes count as input, as `turnTokens` does). */
    tokens(): Tokens {
        const t: Tokens = { input: 0, cachedInput: 0, output: 0, reasoning: 0 };
        for (const c of this.calls.values()) {
            t.input += c.input + c.cacheRead + c.cacheWrite;
            t.cachedInput += c.cacheRead;
            t.output += c.output;
        }
        return t;
    }
}

/**
 * Relative token weights of Anthropic list pricing, in units of one uncached input token: cache reads bill at a tenth
 * and output at five times input. Cache writes sit in "uncached" (they bill at 1.25-2x input), so this undercounts a
 * write-heavy turn a little; the next result's total corrects it (see `estimateCost`).
 */
function costUnits(t: Tokens): number {
    const cached = Math.min(t.cachedInput, t.input);
    return t.input - cached + cached * 0.1 + t.output * 5;
}

/**
 * The API-equivalent cost of a turn that ended without a result, priced at the rate of a turn of the same chat that
 * did report one. The estimate is also added to the chat's running total, so the next result's difference only counts
 * what this estimate missed: the recorded turns always add up to Claude's own session total.
 * @param tokens the stopped turn's tokens (TurnMeter)
 * @param reference a turn of this chat with a real cost (its tokens and apiEquivalent), or undefined when none has one
 * @returns USD, 0 when there's no reference turn to price from
 */
export function estimateCost(tokens: Tokens, reference: (Tokens & { apiEquivalent?: number }) | undefined): number {
    if (!reference || !(Number(reference.apiEquivalent) > 0)) return 0;
    const units = costUnits(reference);
    if (units <= 0) return 0;
    return (Number(reference.apiEquivalent) / units) * costUnits(tokens);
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

/**
 * What each API error code of Claude Code's assistant message means, in our words. Claude Code's own synthetic text
 * guesses at a cause for some codes (a 403 `oauth_org_not_allowed` reads "your plan has ended or a payment is past
 * due"), so the chat shows the status and the code with what the code itself means instead.
 */
const API_ERROR_TEXT: Record<string, string> = {
    oauth_org_not_allowed:
        "The account's organization doesn't allow its Claude subscription to be used through Claude Code here. Use another Claude connection, or ask the organization's admin.",
    authentication_failed:
        "Claude Code is not signed in for this connection, or its sign-in expired. Run `claude auth login` with the connection's config folder and try again.",
    account_on_hold: 'Anthropic has put this account on hold. claude.ai shows the details.',
    verification_required: 'This account needs to be verified at claude.ai before it can be used.',
    billing_error: 'Anthropic reported a billing problem on this account. claude.ai/settings/billing shows it.',
    cloud_credential_error: "The cloud provider refused this connection's credentials.",
    model_not_found: "This model isn't available to this account. Pick another model.",
    invalid_request: 'The API refused the request as invalid.',
    server_error: 'The API had an internal error. Send the message again.',
    overloaded: 'The API is overloaded. Send the message again in a moment.',
    unknown: 'The API returned an error without a known cause.',
};

/**
 * The chat's text for a failed API call: the HTTP status and Claude Code's error code, then what the code means.
 * @param code the assistant message's `error` (the SDK's SDKAssistantMessageError)
 * @param status the result's `api_error_status` (null or absent without an HTTP response)
 * @returns the text, or '' for codes this doesn't explain (usage limits and output limits have their own text)
 */
export function apiErrorText(code: string | undefined, status: number | null | undefined): string {
    if (!code || !(code in API_ERROR_TEXT)) return '';
    const head = [status ? `HTTP ${status}` : '', code].filter(Boolean).join(' · ');
    return `Claude's API returned an error (${head}). ${API_ERROR_TEXT[code]}`;
}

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
 * @param apiError the error code of the turn's assistant message, when an API call failed (`authentication_failed`,
 *   `oauth_org_not_allowed`, …)
 */
export function outcomeOf(r: SDKResultMessage, limit: UsageLimit | null, apiError?: string): TurnOutcome {
    const a: any = r;
    const reason: string = a.terminal_reason || '';
    if (reason === 'aborted_tools' || reason === 'aborted_streaming') return { state: 'interrupted' };
    if ((limit?.blocked || reason === 'blocking_limit') && (a.api_error_status == null || a.api_error_status === 429))
        return { state: 'failed', usageLimited: true, error: limit?.message || TERMINAL_TEXT.blocking_limit };
    if (r.subtype === 'success') {
        const status = a.api_error_status;
        if (r.is_error || status === 429 || status === 529 || (reason && TERMINAL_TEXT[reason])) {
            const honest = apiErrorText(apiError, status);
            if (honest) return { state: 'failed', error: honest };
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
