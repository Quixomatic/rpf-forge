import { classifyCommand, commandPrefix, prefixAllows, prefixGrantable } from '#src/server/agent/commands.ts';
import { REF_WRITE_TOOLS, classifyMcpTool, type McpEffect, type Safety } from '#src/server/agent/mcp.ts';
import { resolveInRoot, resolveReadable, writeRefusal } from '#src/server/agent/sandbox.ts';
import { declineMessage } from '#src/shared/decline.ts';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { normalizeOwns, ownershipRefusal } from '@quixomatic/rpf-core/ownership.ts';

/**
 * The one gate for Claude subscription turns (design §10a): every tool call Claude Code wants to make passes
 * `canUseTool`, which applies the same rules as BYOK runs. Paths stay inside the project (realpath, no symlink
 * escape), writes refuse `.git/`, `.forge/`, `forge.workspace.json` and large files, Bash and PowerShell follow the
 * command rules (§5.3), rpf MCP tools follow their effect classes (§5.2) with the `workspace` argument pinned where
 * their schema has it, and anything that
 * needs a human waits for the UI's answer. Web tools are off. Sub-agents (Agent / Task, .plans/forge-portal-builder.md §8)
 * run in the foreground as Forge's `researcher` or `builder`, and their calls pass the same gate plus the ownership
 * check: a builder writes only inside its owned paths, a researcher writes nothing, and parent-only paths, workspace
 * writes and pushes stay with the parent.
 */

/** The SDK MCP server names Forge configures. */
export const RPF_SERVER = 'rpf';
export const FORGE_SERVER = 'forge';

/**
 * The Claude Code built-in tools a Forge turn offers (the SDK's `tools` list): files, ONE shell, todos, questions, and the
 * tool search that loads MCP tools. Everything else (web access, subagents, notebooks, background tasks, worktrees,
 * schedules, skills) doesn't apply in Forge, so the model never sees it instead of being refused after the call;
 * ExitPlanMode joins only in plan-mode sessions (claudePlanTools). Only the platform's shell is offered (PowerShell on Windows, Bash elsewhere): each definition is 1-2k tokens
 * of the fixed prefix on every request, and two shells invite the model to mix their syntax.
 * @param platform the OS (process.platform)
 * @returns the tool names
 */
export function claudeTools(platform: NodeJS.Platform = process.platform): string[] {
    return [
        'Read',
        'Write',
        'Edit',
        'Glob',
        'Grep',
        platform === 'win32' ? 'PowerShell' : 'Bash',
        'TodoWrite',
        'AskUserQuestion',
        'ToolSearch',
        'WaitForMcpServers',
        // Sub-agents (§8.2): Claude Code's Agent tool ("Task" in older builds) with Forge's agent definitions.
        'Agent',
        'Task',
    ];
}

/** The tool list for this machine. */
export const CLAUDE_TOOLS = claudeTools();

/**
 * The tool list of a plan-mode session: the same tools plus ExitPlanMode, the call that ends plan mode with the plan
 * (Forge captures it and denies the call, as the reference app does).
 * @param platform the OS (process.platform)
 */
export function claudePlanTools(platform: NodeJS.Platform = process.platform): string[] {
    return [...claudeTools(platform), 'ExitPlanMode'];
}

/** Kept as a second fence in case a Claude Code version adds them to the list anyway (egress, notebooks, background tasks). */
export const DISALLOWED_TOOLS = ['WebFetch', 'WebSearch', 'NotebookEdit', 'KillShell', 'BashOutput'];

/** Claude Code's sub-agent tools (Agent; Task in older builds). */
export const AGENT_TOOLS = new Set(['Agent', 'Task']);

/** Forge's sub-agent types (the SDK `agents` option, claude/turn.ts). */
export const SUBAGENT_TYPES = { researcher: 'research', builder: 'build' } as const;

