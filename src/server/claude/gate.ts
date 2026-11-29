import { classifyCommand, commandPrefix } from '../agent/commands.ts';
import { REF_WRITE_TOOLS, classifyMcpTool, type McpEffect, type Safety } from '../agent/mcp.ts';
import { resolveInRoot, resolveReadable, writeRefusal } from '../agent/sandbox.ts';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';

/**
 * The one gate for Claude subscription turns (design §10a): every tool call Claude Code wants to make passes
 * `canUseTool`, which applies the same rules as BYOK runs. Paths stay inside the project (realpath, no symlink
 * escape), writes refuse `.git/`, `.forge/`, `forge.workspace.json` and large files, Bash and PowerShell follow the
 * command rules (§5.3), rpf MCP tools follow their effect classes (§5.2) with the `workspace` argument pinned where
 * their schema has it, and anything that
 * needs a human waits for the UI's answer. Web tools and subagents are off.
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

/** Kept as a second fence in case a Claude Code version adds them to the list anyway (egress, subagents, notebooks). */
export const DISALLOWED_TOOLS = ['WebFetch', 'WebSearch', 'Task', 'Agent', 'NotebookEdit', 'KillShell', 'BashOutput'];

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
    /** Command prefixes "always allowed" in this chat. */
    allowPrefixes: string[];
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
        opts: { toolUseID?: string } = {}
    ): Promise<PermissionResult> => {
        if (DISALLOWED_TOOLS.includes(toolName)) return deny(`${toolName} isn't available in Forge`);
        if (toolName === 'TodoWrite' || toolName === 'WaitForMcpServers') return allow(input);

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
            if (v.kind === 'command' && g.allowPrefixes.includes(commandPrefix(cmd))) return allow(input);
            const a = await g.ask({
                toolUseID: opts.toolUseID,
                toolName,
                input,
                kind: v.kind,
                reason: `${v.kind}: ${v.reason}`,
            });
            if (a.approved && a.always && v.kind === 'command') g.remember(commandPrefix(cmd));
            return a.approved ? allow(input) : deny('The user declined this command');
        }

        if (toolName.startsWith(`mcp__${FORGE_SERVER}__`)) return allow(input);

        if (toolName.startsWith(`mcp__${RPF_SERVER}__`)) {
            const name = toolName.slice(`mcp__${RPF_SERVER}__`.length);
            const ro = g.mcpReadOnly(name);
            const effect: McpEffect = classifyMcpTool(name, ro !== false);
            if (effect === 'never') return deny(`${name} isn't offered in Forge`);
            if (g.planMode && effect !== 'read' && !REF_WRITE_TOOLS.has(name)) return deny(PLAN_MODE_REFUSAL);
            // Only tools whose schema has `workspace` get it: the others reject unknown fields (additionalProperties).
            const pinned = g.mcpPinned(name) ? { ...input, workspace: g.root } : input;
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
                return a.approved ? allow(pinned) : deny('The user declined this capture');
            }
            // Local creates (scaffold_component) are like write_file: new files only, recorded in the ledger by the hook.
            if (effect === 'read' || effect === 'local-write') return allow(pinned);
            if (effect === 'remote-write' && !g.safety.remoteWrites)
                return deny('Remote write tools are off for this chat (Safety › Remote writes)');
            const a = await g.ask({
                toolUseID: opts.toolUseID,
                toolName,
                input: pinned,
                kind: 'instance',
                reason: `instance: ${name}`,
            });
            return a.approved ? allow(pinned) : deny('The user declined this change');
        }

        return deny(`${toolName} isn't available in Forge`);
    };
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
