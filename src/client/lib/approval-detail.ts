import { parseReason } from '#src/shared/approval-modes';
/**
 * What a pending approval will do, shown in its row (the reference app's TimelinePendingApprovalRow): the request
 * itself in a monospace box (the command, or the tool and its target), a plain sentence saying what it writes or runs
 * and where it lands, and the gate's reason when that adds something. Built from the tool part alone, so it reads the
 * same for BYOK runs and Claude subscription turns.
 */

/** The parts of a tool call this reads. */
export interface ApprovalPart {
    type: string;
    input?: any;
    approval?: { requestReason?: string };
}

export interface ApprovalDetail {
    /** "Command approval", "File change approval" … (the reference app's labels). */
    title: string;
    /** The request as it will run: the command, or `tool: target` plus the arguments. */
    text: string;
    /** What it will write or run, and where, in a sentence. */
    summary: string;
    /** The gate's reason (kind prefix dropped), when it says something the summary doesn't. */
    reason?: string;
}

/** Longest request text shown before cutting (the box scrolls; the rest is noted). */
const MAX_TEXT = 4000;

/**
 * Cuts long text, saying how much was left out.
 * @param s the text
 */
function cap(s: string): string {
    return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}\n… ${s.length - MAX_TEXT} more characters` : s;
}

/**
 * The arguments of an MCP call as indented JSON, without the pinned `workspace` (Forge sets it, not the agent).
 * @param input the call's input
 */
function args(input: any): string {
    const { workspace: _w, ...rest } = input || {};
    return Object.keys(rest).length ? JSON.stringify(rest, null, 2) : '';
}

/** A short list of keys or paths for a sentence ("a, b and 3 more"). */
function list(items: unknown): string {
    const xs = (Array.isArray(items) ? items : [items]).filter(Boolean).map(String);
    if (!xs.length) return '';
    if (xs.length <= 3) return xs.join(', ');
    return `${xs.slice(0, 3).join(', ')} and ${xs.length - 3} more`;
}

/** Line count of a text, for "writes N lines". */
function lines(s: unknown): number {
    return typeof s === 'string' && s ? s.split('\n').length : 0;
}

/** What each rpf tool that can ask will do, in a sentence from its input. */
const MCP_SUMMARY: Record<string, (i: any) => string> = {
    workspace_check: (i) =>
        'Checks everything a push would run into: the three-way status, Prettier and a lint of changed files ' +
        '(reported, not rewritten), the instance compiling changed components (nothing saved) and the push dry run' +
        `${i.tsc ? ', plus tsc' : ''}${i.updateSet ? ', plus update set coverage' : ''}${i.force ? ' (force plan)' : ''}. ` +
        'Writes only helper files under .forge/; nothing changes on the instance.',
    workspace_rename: (i) =>
        `Renames ${i.from || 'a record'} → ${i.to || '?'} in portal.mjs and forge.workspace.json, so the next push ` +
        'updates the same record (same sys_id) instead of creating a new one. Local only: the instance is untouched ' +
        'until a push.',
    workspace_resolve: (i) =>
        `Settles ${list(i.keys) || 'workspace entries'} locally with ${i.action || 'an action'}` +
        (i.action === 'take-instance'
            ? ': the local copy becomes the instance’s and a local edit is discarded.'
            : i.action === 'take-local'
              ? ': the local copy stays and will overwrite the instance on the next push.'
              : ': both sides are merged into the local file.') +
        ' Nothing is written to the instance.',
    workspace_pull: (i) =>
        `Pulls ${i.portal ? `portal ${i.portal}` : i.components ? `components ${list(i.components)}` : 'the portal'} ` +
        'from the instance into local files, overwriting the local copies of what it pulls.',
    workspace_push: () => 'Plans a push (dry run): the instance returns what would change; nothing is written.',
    ref_capture: (i) =>
        `Opens ${i.url || 'a page'} in the capture browser at ${
            Array.isArray(i.widths) ? i.widths.join(' and ') : '1440 and 390'
        } px and saves the screenshots and page facts under references/.`,
};

/**
 * The approval row's content for a tool part.
 * @param part the pending tool part
 */
export function approvalDetail(part: ApprovalPart): ApprovalDetail {
    const name = part.type.replace(/^tool-/, '');
    const i = part.input || {};
    // The gate's reason: `[grant=<rule>] <kind>: <text>` (shared/approval-modes.ts).
    const { kind, text: why } = parseReason(part.approval?.requestReason);
    let d: ApprovalDetail;
    switch (name) {
        case 'shell':
            d = {
                title: 'Command approval',
                text: cap(String(i.command || '')),
                summary:
                    kind === 'instance'
                        ? 'Runs this command in the project folder. It reaches the instance.'
                        : kind === 'credentials'
                          ? 'Runs this command in the project folder. It reads or changes sign-ins or credentials.'
                          : 'Runs this command in the project folder (no rpf or model credentials in its environment).',
            };
            break;
        case 'write_file':
            d = {
                title: 'File change approval',
                text: `write_file: ${i.path || ''}`,
                summary: `Writes ${i.path || 'a file'} (${lines(i.content)} lines), replacing it if it exists.`,
            };
            break;
        case 'edit_file': {
            const n = Array.isArray(i.edits) ? i.edits.length : 0;
            d = {
                title: 'File change approval',
                text: `edit_file: ${i.path || ''}`,
                summary: `Edits ${i.path || 'a file'}: ${n} replacement${n === 1 ? '' : 's'}.`,
            };
            break;
        }
        case 'delete_path':
            d = {
                title: 'File change approval',
                text: `delete_path: ${i.path || ''}`,
                summary: `Deletes ${i.path || 'a path'} from the project (a file can be restored with Undo).`,
            };
            break;
        case 'rename_path':
            d = {
                title: 'File change approval',
                text: `rename_path: ${i.from || ''} → ${i.to || ''}`,
                summary: `Moves ${i.from || 'a path'} to ${i.to || '?'} inside the project.`,
            };
            break;
        default: {
            const a = args(i);
            const local = kind === 'workspace' || name.startsWith('workspace_');
            d = {
                title:
                    kind === 'capture'
                        ? 'Capture approval'
                        : local
                          ? 'Workspace change approval'
                          : 'Instance change approval',
                text: cap(a ? `${name}\n${a}` : name),
                summary:
                    MCP_SUMMARY[name]?.(i) ||
                    (local
                        ? `Runs ${name}: it changes local workspace files; the instance is untouched until a push.`
                        : `Runs ${name} against the instance${i.app ? ` (app ${i.app})` : ''}${
                              i.dryRun ? ' as a dry run: nothing is written' : ': it writes there'
                          }.`),
            };
        }
    }
    // The gate's reason, unless it only repeats what the summary already says.
    if (why && why !== name && !/^Writes to the instance$|^Changes the local workspace/.test(why)) d.reason = why;
    return d;
}