/**
 * The paths a builder's prompt names on its `Owns:` line (`Owns: components/@acme/card/**, components/@acme/list/**`).
 * @param prompt the Agent call's prompt
 * @returns the globs, normalized (empty when there is no Owns line)
 */
export function ownsFromPrompt(prompt: string): string[] {
    const m = String(prompt || '').match(/^\s*owns\s*:\s*(.+)$/im);
    if (!m) return [];
    return m[1]!
        .split(/[,\s]+/)
        .map((g) => g.replace(/^`|`$/g, '').trim())
        .filter(Boolean)
        .map(normalizeOwns);
}

/** A sub-agent's part of the gate: what it may do (from its record, found by the SDK's agent id). */
export interface GateChild {
    role: 'research' | 'build';
    owns?: string[];
    /** Its agent browser page (pinned into dev_* calls). */
    pageKey: string;
}

/** Claude Code's shell tools: Bash, and PowerShell on Windows. Both run through the command rules (§5.3). */
export const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/** Built-in tools that only read inside the project. */
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS']);
/** Built-in tools that write a project file (recorded in the edit ledger by the hooks). */
export const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);

/** What the gate needs to know about the turn. */
export interface GateContext {
    root: string;
    /** Instance host names (commands naming them reach the instance). */
    hosts: string[];
    safety: Safety;
    /**
     * Command prefixes "always allowed" in this chat. A function is read on every call, so an "Always allow" given
     * earlier in the same turn (or session) applies at once; a list is a fixed snapshot (tests).
     */
    allowPrefixes: string[] | (() => string[]);
    /** rpf MCP tool name → its `readOnlyHint` (undefined: unknown tool). */
    mcpReadOnly: (name: string) => boolean | undefined;
    /** Whether an rpf MCP tool takes the `workspace` argument (only those get it pinned). */
    mcpPinned: (name: string) => boolean;
    /**
     * Parks the call until the user answers in the UI.
     * @param kind 'command' offers "Always allow this session"; the others don't
     * @returns the answer (always = remember the command prefix)
     */
    ask(req: {
        toolUseID?: string;
        toolName: string;
        input: Record<string, unknown>;
        kind: string;
        reason: string;
    }): Promise<{
        approved: boolean;
        always?: boolean;
        /** What the person sent to decline and redirect (goes to Claude with the refusal). */
        feedback?: string;
    }>;
    /** Called when the user chose "Always allow" for a command prefix. */
    remember(prefix: string): void;
    /**
     * Plan mode (the reference app's interaction mode 'plan'): read-only. Writes, commands outside the read-only list
     * and every rpf tool that isn't a read are refused; Claude Code's own plan mode stops them first, this is the fence.
     */
    planMode?: boolean;
    /** Folders the read tools may open besides the project (absolute paths): the chat attachment store. */
    readRoots?: string[];
    /**
     * The sub-agent a call comes from (the SDK's `agentID`, else the tool call's place in a child transcript), or null
     * for the parent's own calls.
     */
    child?: (agentID: string | undefined, toolUseID: string | undefined) => GateChild | null;
    /**
     * Checks an Agent / Task launch (the type, the builder's owned paths, the concurrency cap) and remembers it for
     * `task_started`. Returns the refusal, or '' to let it start.
     */
    launch?: (input: Record<string, unknown>, toolUseID: string | undefined) => string;
}

/** The refusal a write gets in plan mode. */
export const PLAN_MODE_REFUSAL =
    'Plan mode is read-only: investigate, then present the plan with ExitPlanMode. Building starts after the user approves it.';

/** The path argument of a built-in file tool. */
function pathArg(input: Record<string, unknown>): string | undefined {
    const p = input.file_path ?? input.path ?? input.notebook_path;
    return typeof p === 'string' ? p : undefined;
}

const deny = (message: string): PermissionResult => ({ behavior: 'deny', message });
const allow = (input: Record<string, unknown>): PermissionResult => ({ behavior: 'allow', updatedInput: input });

