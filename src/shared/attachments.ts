/**
 * Chat attachment rules shared by the composer and the server: T3's limits (packages/contracts/src/chatAttachment.ts
 * and packages/client-runtime/src/textPaste.ts), the attachment URL a user message's file part carries, and the line
 * the model reads for each attachment (T3's attachmentPrompt.ts). Pure: no Node or DOM APIs.
 */

/** Characters of text one message may carry (T3 PROVIDER_SEND_TURN_MAX_INPUT_CHARS). */
export const MAX_INPUT_CHARS = 120_000;
/** Attachments per message (T3 PROVIDER_SEND_TURN_MAX_ATTACHMENTS). */
export const MAX_ATTACHMENTS = 100;
/** One image (T3 PROVIDER_SEND_TURN_MAX_IMAGE_BYTES). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** All images of one message (T3 PROVIDER_SEND_TURN_MAX_TOTAL_IMAGE_BYTES). */
export const MAX_TOTAL_IMAGE_BYTES = 80 * 1024 * 1024;
/** One non-image file (T3 PROVIDER_SEND_TURN_MAX_FILE_BYTES). */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Image types sent to models as images (T3 PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES). */
export const SUPPORTED_IMAGE_TYPES = ['image/gif', 'image/jpeg', 'image/png', 'image/webp'] as const;
/** A paste this large (bytes or characters) becomes a pasted-text.txt attachment (T3 PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES). */
export const PASTED_TEXT_THRESHOLD = 32 * 1024;

/** The scheme of a stored attachment in a user message's file part: `forge-attachment:<id>`. */
export const ATTACHMENT_SCHEME = 'forge-attachment:';
/** Attachment ids: `att-` and a uuid. */
export const ATTACHMENT_ID = /^att-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What the store keeps about one attachment (T3's ChatAttachment, by id: never bytes). */
export interface AttachmentMeta {
    id: string;
    /** 'image' for supported image types, else 'file' (T3's two kinds). */
    type: 'image' | 'file';
    name: string;
    mimeType: string;
    sizeBytes: number;
    /** A long paste folded into a .txt (T3's pasted-text source). */
    source?: 'pasted-text';
    createdAt: string;
}

/** Whether a type is sent to models as an image. */
export function isSupportedImage(mimeType: string): boolean {
    return (SUPPORTED_IMAGE_TYPES as readonly string[]).includes(String(mimeType).toLowerCase());
}

/** The id in an attachment URL, or null. */
export function attachmentIdOf(url: unknown): string | null {
    const s = String(url || '');
    if (!s.startsWith(ATTACHMENT_SCHEME)) return null;
    const id = s.slice(ATTACHMENT_SCHEME.length);
    return ATTACHMENT_ID.test(id) ? id : null;
}

/**
 * T3's limit error for a set of attachments (getProviderAttachmentLimitError), or undefined when they fit.
 * @param list the attachments (type, mime, size)
 */
export function attachmentLimitError(
    list: Pick<AttachmentMeta, 'type' | 'mimeType' | 'sizeBytes'>[]
): string | undefined {
    if (list.length > MAX_ATTACHMENTS) return `You can attach up to ${MAX_ATTACHMENTS} files per message.`;
    const images = list.reduce((t, a) => t + (a.type === 'image' || isSupportedImage(a.mimeType) ? a.sizeBytes : 0), 0);
    if (images > MAX_TOTAL_IMAGE_BYTES)
        return 'Images can total up to 80 MiB per message. Use smaller images or send fewer at once.';
    return undefined;
}

/**
 * Whether a paste folds into an attachment (T3 pastedTextDisposition): 32 KiB or more (characters or UTF-8 bytes), or
 * more than the message can hold.
 * @param text the pasted text
 * @param wouldExceed the paste would push the message past MAX_INPUT_CHARS
 */
export function foldsPaste(text: string, wouldExceed = false): boolean {
    if (!text.length) return false;
    return (
        wouldExceed ||
        text.length >= PASTED_TEXT_THRESHOLD ||
        new TextEncoder().encode(text).byteLength >= PASTED_TEXT_THRESHOLD
    );
}

/** The next free pasted-text file name (T3 nextPastedTextFileName): pasted-text.txt, pasted-text-2.txt… */
export function nextPastedTextName(existing: string[]): string {
    const names = new Set(existing.map((n) => n.toLowerCase()));
    if (!names.has('pasted-text.txt')) return 'pasted-text.txt';
    for (let n = 2; ; n++) if (!names.has(`pasted-text-${n}.txt`)) return `pasted-text-${n}.txt`;
}

/**
 * The line the model reads for an attachment (T3 providerMessageTextWithAttachmentPaths): where it is saved, so the
 * agent can read it (or keep it as a reference with ref_add) instead of guessing.
 * @param a the attachment
 * @param path its saved path ('' when it can't be resolved)
 */
export function attachmentLine(a: Pick<AttachmentMeta, 'id' | 'type' | 'name'>, path: string): string {
    return path
        ? `[Attached ${a.type} "${a.name}" is saved at: ${path}]`
        : `[Attached ${a.type} "${a.name}" is unavailable: could not resolve a saved path for attachment '${a.id}'.]`;
}

/** Bytes as T3 shows them ("1.2 MB"). */
export function formatBytes(n: number): string {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
