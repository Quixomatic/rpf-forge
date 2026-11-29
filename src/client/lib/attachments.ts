import * as React from 'react';
import { csrfToken } from './utils';
import {
    ATTACHMENT_SCHEME,
    MAX_ATTACHMENTS,
    MAX_FILE_BYTES,
    MAX_IMAGE_BYTES,
    attachmentIdOf,
    attachmentLimitError,
    isSupportedImage,
    type AttachmentMeta,
} from '../../shared/attachments';

/**
 * The composer's attachments (T3's useComposerAttachmentIntake, reduced to what Forge needs): files are checked
 * against T3's limits synchronously (so a burst of pastes sees each other), then uploaded to the project's attachment
 * store at once; the message carries only their ids. Images get an object-URL preview while they upload.
 */

/** One attachment in the composer. */
export interface ComposerAttachment {
    /** Local key (stable across the upload). */
    key: string;
    type: 'image' | 'file';
    name: string;
    mimeType: string;
    sizeBytes: number;
    /** An object URL for image tiles (revoked on remove). */
    previewUrl?: string;
    status: 'uploading' | 'ready' | 'failed';
    /** The store's id once uploaded. */
    id?: string;
    error?: string;
    source?: 'pasted-text';
}

/** The file part a user message carries for a stored attachment (never bytes). */
export interface AttachmentFilePart {
    type: 'file';
    mediaType: string;
    filename: string;
    url: string;
}

/** The URL of a stored attachment's bytes (images inline, files as downloads). */
export function attachmentUrl(projectId: string, id: string): string {
    return `/api/attachments/${encodeURIComponent(projectId)}/${encodeURIComponent(id)}`;
}

/** The store id of a message's file part, or null for anything that isn't a stored attachment. */
export function partAttachmentId(part: { url?: string }): string | null {
    return attachmentIdOf(part.url);
}

/**
 * Uploads one file to the project's attachment store.
 * @returns the stored attachment
 * @throws with the server's message (T3's wording) on a refusal
 */
export async function uploadAttachment(projectId: string, file: File, source?: 'pasted-text'): Promise<AttachmentMeta> {
    const r = await fetch(`/api/attachments/${encodeURIComponent(projectId)}`, {
        method: 'POST',
        headers: {
            'x-forge-token': csrfToken(),
            'content-type': file.type || 'application/octet-stream',
            'x-forge-name': encodeURIComponent(file.name || 'file'),
            ...(source ? { 'x-forge-source': source } : {}),
        },
        body: file,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.message || `Upload failed (${r.status})`);
    return j as AttachmentMeta;
}

let seq = 0;

/**
 * The composer's attachment list with intake (limits, upload), removal and the parts for the message.
 * @param projectId the project (no project: attachments are off)
 */
export function useComposerAttachments(projectId: string | undefined) {
    const [list, setList] = React.useState<ComposerAttachment[]>([]);
    const [error, setError] = React.useState<string | null>(null);
    // Reads before React commits (two pastes in a row must see each other's reserved slots).
    const current = React.useRef(list);
    current.current = list;

    /** Replaces one attachment by key. */
    const patch = (key: string, p: Partial<ComposerAttachment>) =>
        setList((l) => {
            const next = l.map((a) => (a.key === key ? { ...a, ...p } : a));
            current.current = next;
            return next;
        });

    /**
     * Takes files in (T3's addComposerAttachments): validates each against the limits, reserves its slot, and
     * uploads it. Refusals set the error line; accepted files appear at once.
     * @returns true when at least one was accepted
     */
    const add = (files: File[], source?: 'pasted-text'): boolean => {
        if (!projectId || !files.length) return false;
        let count = current.current.length;
        let refusal: string | null = null;
        const accepted: ComposerAttachment[] = [];
        for (const file of files) {
            const image = isSupportedImage(file.type);
            if (count >= MAX_ATTACHMENTS) {
                refusal = `You can attach up to ${MAX_ATTACHMENTS} files per message.`;
                continue;
            }
            if (/^image\//i.test(file.type) && !image) {
                refusal = `'${file.name}' is not a supported image type. Attach GIF, JPEG, PNG, or WebP images.`;
                continue;
            }
            if (file.size <= 0) {
                refusal = `'${file.name}' is empty or could not be read.`;
                continue;
            }
            if (file.size > (image ? MAX_IMAGE_BYTES : MAX_FILE_BYTES)) {
                refusal = `'${file.name}' is too large to attach (${image ? 'images up to 10 MB' : 'files up to 50 MB'}).`;
                continue;
            }
            const next: ComposerAttachment = {
                key: `a${Date.now()}-${++seq}`,
                type: image ? 'image' : 'file',
                name: file.name || (image ? 'image.png' : 'file'),
                mimeType: file.type || 'application/octet-stream',
                sizeBytes: file.size,
                status: 'uploading',
                ...(image ? { previewUrl: URL.createObjectURL(file) } : {}),
                ...(source ? { source } : {}),
            };
            const total = attachmentLimitError([...current.current, ...accepted, next]);
            if (total) {
                refusal = total;
                if (next.previewUrl) URL.revokeObjectURL(next.previewUrl);
                continue;
            }
            accepted.push(next);
            count++;
            uploadAttachment(projectId, file, source).then(
                (meta) => patch(next.key, { status: 'ready', id: meta.id, name: meta.name }),
                (e) => patch(next.key, { status: 'failed', error: String((e as Error).message || e) })
            );
        }
        setError(refusal);
        if (accepted.length)
            setList((l) => {
                const next = [...l, ...accepted];
                current.current = next;
                return next;
            });
        return accepted.length > 0;
    };

    /** Removes one (and frees its preview URL). The stored file stays: earlier messages may still show it. */
    const remove = (key: string) =>
        setList((l) => {
            const gone = l.find((a) => a.key === key);
            if (gone?.previewUrl) URL.revokeObjectURL(gone.previewUrl);
            const next = l.filter((a) => a.key !== key);
            current.current = next;
            return next;
        });

    /** Takes the uploaded attachments as message parts and clears the list (a send). */
    const take = (): AttachmentFilePart[] => {
        const parts = current.current
            .filter((a) => a.status === 'ready' && a.id)
            .map((a) => ({
                type: 'file' as const,
                mediaType: a.mimeType,
                filename: a.name,
                url: `${ATTACHMENT_SCHEME}${a.id}`,
            }));
        for (const a of current.current) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
        current.current = [];
        setList([]);
        setError(null);
        return parts;
    };

    return {
        list,
        error,
        add,
        remove,
        take,
        /** Some file is still uploading (send waits). */
        uploading: list.some((a) => a.status === 'uploading'),
        /** Uploaded attachments ready to send. */
        ready: list.filter((a) => a.status === 'ready').length,
        clearError: () => setError(null),
    };
}
