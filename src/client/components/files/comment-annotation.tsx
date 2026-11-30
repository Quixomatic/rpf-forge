import * as React from 'react';
import { MessageCircleIcon, Trash2Icon } from 'lucide-react';
import { Button } from '#src/client/components/ui/button';
import { Textarea } from '#src/client/components/ui/form';

/**
 * A line comment under the lines it's about (the reference app's diff comment annotation). A draft is a textarea with
 * Cancel and Comment (Ctrl/Cmd+Enter sends, Escape cancels); a sent comment shows its text with the primary rule on the
 * left and a delete button on hover. Both stop pointer events from reaching the code view, so clicking into the comment
 * doesn't move the editor's caret.
 */
export function CommentAnnotation({
    kind,
    rangeLabel,
    text,
    onCancel,
    onComment,
    onDelete,
}: {
    kind: 'draft' | 'comment';
    /** "L4" or "L4 to L9". */
    rangeLabel: string;
    text: string;
    onCancel: () => void;
    onComment: (text: string) => void;
    onDelete?: () => void;
}) {
    const [draft, setDraft] = React.useState('');
    const ref = React.useRef<HTMLTextAreaElement>(null);
    // Focus after the code view has laid the annotation out, without scrolling the file.
    React.useLayoutEffect(() => {
        if (kind !== 'draft') return;
        const frame = requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
        return () => cancelAnimationFrame(frame);
    }, [kind]);

    if (kind === 'comment')
        return (
            <div
                data-comment-annotation
                contentEditable={false}
                onPointerDown={(e) => e.stopPropagation()}
                className="group/comment flex min-w-0 items-start gap-2.5 border-s-2 border-primary/55 bg-primary/[0.045] px-3 py-2.5 font-sans text-foreground"
            >
                <MessageCircleIcon className="size-3.5 h-5 shrink-0 text-primary/70" aria-hidden="true" />
                <p className="min-w-0 flex-1 text-sm leading-5 whitespace-pre-wrap">{text}</p>
                {onDelete && (
                    <span className="-my-1 -mr-1 flex shrink-0 opacity-0 transition-opacity group-hover/comment:opacity-100 focus-within:opacity-100">
                        <Button variant="ghost-muted" size="icon-xs" aria-label="Delete comment" onClick={onDelete}>
                            <Trash2Icon className="size-3" />
                        </Button>
                    </span>
                )}
            </div>
        );

    const trimmed = draft.trim();
    return (
        <div
            data-comment-annotation
            contentEditable={false}
            onPointerDown={(e) => e.stopPropagation()}
            className="px-3 py-2 font-sans text-foreground caret-foreground"
        >
            <Textarea
                ref={ref}
                value={draft}
                placeholder="Add a comment…"
                aria-label={`Comment on lines ${rangeLabel}`}
                className="text-sm"
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                    // Composition keys belong to the IME; claiming them keeps Escape from closing panels.
                    if (e.nativeEvent.isComposing) {
                        e.stopPropagation();
                        return;
                    }
                    if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        onCancel();
                    }
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && trimmed) {
                        e.preventDefault();
                        onComment(trimmed);
                    }
                }}
            />
            <div className="mt-1.5 flex flex-wrap items-center gap-1">
                <span className="mr-auto text-[10px] text-muted-foreground/70">⌘/Ctrl Enter to send</span>
                <Button variant="ghost-muted" size="xs" onClick={onCancel}>
                    Cancel
                </Button>
                <Button size="xs" disabled={!trimmed} onClick={() => onComment(trimmed)}>
                    Comment
                </Button>
            </div>
        </div>
    );
}