/** Builds the `canUseTool` callback for one turn. */
export function makeGate(g: GateContext) {
    return async (
        toolName: string,
        input: Record<string, unknown>,
        opts: { toolUseID?: string; agentID?: string } = {}
    ): Promise<PermissionResult> => {
        if (DISALLOWED_TOOLS.includes(toolName)) return deny(`${toolName} isn't available in Forge`);
        if (toolName === 'TodoWrite' || toolName === 'WaitForMcpServers') return allow(input);
        const child = g.child?.(opts.agentID, opts.toolUseID) || null;

        if (AGENT_TOOLS.has(toolName)) {
            if (child) return deny('Sub-agents do the work themselves: start no sub-agents.');
            const type = String(input.subagent_type || '');
            if (!(type in SUBAGENT_TYPES))
                return deny(
                    'Use subagent_type "researcher" (reads and reports) or "builder" (writes its Owns: paths).'
                );
            if (g.planMode && type !== 'researcher') return deny(PLAN_MODE_REFUSAL);
            const why = g.launch?.(input, opts.toolUseID) || '';
            if (why) return deny(why);
            // Foreground in the shared folder (§8.3): the parent's Agent call returns the child's final report, and
            // no worktree or remote copy (Forge's one deviation from the reference app's isolation).
            const { isolation: _i, name: _n, team_name: _t, mode: _m, ...rest } = input;
            return allow({ ...rest, run_in_background: false });
        }

        if (g.planMode && WRITE_TOOLS.has(toolName)) return deny(PLAN_MODE_REFUSAL);
        if (READ_TOOLS.has(toolName) || WRITE_TOOLS.has(toolName)) {
            const p = pathArg(input);
            // Glob / Grep without a path search the working directory, which is the project.
            if (p === undefined) return READ_TOOLS.has(toolName) ? allow(input) : deny('A file path is required');
            let rel: string;
            try {
                // Reads may also open the chat attachment store (the saved paths the prompt names); writes may not.
                rel = READ_TOOLS.has(toolName)
                    ? resolveReadable(g.root, p, g.readRoots || []).rel
                    : resolveInRoot(g.root, p).rel;
            } catch (e) {
                return deny(String((e as Error).message));
            }
            if (WRITE_TOOLS.has(toolName)) {
                const why = writeRefusal(rel);
                if (why) return deny(why);
                // A sub-agent writes only inside its owned paths (§8.3); a researcher writes nothing.
                if (child) {
                    const own =
                        child.role === 'research'
                            ? `Research sub-agents don't write files (${rel}): owned by the parent; report it instead`
                            : ownershipRefusal(rel, child.owns);
                    if (own) return deny(own);
                }
                const size = typeof input.content === 'string' ? input.content.length : 0;
                if (size > 2 * 1024 * 1024) return deny('Files over 2 MB are not written by the agent');
            }
            return allow(input);
        }

        if (SHELL_TOOLS.has(toolName)) {
            const cmd = String(input.command || '');
            // Forge's commands are one-shot with a timeout (as BYOK runs' shell tool): a background shell would need
            // the task tools, which Forge doesn't offer.
            if (input.run_in_background) input = { ...input, run_in_background: false };
            const v = classifyCommand(cmd, g.root, g.hosts);
            if (v.kind === 'refused')
                return deny(
                    'Pushes run from the push dialog: plan one with workspace_push { dryRun: true } and ask the user to review it'
                );
            if (v.kind === 'read') return allow(input);
            if (g.planMode) return deny(PLAN_MODE_REFUSAL);
            const allowed = typeof g.allowPrefixes === 'function' ? g.allowPrefixes() : g.allowPrefixes;
            if (v.kind === 'command' && prefixAllows(allowed, cmd)) return allow(input);
            const a = await g.ask({
                toolUseID: opts.toolUseID,
                toolName,
                input,
                kind: v.kind,
                reason: `${v.kind}: ${v.reason}`,
            });
            if (a.approved && a.always && v.kind === 'command' && prefixGrantable(cmd)) g.remember(commandPrefix(cmd));
            return a.approved ? allow(input) : deny(declineMessage(a.feedback, 'The user declined this command'));
        }

        if (toolName.startsWith(`mcp__${FORGE_SERVER}__`)) return allow(input);

        if (toolName.startsWith(`mcp__${RPF_SERVER}__`)) {
            const name = toolName.slice(`mcp__${RPF_SERVER}__`.length);
            const ro = g.mcpReadOnly(name);
            const effect: McpEffect = classifyMcpTool(name, ro !== false);
            if (effect === 'never') return deny(`${name} isn't offered in Forge`);
            if (g.planMode && effect !== 'read' && !REF_WRITE_TOOLS.has(name)) return deny(PLAN_MODE_REFUSAL);
            if (child) {
                const why = childMcpRefusal(name, effect, input, child);
                if (why) return deny(why);
            }
            // Only tools whose schema has `workspace` get it: the others reject unknown fields (additionalProperties).
            // A sub-agent's dev_* calls drive its own page of the agent browser.
            const pinned = {
                ...input,
                ...(g.mcpPinned(name) ? { workspace: g.root } : {}),
                ...(child && (name.startsWith('dev_') || name === 'ref_compare') ? { page: child.pageKey } : {}),
            };
            if (effect === 'push') {
                if (input.planHash)
                    return deny(
                        'Pushes run from the push dialog: plan with dryRun: true, then ask the user to review and push it'
                    );
                return allow({ ...pinned, dryRun: true });
            }
            // A capture of an external URL is egress beyond Forge's list: the user approves each one (never "always");
            // a page of the instance runs, like the agent browser.
            if (effect === 'capture') {
                if (input.instance) return allow(pinned);
                const widths = Array.isArray(input.widths) ? input.widths.join(' and ') : '1440 and 390';
                const a = await g.ask({
                    toolUseID: opts.toolUseID,
                    toolName,
                    input: pinned,
                    kind: 'capture',
                    reason: `capture: ${String(input.url || '')} at ${widths}`,
                });
                return a.approved ? allow(pinned) : deny(declineMessage(a.feedback, 'The user declined this capture'));
            }
            // Local creates (scaffold_component) are like write_file: new files only, recorded in the ledger by the hook.
            if (effect === 'read' || effect === 'local-write') return allow(pinned);
            if (effect === 'remote-write' && !g.safety.remoteWrites)
                return deny('Remote write tools are off for this chat (Safety › Remote writes)');
            // The approval row says where the change lands: workspace tools stay in the project's files.
            const local = effect === 'workspace-write';
            const a = await g.ask({
                toolUseID: opts.toolUseID,
                toolName,
                input: pinned,
                kind: local ? 'workspace' : 'instance',
                reason: local
                    ? 'workspace: Changes the local workspace; the instance is untouched until a push'
                    : 'instance: Writes to the instance',
            });
            return a.approved ? allow(pinned) : deny(declineMessage(a.feedback, 'The user declined this change'));
        }

        return deny(`${toolName} isn't available in Forge`);
    };
}

