/**
 * A chat's approval mode and its "Allow for this chat" grants, shared by the gates (Claude and BYOK) and the
 * composer. The mode sets what runs without asking; grants are rules the user allowed for the rest of the chat ("file
 * changes inside this project", "create_page on the dev instance"), never text prefixes of commands. Some things ask
 * in every mode and never offer a grant: instance writes on a production instance, the instance and credentials
 * through the shell, network requests beyond the instance and this machine, writes or deletes outside the project,
 * stopping programs, installs, and anything the gate can't read. `rpf push` stays refused (the push dialog).
 */

/** The modes, least to most permissive. */
export type ApprovalMode = 'ask' | 'workspace' | 'full';

/** The default for new chats: work inside the project runs. */
export const DEFAULT_APPROVAL_MODE: ApprovalMode = 'workspace';

/** Each mode's name and the one line the composer's menu shows. */
export const APPROVAL_MODES: { id: ApprovalMode; label: string; line: string }[] = [
    {
        id: 'ask',
        label: 'Ask',
        line: 'Reads and file edits run; commands, removals and workspace changes ask first (once per chat).',
    },
    {
        id: 'workspace',
        label: 'Workspace',
        line: 'Work inside this project runs; reading elsewhere, other programs and instance writes ask once per chat.',
    },
    {
        id: 'full',
        label: 'Full access',
        line: 'Also deletes, reads outside the project, other programs and dev-instance writes, without asking.',
    },
];

/** One "Allow for this chat" grant. */
export interface ChatGrant {
    /** The rule it allows (`shell:edit`, `shell:program:magick`, `tool:create_page`, …). */
    key: string;
    /** When it was given. */
    at: string;
}

/** The words of the shell rules' grants. */
const SHELL_GRANTS: Record<string, string> = {
    'shell:edit': 'File changes inside this project (shell)',
    'shell:delete': 'Deleting files inside this project',
    'shell:build': 'Running this project’s scripts and build tools',
    'shell:outside-read': 'Reading files outside this project',
    'shell:machine': 'Looking at other programs on this machine',
    'shell:local-web': 'Web requests to this machine (localhost)',
    'files:delete': 'Deleting folders inside this project',
};

/**
 * A grant's words for the "Allowed in this chat" list.
 * @param key the grant's key
 * @returns the label
 */
export function grantLabel(key: string): string {
    if (SHELL_GRANTS[key]) return SHELL_GRANTS[key]!;
    if (key.startsWith('shell:program:'))
        return `Running ${key.slice('shell:program:'.length)} on this project’s files`;
    const tool = /^tool:([a-z0-9_]+)$/.exec(key);
    if (tool) return `${tool[1]!.replace(/_/g, ' ')} (rpf tool)`;
    return key;
}

/**
 * The mode's entry.
 * @param mode the mode (unknown values read as the default)
 */
export function modeInfo(mode: string | undefined): { id: ApprovalMode; label: string; line: string } {
    return APPROVAL_MODES.find((m) => m.id === mode) ?? APPROVAL_MODES.find((m) => m.id === DEFAULT_APPROVAL_MODE)!;
}

/**
 * An approval request's reason as the stream carries it: `[grant=<key>] <kind>: <text>` when "Allow for this chat" is
 * offered, `<kind>: <text>` when the card only offers Approve and Decline.
 * @param kind the rule's kind (`command`, `instance`, `workspace`, …)
 * @param text what the card says
 * @param grant the grant "Allow for this chat" would give ('' or undefined: none offered)
 */
export function encodeReason(kind: string, text: string, grant?: string): string {
    return `${grant ? `[grant=${grant}] ` : ''}${kind}: ${text}`;
}

/**
 * Reads a reason written by encodeReason (older reasons have no grant part).
 * @param raw the reason
 * @returns its kind, its text and the grant offered ('' for none)
 */
export function parseReason(raw: string | undefined): { kind: string; text: string; grant: string } {
    const s = String(raw || '');
    const g = /^\[grant=([^\]]+)\]\s*/.exec(s);
    const rest = g ? s.slice(g[0].length) : s;
    const k = /^([a-z-]+):\s*/.exec(rest);
    return { kind: k?.[1] || '', text: (k ? rest.slice(k[0].length) : rest).trim(), grant: g?.[1] || '' };
}
