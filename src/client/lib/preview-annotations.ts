import { useSyncExternalStore } from 'react';
import type { AttachmentMeta } from '../../shared/attachments';
import {
    withAnnotations,
    type Annotation,
    type AnnotationShotNote,
} from '../../../../forge-core/src/annotations/annotation.ts';

/**
 * Preview annotations waiting in the composer for the next message (T3's composer draft `previewAnnotations`, the
 * way review-comments.ts keeps file comments): the Preview tab adds one per pick, the composer shows each as a chip
 * and, on send, writes them into the message (a marker each after the text, one `<forge_context>` envelope entry
 * each at the end) and sends their screenshots as image attachments. Kept per project.
 */

/** One annotation in the composer. */
export interface PendingAnnotation {
    annotation: Annotation;
    /** capturing: the screenshot is being taken (send waits); ready: done, with or without one. */
    status: 'capturing' | 'ready';
    /** The screenshot as a stored chat attachment (the model's 1024 px copy). */
    attachment?: AttachmentMeta;
    /** Where the screenshot is saved in the workspace. */
    shotPath?: string;
    /** Why there is no screenshot (shown in the chip's tooltip). */
    shotError?: string;
}

const byProject = new Map<string, PendingAnnotation[]>();
const listeners = new Set<() => void>();
const EMPTY: PendingAnnotation[] = [];

/** Notifies subscribers. */
function emit(): void {
    for (const l of listeners) l();
}

/**
 * Adds an annotation, or replaces the one with the same id (its screenshot arrived).
 * @param projectId the project
 * @param entry the annotation and its state
 */
export function putAnnotation(projectId: string, entry: PendingAnnotation): void {
    const list = byProject.get(projectId) || [];
    const i = list.findIndex((e) => e.annotation.id === entry.annotation.id);
    byProject.set(projectId, i < 0 ? [...list, entry] : list.map((e, j) => (j === i ? entry : e)));
    emit();
}

/**
 * Removes one annotation (its chip's ×).
 * @param projectId the project
 * @param id the annotation id
 */
export function removeAnnotation(projectId: string, id: string): void {
    const list = byProject.get(projectId);
    if (!list?.some((e) => e.annotation.id === id)) return;
    byProject.set(
        projectId,
        list.filter((e) => e.annotation.id !== id)
    );
    emit();
}

/**
 * Takes every annotation of a project (they're being sent) and clears the list.
 * @param projectId the project
 * @returns the annotations, oldest first
 */
export function takeAnnotations(projectId: string): PendingAnnotation[] {
    const list = byProject.get(projectId) || EMPTY;
    if (list.length) {
        byProject.delete(projectId);
        emit();
    }
    return list;
}

/** The project's waiting annotations (re-renders on change). */
export function useAnnotations(projectId: string | undefined): PendingAnnotation[] {
    return useSyncExternalStore(
        (l) => {
            listeners.add(l);
            return () => listeners.delete(l);
        },
        () => (projectId ? byProject.get(projectId) || EMPTY : EMPTY)
    );
}

/** Whether any annotation of the list still waits for its screenshot. */
export const capturing = (list: PendingAnnotation[]) => list.some((e) => e.status === 'capturing');

/**
 * The message text with the annotations written in (forge-core withAnnotations): what the screenshot line says
 * comes from each one's attachment and saved path.
 * @param text the text (after review comments)
 * @param list the annotations being sent
 */
export function withPendingAnnotations(text: string, list: PendingAnnotation[]): string {
    return withAnnotations(
        text,
        list.map((e) => {
            const shot: AnnotationShotNote = {};
            if (e.attachment) shot.attachment = e.attachment.name;
            if (e.shotPath) shot.path = e.shotPath;
            return { annotation: e.annotation, shot };
        })
    );
}

/** The file parts of the annotations' screenshots (the composer sends them with its own attachments). */
export function annotationFileParts(list: PendingAnnotation[]) {
    return list.flatMap((e) =>
        e.attachment
            ? [
                  {
                      type: 'file' as const,
                      mediaType: e.attachment.mimeType,
                      filename: e.attachment.name,
                      url: `forge-attachment:${e.attachment.id}`,
                  },
              ]
            : []
    );
}

type Sender = (alternate?: boolean) => boolean;
let sender: Sender | null = null;

/**
 * Registers the composer on screen as the one an annotation's Send goes through (T3 onSendAnnotation). Returns the
 * unregister.
 * @param fn sends the composer's message now (with the waiting annotations); false when it can't
 */
export function setAnnotationSender(fn: Sender): () => void {
    sender = fn;
    return () => {
        if (sender === fn) sender = null;
    };
}

/**
 * Sends the composer's message now (the annotation editor's Send). While a turn runs, the composer's follow-up
 * rule decides between steering and queueing, as for any message.
 * @returns false when no composer is on screen
 */
export function sendWithAnnotations(): boolean {
    return sender ? sender() : false;
}

/** Whether a composer is on screen to send through (the page's editor offers Send only then). */
export function canSendAnnotations(): boolean {
    return !!sender;
}
