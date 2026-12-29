import type { ApprovalMode } from '#src/shared/approval-modes.ts';
import type { McpEffect } from './mcp.ts';
import type { Judgment, ShellRule } from './shell-rules.ts';

/**
 * What runs without asking, by the chat's approval mode (shared/approval-modes.ts) and its "Allow for this chat"
 * grants. The same decisions serve Claude subscription chats (claude/gate.ts) and API-key chats (agent/run.ts).
 *
 * - **Ask**: reads run; everything else asks, once per chat where a grant is offered.
 * - **Workspace** (the default): work inside the project runs (file changes, local git, workspace changes from the
 *   instance, deleting a file the ledger can restore, and the project's checks: lint, test and typecheck). The
 *   project's other scripts and build tools (npm scripts, node, npx and the like), folder deletes, reading outside the
 *   project, other programs, requests to this machine and dev-instance writes ask once per chat.
 * - **Full access**: all of that runs too. Looking at other programs on this machine still asks once per chat
 *   (command lines can hold tokens).
 * - **Never without a card, in any mode** (Approve and Decline only): instance writes on a production instance (or
 *   one whose verdict is unknown), the instance and credentials through the shell, network requests beyond the
 *   instance and this machine, writes or deletes outside the project, stopping programs, installs, captures of other
 *   sites, and anything the gate can't read.
 * - **Refused**: `rpf push` (the push dialog) and a browser's debugging port (the dev_* tools).
 */

/** A decision. `grant` is what "Allow for this chat" would give (absent: the card offers Approve and Decline only). */
export type Decision =
    | { action: 'run' }
    | { action: 'refuse'; reason: string }
    | { action: 'ask'; kind: string; reason: string; grant?: string };

/** How a grantable rule behaves in each mode: run, or ask once per chat. */
const GRANTABLE: Record<string, Record<ApprovalMode, 'run' | 'grant'>> = {
    read: { ask: 'run', workspace: 'run', full: 'run' },
    edit: { ask: 'grant', workspace: 'run', full: 'run' },
    build: { ask: 'grant', workspace: 'grant', full: 'run' },
    delete: { ask: 'grant', workspace: 'grant', full: 'run' },
    'outside-read': { ask: 'grant', workspace: 'grant', full: 'run' },
    program: { ask: 'grant', workspace: 'grant', full: 'run' },
    'local-web': { ask: 'grant', workspace: 'grant', full: 'run' },
    machine: { ask: 'grant', workspace: 'grant', full: 'grant' },
};

/** The card's kind for a shell rule (the client's title and wording read it). */
function shellKind(rule: ShellRule): string {
    if (rule === 'never-instance') return 'instance';
    if (rule === 'never-credentials') return 'credentials';
    return 'command';
}

/** The refusal Plan mode gives. */
export const PLAN_MODE_REFUSAL =
    'Plan mode is read-only: investigate, then present the plan with ExitPlanMode. Building starts after the user approves it.';

/**
 * Decides a shell line from its commands' judgments: a refusal wins, then a card without a grant, then the first
 * grantable rule the mode doesn't run and the chat hasn't granted.
 * @param judgments one per command (shell-rules.ts judgeLine)
 * @param mode the chat's mode
 * @param grants the chat's grant keys
 * @param planMode Plan mode: only reads run
 */
export function decideShell(
    judgments: Judgment[],
    mode: ApprovalMode,
    grants: readonly string[],
    planMode = false
): Decision {
    const refused = judgments.find((j) => j.rule.startsWith('refuse-'));
    if (refused) return { action: 'refuse', reason: refused.why };
    if (planMode && judgments.some((j) => j.rule !== 'read')) return { action: 'refuse', reason: PLAN_MODE_REFUSAL };
    const never = judgments.find((j) => j.rule.startsWith('never-'));
    if (never) return { action: 'ask', kind: shellKind(never.rule), reason: never.why };
    for (const j of judgments) {
        const how = GRANTABLE[j.rule]?.[mode] ?? 'grant';
        if (how === 'run') continue;
        if (j.grant && grants.includes(j.grant)) continue;
        return { action: 'ask', kind: 'command', reason: j.why, ...(j.grant ? { grant: j.grant } : {}) };
    }
    return { action: 'run' };
}

/**
 * Decides an rpf MCP tool call.
 * @param name the tool
 * @param effect its effect class (mcp.ts classifyMcpTool)
 * @param input the call's input
 * @param mode the chat's mode
 * @param grants the chat's grant keys
 * @param production the instance's own production verdict (null: unknown, treated as production)
 */
export function decideMcp(
    name: string,
    effect: McpEffect,
    input: Record<string, unknown>,
    mode: ApprovalMode,
    grants: readonly string[],
    production: boolean | null
): Decision {
    if (effect === 'read' || effect === 'local-write') return { action: 'run' };
    if (effect === 'never') return { action: 'refuse', reason: `${name} isn't offered in Forge` };
    // A capture of another site is egress: each one asks. A page of the instance runs, like the agent browser.
    if (effect === 'capture') {
        if (input.instance) return { action: 'run' };
        const widths = Array.isArray(input.widths) ? input.widths.join(' and ') : '1440 and 390';
        return { action: 'ask', kind: 'capture', reason: `${String(input.url || '')} at ${widths}` };
    }
    // Dry runs write nothing (every rpf write takes dryRun; workspace_pull's check is its dry run).
    if (input.dryRun === true || (name === 'workspace_pull' && input.check === true)) return { action: 'run' };
    const key = `tool:${name}`;
    if (effect === 'workspace-write') {
        if (mode !== 'ask' || grants.includes(key)) return { action: 'run' };
        return {
            action: 'ask',
            kind: 'workspace',
            reason: 'Changes the local workspace; the instance is untouched until a push',
            grant: key,
        };
    }
    // remote-write (push is handled by the gate: dry runs only).
    if (production !== false)
        return {
            action: 'ask',
            kind: 'instance',
            reason:
                production === true
                    ? 'Writes to a production instance (asks every time)'
                    : "Writes to the instance (it didn't say whether it is production, so this asks every time)",
        };
    if (mode === 'full' || grants.includes(key)) return { action: 'run' };
    return { action: 'ask', kind: 'instance', reason: 'Writes to the dev instance', grant: key };
}

/**
 * Decides an API-key chat's delete_path: a file can be restored from the edit ledger (Undo), a folder can't.
 * @param folder the path is a folder
 * @param mode the chat's mode
 * @param grants the chat's grant keys
 */
export function decideDelete(folder: boolean, mode: ApprovalMode, grants: readonly string[]): Decision {
    if (!folder)
        return mode === 'ask' && !grants.includes('shell:delete')
            ? { action: 'ask', kind: 'command', reason: 'Deletes a file (Undo restores it)', grant: 'shell:delete' }
            : { action: 'run' };
    if (mode === 'full' || grants.includes('files:delete')) return { action: 'run' };
    return {
        action: 'ask',
        kind: 'command',
        reason: 'Deletes a folder (Undo cannot restore it)',
        grant: 'files:delete',
    };
}
