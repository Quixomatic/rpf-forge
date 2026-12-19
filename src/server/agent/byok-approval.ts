import { statSync } from 'node:fs';
import type { ToolSet } from 'ai';
import type { ForgeContext } from '#src/server/context.ts';
import type { ChatRecord, ProjectEntry } from '#src/server/store.ts';
import { DEFAULT_APPROVAL_MODE, encodeReason } from '#src/shared/approval-modes.ts';
import { decideDelete, decideMcp, decideShell, type Decision } from './approval-policy.ts';
import { classifyMcpTool } from './mcp.ts';
import { instanceProduction } from './production.ts';
import { resolveInRoot } from './sandbox.ts';
import { judgeLine } from './shell-rules.ts';

/**
 * The approval policy for API-key (BYOK) chats: the AI SDK's `toolApproval` for every tool, deciding `shell`,
 * `delete_path` and the rpf tools by the chat's mode and grants (agent/approval-policy.ts), the same as the Claude
 * gate does. An "Allow for this chat" answer comes back as the approval's `always` reason; the grant is worked out
 * again here from the call itself, never taken from the browser.
 */

/** What the decision needs about the chat and project. */
export interface ByokApprovalEnv {
    ctx: ForgeContext;
    project: ProjectEntry;
    chat: ChatRecord;
    hosts: string[];
    /** The agent browser's debugging port(s). */
    debugPorts?: number[];
    /** rpf tool name → its readOnlyHint (undefined: not an rpf tool). */
    mcpReadOnly: (name: string) => boolean | undefined;
}

/**
 * Decides one call.
 * @param env the chat and project
 * @param name the tool
 * @param input its input
 * @returns the decision, or null for tools the policy doesn't cover (their own needsApproval applies)
 */
export async function decideByok(env: ByokApprovalEnv, name: string, input: any): Promise<Decision | null> {
    const mode = env.chat.approvalMode ?? DEFAULT_APPROVAL_MODE;
    const grants = (env.chat.grants || []).map((g) => g.key);
    const planMode = env.chat.interactionMode === 'plan';
    if (name === 'shell') {
        const judgments = await judgeLine(
            String(input?.command || ''),
            { root: env.project.path, hosts: env.hosts, debugPorts: env.debugPorts },
            process.platform === 'win32' ? 'powershell' : 'posix'
        );
        return decideShell(judgments, mode, grants, planMode);
    }
    if (name === 'delete_path') {
        let folder = false;
        try {
            folder = statSync(resolveInRoot(env.project.path, String(input?.path || '')).abs).isDirectory();
        } catch {
            folder = false;
        }
        return decideDelete(folder, mode, grants);
    }
    const ro = env.mcpReadOnly(name);
    if (ro === undefined) return null;
    const effect = classifyMcpTool(name, ro !== false);
    // A real push is refused by the tool itself (mcp.ts): pushes go through the push dialog.
    if (effect === 'push') return { action: 'run' };
    const production =
        effect === 'remote-write' && !input?.dryRun ? await instanceProduction(env.ctx, env.project.path) : null;
    return decideMcp(name, effect, input || {}, mode, grants, production);
}

/**
 * The AI SDK's `toolApproval` function for a run.
 * @param env the chat and project
 */
export function byokToolApproval(env: ByokApprovalEnv) {
    return async ({ toolCall, tools }: { toolCall: { toolName: string; input: unknown }; tools?: ToolSet }) => {
        const d = await decideByok(env, toolCall.toolName, toolCall.input);
        if (!d) {
            // Tools the policy doesn't cover keep their own rule.
            const t: any = tools?.[toolCall.toolName];
            const needs =
                typeof t?.needsApproval === 'function' ? await t.needsApproval(toolCall.input, {}) : !!t?.needsApproval;
            return needs ? ('user-approval' as const) : ('not-applicable' as const);
        }
        if (d.action === 'run') return 'not-applicable' as const;
        if (d.action === 'refuse') return { type: 'denied' as const, reason: d.reason };
        return { type: 'user-approval' as const, reason: encodeReason(d.kind, d.reason, d.grant) };
    };
}

/**
 * The grants an answered message gives: each call approved with "Allow for this chat" (`reason: 'always'`) whose
 * decision, worked out again from the call, offers a grant.
 * @param env the chat and project
 * @param parts the assistant message's parts
 * @returns the grant keys to add
 */
export async function grantsFromAnswers(env: ByokApprovalEnv, parts: any[]): Promise<string[]> {
    const out: string[] = [];
    for (const part of parts) {
        if (part?.state !== 'approval-responded' || !part.approval?.approved || part.approval.reason !== 'always')
            continue;
        const name = String(part.type || '').replace(/^tool-/, '');
        const d = await decideByok(env, name, part.input);
        if (d?.action === 'ask' && d.grant && !out.includes(d.grant)) out.push(d.grant);
    }
    return out;
}
