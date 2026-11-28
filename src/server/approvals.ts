import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from './paths.ts';
import type { ForgeUIMessage } from './store.ts';

/**
 * Tool approval signatures across restarts.
 *
 * The AI SDK signs every approval request it issues (`experimental_toolApprovalSecret`) and refuses an approval whose
 * signature doesn't verify. A key generated per process made every approval pending at a restart fail with a raw
 * "invalid signature" error. The key now persists in the rpf home (owner-only, like the run key), so a pending
 * approval survives a restart, as the reference app keeps resumable requests pending across one. When a signature
 * still doesn't verify (the key file was removed or replaced), the run is not started: the request is issued again
 * under the current key and the user answers it once more.
 */

/** The file holding the approval key (64 hex chars), next to forge-server.json. */
export function approvalKeyFile(home: string): string {
    return join(home, 'forge-approval-key.json');
}

/**
 * Reads the persisted approval key, creating it (mode 0600) on first use or when the file is unreadable.
 * @param home the rpf home
 * @returns the hex secret
 */
export function loadApprovalSecret(home: string): string {
    const file = approvalKeyFile(home);
    try {
        if (existsSync(file)) {
            const key = String(JSON.parse(readFileSync(file, 'utf8'))?.key || '');
            if (/^[0-9a-f]{64}$/.test(key)) return key;
        }
    } catch {
        // A damaged file: replace it below. Pending approvals signed with the old key are re-issued on answer.
    }
    const key = randomBytes(32).toString('hex');
    writeJson(file, { format: 1, key });
    return key;
}

/**
 * Deterministic JSON with sorted keys: the AI SDK's canonical form, which its input digest hashes.
 * @param value any JSON value
 */
function canonicalJSON(value: unknown): string {
    if (value === null || value === undefined || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJSON(v))).join(',')}]`;
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${canonicalJSON(obj[k])}`)
        .join(',')}}`;
}

/** The HMAC payload exactly as the AI SDK builds it (v1 format), so its own verification accepts our signatures. */
function payload(approvalId: string, toolCallId: string, toolName: string, input: unknown): string {
    const digest = createHash('sha256').update(canonicalJSON(input)).digest('base64url');
    return JSON.stringify(['ai-sdk-tool-approval-v1', approvalId, toolCallId, toolName, digest]);
}

export interface ApprovalFields {
    approvalId: string;
    toolCallId: string;
    toolName: string;
    input: unknown;
}

/**
 * Signs an approval request the way the AI SDK does.
 * @returns the base64url HMAC-SHA256 signature
 */
export function signApproval(secret: string, f: ApprovalFields): string {
    return createHmac('sha256', secret)
        .update(payload(f.approvalId, f.toolCallId, f.toolName, f.input))
        .digest('base64url');
}

/**
 * Checks an approval signature (constant time).
 * @returns true when `signature` was made with `secret` over these fields
 */
export function verifyApproval(secret: string, signature: string, f: ApprovalFields): boolean {
    const want = Buffer.from(signApproval(secret, f));
    const got = Buffer.from(String(signature || ''));
    return want.length === got.length && timingSafeEqual(want, got);
}

/** The tool name of a UI tool part ("tool-shell" → "shell"; dynamic tools carry `toolName`). */
function partToolName(part: any): string {
    return part.type === 'dynamic-tool' ? String(part.toolName || '') : String(part.type).slice('tool-'.length);
}

/**
 * Finds answered approvals in the newest assistant message whose signature no longer verifies (signed by a key this
 * server doesn't have) and issues them again: a fresh signature under the current key, back to `approval-requested`
 * with the answer cleared. The request itself comes from the stored chat, which only the server writes, so this
 * never turns a browser-supplied request into an approved one.
 * @param secret the current approval key
 * @param last the chat's newest message (changed in place)
 * @returns how many approvals were re-issued (0 = every answered approval verifies)
 */
export function reissueExpiredApprovals(secret: string, last: ForgeUIMessage | undefined): number {
    if (!last || last.role !== 'assistant') return 0;
    let n = 0;
    for (const part of last.parts as any[]) {
        if (part.state !== 'approval-responded' || !part.approval?.signature) continue;
        const fields: ApprovalFields = {
            approvalId: String(part.approval.id),
            toolCallId: String(part.toolCallId),
            toolName: partToolName(part),
            input: part.input,
        };
        if (verifyApproval(secret, part.approval.signature, fields)) continue;
        const { approved: _a, reason: _r, ...request } = part.approval;
        part.state = 'approval-requested';
        part.approval = { ...request, signature: signApproval(secret, fields) };
        n++;
    }
    return n;
}