/**
 * What a sub-agent may not do with an rpf tool: a researcher only reads; nobody but the parent pushes or rewrites the
 * workspace (pull, resolve, rename change the manifest); a builder scaffolds only inside its owned paths.
 * @param name the rpf tool
 * @param effect its effect class
 * @param input the call's input
 * @param child the sub-agent
 * @returns the refusal ('' = allowed)
 */
export function childMcpRefusal(
    name: string,
    effect: McpEffect,
    input: Record<string, unknown>,
    child: Pick<GateChild, 'role' | 'owns'>
): string {
    // workspace_check runs without approval, but its push dry run replaces the plan the parent's push dialog reads.
    if (effect === 'push' || effect === 'workspace-write' || name === 'workspace_check')
        return `${name}: pushes and workspace changes are owned by the parent; report it instead`;
    // plan_check records parity results in .plans/, which belongs to the parent.
    if (name === 'plan_check')
        return 'plan_check: plans are owned by the parent; report parity results to the parent instead';
    if (child.role === 'research' && effect !== 'read' && name !== 'ref_capture')
        return `${name}: research sub-agents only read; report it instead`;
    if (name === 'scaffold_component') {
        // The new folder is components/@<ns>/<key>/ (a bare key takes the workspace namespace): it must be owned.
        const id = String(input.id || '').replace(/^@/, '');
        const key = id.split('/').pop() || '';
        const owned = (child.owns || []).map(normalizeOwns);
        const ok = id.includes('/')
            ? !ownershipRefusal(`components/@${id}/main.tsx`, owned) ||
              !ownershipRefusal(`components/${id}/main.tsx`, owned)
            : owned.some((g) => g.includes(`/${key}/`));
        if (!ok)
            return `scaffold_component ${id}: outside your paths (${owned.join(', ')}): owned by the parent; report it instead`;
    }
    return '';
}

