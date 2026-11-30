import * as React from 'react';
import { ArrowUpIcon, PaperclipIcon, PencilIcon, XIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/primitives';
import type { QueuedMessage } from '@/lib/follow-ups';
import { PromptText } from './prompt-editor';

/**
 * The queued follow-ups above the composer (the reference app's QueuedRunsControl): right-aligned dashed bubbles in
 * send order, each with Send now, Edit (into the composer) and Remove. More than three show two and a
 * "Show all N queued" toggle.
 */
export function QueuedMessages({
    items,
    running,
    canSteer,
    editingId,
    onSendNow,
    onEdit,
    onCancelEdit,
    onRemove,
}: {
    items: QueuedMessage[];
    running: boolean;
    canSteer: boolean;
    /** The message being edited in the composer, if any. */
    editingId: string | null;
    onSendNow: (m: QueuedMessage) => void;
    onEdit: (m: QueuedMessage) => void;
    onCancelEdit: () => void;
    onRemove: (m: QueuedMessage) => void;
}) {
    const [all, setAll] = React.useState(false);
    if (!items.length) return null;
    const shown = items.length > 3 && !all ? items.slice(0, 2) : items;
    // The reference app's "Send now" tooltip by state; a turn Forge can't steer takes the message first instead.
    const sendTip = !running
        ? 'Start a turn with this message'
        : canSteer
          ? 'Send into the current turn'
          : 'Send this first when the current turn ends';
    return (
        <section aria-label="Queued messages" className="mb-2 flex flex-col items-end gap-1.5 px-1">
            {shown.map((m, i) => {
                const editing = editingId === m.id;
                return (
                    <div key={m.id} className="group/queued flex max-w-[80%] items-start gap-1.5">
                        <div className="flex shrink-0 items-center gap-0.5 pt-1 opacity-70 group-hover/queued:opacity-100 focus-within:opacity-100">
                            {editing ? (
                                <>
                                    <span className="px-1 text-xs text-muted-foreground">Editing in the composer</span>
                                    <button
                                        type="button"
                                        onClick={onCancelEdit}
                                        className="h-6 cursor-pointer rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                                    >
                                        Cancel
                                    </button>
                                </>
                            ) : (
                                <>
                                    <Tip label={i === 0 ? `${sendTip} (${shortcut()})` : sendTip}>
                                        <button
                                            type="button"
                                            aria-label="Send now"
                                            onClick={() => onSendNow(m)}
                                            className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                                        >
                                            <ArrowUpIcon className="size-3.5" />
                                        </button>
                                    </Tip>
                                    <Tip label="Edit in the composer">
                                        <button
                                            type="button"
                                            aria-label="Edit queued message"
                                            onClick={() => onEdit(m)}
                                            className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                                        >
                                            <PencilIcon className="size-3.5" />
                                        </button>
                                    </Tip>
                                    <Tip label="Remove from queue">
                                        <button
                                            type="button"
                                            aria-label="Remove queued message"
                                            onClick={() => onRemove(m)}
                                            className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                                        >
                                            <XIcon className="size-3.5" />
                                        </button>
                                    </Tip>
                                </>
                            )}
                        </div>
                        <Tip label={`Queued ${new Date(m.at).toLocaleTimeString()}`}>
                            <div
                                data-queued-message
                                className={cn(
                                    'min-w-0 rounded-2xl border border-dashed border-border px-3 py-1.5 text-sm whitespace-pre-wrap break-words text-foreground',
                                    editing && 'border-primary/60'
                                )}
                            >
                                {/* Annotation and file-comment chips instead of their raw blocks, as in the timeline. */}
                                <PromptText text={m.text} />
                                {m.files.length > 0 && (
                                    <span className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
                                        <PaperclipIcon className="size-3" />
                                        {m.files.length} attachment{m.files.length === 1 ? '' : 's'}
                                    </span>
                                )}
                            </div>
                        </Tip>
                    </div>
                );
            })}
            {items.length > 3 && (
                <button
                    type="button"
                    onClick={() => setAll(!all)}
                    className="cursor-pointer px-1 text-xs text-muted-foreground hover:text-foreground"
                >
                    {all ? 'Show fewer' : `Show all ${items.length} queued`}
                </button>
            )}
        </section>
    );
}

/** The "send the first queued message now" shortcut, as the tooltip names it. */
function shortcut(): string {
    return /Mac|iPhone|iPad/.test(navigator.platform) ? '⇧⌘↵' : 'Ctrl+Shift+Enter';
}
