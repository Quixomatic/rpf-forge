/**
 * The environment of the agent's commands. What a command may do is decided by the shell rules (shell-rules.ts) and
 * the approval policy (approval-policy.ts); this file only cleans what the command sees.
 */

/** Environment variables the agent's commands never see (credentials, keys, rpf and Forge settings). */
export function cleanEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
        if (typeof v !== 'string') continue;
        if (/^(RP_|RPF_|RPFORGE_|FORGE_)/i.test(k)) continue;
        if (
            /(_API_KEY|_TOKEN|_SECRET|_PASSWORD)$/i.test(k) ||
            /^(ANTHROPIC|OPENAI|GOOGLE_GENERATIVE|GEMINI|ZAI|ZHIPU)_/i.test(k)
        )
            continue;
        out[k] = v;
    }
    return out;
}
