import { useSyncExternalStore } from 'react';

/**
 * Line comments on files, waiting in the composer for the next message (the reference app's review comments). A
 * comment made in the File tab lands here as a chip; sending the message appends each comment to it as a
 * `<review_comment>` block (the attributes say which file and lines, the body is the comment, then the commented
 * lines in a code fence), so the agent sees exactly what was pointed at. Kept per project: the composer on screen is
 * the open project's chat.
 */

export interface ReviewComment {
    id: string;
    /** Root-relative path, forward slashes. */
    filePath: string;
    startLine: number;
    endLine: number;
    text: string;
    /** The commented lines as they were when the comment was made. */
    lines: string;
}

const byProject = new Map<string, ReviewComment[]>();
const listeners = new Set<() => void>();
const EMPTY: ReviewComment[] = [];

/** Notifies subscribers. */
function emit(): void {
    for (const l of listeners) l();
}

let sequence = 0;

/** A new comment id (unique within the page). */
export function nextReviewCommentId(): string {
    sequence += 1;
    return `file-comment-${Date.now()}-${sequence}`;
}

/**
 * Adds a comment, or replaces the one with the same id (an edit, or lines that moved).
 * @param projectId the project
 * @param comment the comment
 */
export function putReviewComment(projectId: string, comment: ReviewComment): void {
    const list = byProject.get(projectId) || [];
    const i = list.findIndex((c) => c.id === comment.id);
    byProject.set(projectId, i < 0 ? [...list, comment] : list.map((c, j) => (j === i ? comment : c)));
    emit();
}

/**
 * Removes one comment.
 * @param projectId the project
 * @param id the comment
 */
export function removeReviewComment(projectId: string, id: string): void {
    const list = byProject.get(projectId);
    if (!list?.some((c) => c.id === id)) return;
    byProject.set(
        projectId,
        list.filter((c) => c.id !== id)
    );
    emit();
}

/**
 * Takes every comment of a project (they're being sent) and clears the list.
 * @param projectId the project
 * @returns the comments, oldest first
 */
export function takeReviewComments(projectId: string): ReviewComment[] {
    const list = byProject.get(projectId) || EMPTY;
    if (list.length) {
        byProject.delete(projectId);
        emit();
    }
    return list;
}

/** The project's waiting comments (re-renders on change). */
export function useReviewComments(projectId: string | undefined): ReviewComment[] {
    return useSyncExternalStore(
        (l) => {
            listeners.add(l);
            return () => listeners.delete(l);
        },
        () => (projectId ? byProject.get(projectId) || EMPTY : EMPTY)
    );
}

type Inserter = (text: string) => boolean;
let inserter: Inserter | null = null;

/**
 * Registers the composer on screen as the target of "Add to chat" (the Files tree's menu). Returns the unregister.
 * @param fn appends text at the end of the composer's draft; returns false when it can't take input
 */
export function setComposerInserter(fn: Inserter): () => void {
    inserter = fn;
    return () => {
        if (inserter === fn) inserter = null;
    };
}

/**
 * Appends text to the composer's draft (with a leading space when the draft doesn't end in whitespace).
 * @param text the text, such as `@src/main.tsx `
 * @returns false when no composer is on screen
 */
export function insertIntoComposer(text: string): boolean {
    return inserter ? inserter(text) : false;
}

/** "L4" or "L4 to L9". */
export function commentRangeLabel(startLine: number, endLine: number): string {
    return startLine === endLine ? `L${startLine}` : `L${startLine} to L${endLine}`;
}

/** The code fence language for a path: its extension, else the dotfile name, else text. */
function fenceLanguage(path: string): string {
    const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
    const dot = name.lastIndexOf('.');
    if (dot > 0 && dot < name.length - 1) return name.slice(dot + 1);
    if (name.startsWith('.') && name.length > 1) return name.slice(1);
    return 'text';
}

/** Escapes a value for a double-quoted attribute. */
function attr(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * One comment as the block the agent reads. The fence is one backtick longer than any run inside the lines, so code
 * containing fences can't close it early.
 * @param c the comment
 */
export function formatReviewComment(c: ReviewComment): string {
    const longest = Math.max(0, ...Array.from(c.lines.matchAll(/`+/g), (m) => m[0].length));
    const fence = '`'.repeat(Math.max(3, longest + 1));
    return [
        `<review_comment sectionId="${attr(`file:${c.filePath}`)}" sectionTitle="File comment" filePath="${attr(
            c.filePath
        )}" startIndex="${c.startLine - 1}" endIndex="${c.endLine - 1}" rangeLabel="${attr(
            commentRangeLabel(c.startLine, c.endLine)
        )}">`,
        c.text.trim(),
        `${fence}${fenceLanguage(c.filePath)}`,
        c.lines.trimEnd(),
        fence,
        '</review_comment>',
    ].join('\n');
}

/**
 * The message text with the comments appended after it.
 * @param text what the user typed (may be empty when only comments are sent)
 * @param comments the comments being sent
 */
export function withReviewComments(text: string, comments: ReviewComment[]): string {
    if (!comments.length) return text;
    return [text.trim(), ...comments.map(formatReviewComment)].filter(Boolean).join('\n\n');
}