/**
 * How an SDK tool call appears in the timeline: Forge's own tool names and input shapes, so the same work rows,
 * diffs and approvals render for both connection kinds.
 */
export function uiTool(
    name: string,
    input: Record<string, unknown>,
    root: string
): { name: string; input: Record<string, unknown> } {
    const rel = (p: unknown) => {
        if (typeof p !== 'string') return p;
        try {
            return resolveInRoot(root, p).rel;
        } catch {
            return p;
        }
    };
    switch (name) {
        case 'Read':
            return {
                name: 'read_file',
                input: { path: rel(input.file_path), offset: input.offset, limit: input.limit },
            };
        case 'Write':
            return { name: 'write_file', input: { path: rel(input.file_path), content: input.content } };
        case 'Edit':
            return {
                name: 'edit_file',
                input: {
                    path: rel(input.file_path),
                    edits: [{ oldText: input.old_string, newText: input.new_string }],
                },
            };
        case 'MultiEdit':
            return {
                name: 'edit_file',
                input: {
                    path: rel(input.file_path),
                    edits: ((input.edits as any[]) || []).map((e) => ({
                        oldText: e.old_string,
                        newText: e.new_string,
                    })),
                },
            };
        case 'Glob':
            return { name: 'glob', input: { pattern: input.pattern, path: rel(input.path) } };
        case 'Grep':
            return { name: 'grep', input: { pattern: input.pattern, path: rel(input.path), glob: input.glob } };
        case 'LS':
            return { name: 'list_dir', input: { path: rel(input.path) } };
        case 'Bash':
        case 'PowerShell':
            return { name: 'shell', input: { command: input.command, timeout: input.timeout } };
        case 'TodoWrite':
            return { name: 'todo', input };
        case 'Agent':
        case 'Task':
            // A sub-agent's launch: the timeline shows it as the sub-agent row (the reference app's V2SubagentGroup).
            return {
                name: 'subagent',
                input: {
                    title: input.description,
                    prompt: input.prompt,
                    type: input.subagent_type,
                },
            };
        case 'ExitPlanMode':
            // Plan mode's capture point shows as Forge's propose_plan (the BYOK tool of the same role).
            return { name: 'propose_plan', input: { markdown: typeof input.plan === 'string' ? input.plan : '' } };
    }
    if (name.startsWith(`mcp__${RPF_SERVER}__`)) {
        const { workspace: _w, ...rest } = input;
        return { name: name.slice(`mcp__${RPF_SERVER}__`.length), input: rest };
    }
    if (name.startsWith(`mcp__${FORGE_SERVER}__`)) return { name: name.slice(`mcp__${FORGE_SERVER}__`.length), input };
    return { name, input };
}
