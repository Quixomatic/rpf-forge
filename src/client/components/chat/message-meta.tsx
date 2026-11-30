import * as React from 'react';
import { CheckIcon, CopyIcon, PencilIcon } from 'lucide-react';
import { Button } from '#src/client/components/ui/button';
import { Tip } from '#src/client/components/ui/primitives';
import { cn, dayTime, longTime } from '@/lib/utils';

/**
 * The action bars under chat messages, as the reference timeline has them.
 * - User messages: the time, then "Edit from here" (Forge's rewind: undo from this turn on, fork, and put the
 *   message back in the composer) and Copy, revealed on hover or focus.
 * - Assistant replies: on the turn's final reply once the run is done, a status badge when the turn didn't complete,
 *   Copy, then the time, revealed on hover or focus. Touch screens always show them. When the reply is followed by
 *   tool rows of the same turn, the bar moves below them and stays visible.
 * The reference app's "Fork from this response" and "Reply to this response" have no Forge counterpart yet
 * (Forge forks only by rewinding to a user message, and has no response citations).
 */

/** How long the copy check stays before the button returns (the reference app's anchored-toast timeout). */
const COPIED_MS = 2000;

/**
 * Copy as a ghost-muted xs icon button with a tooltip; after copying, a primary check replaces the icon and the
 * button is disabled until it resets. A failure says so in the tooltip.
 * @param text what to copy
 * @param label the accessible name and tooltip ("Copy message")
 */
export function MessageCopyButton({ text, label = 'Copy message' }: { text: string; label?: string }) {
    const [state, setState] = React.useState<'idle' | 'copied' | 'failed'>('idle');
    React.useEffect(() => {
        if (state === 'idle') return;
        const t = setTimeout(() => setState('idle'), COPIED_MS);
        return () => clearTimeout(t);
    }, [state]);
    return (
        <Tip label={state === 'failed' ? 'Couldn’t copy to the clipboard' : label}>
            <Button
                aria-label={label}
                size="xs"
                variant="ghost-muted"
                disabled={state === 'copied'}
                // Disabled buttons fade by default; the check must stay at full strength.
                className="disabled:opacity-100"
                onClick={() =>
                    navigator.clipboard.writeText(text).then(
                        () => setState('copied'),
                        () => setState('failed')
                    )
                }
            >
                {state === 'copied' ? <CheckIcon className="size-3 text-primary" /> : <CopyIcon className="size-3" />}
            </Button>
        </Tip>
    );
}

/** The message time (day-aware) with the long form in a tooltip. */
export function MessageTime({ at }: { at?: string }) {
    if (!at) return null;
    return (
        <Tip label={longTime(at)}>
            <p
                tabIndex={0}
                className="rounded-sm text-xs text-muted-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
                {dayTime(at)}
            </p>
        </Tip>
    );
}

/** The reveal classes the reference bars share: hidden until the row is hovered or focused; always on touch. */
export const revealOnHover = (group: 'group' | 'assistant') =>
    cn(
        'transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100',
        group === 'group' ? 'opacity-0 group-hover:opacity-100' : 'opacity-0 group-hover/assistant:opacity-100'
    );

/**
 * The bar under a user message: time, then Edit from here and Copy.
 * @param onRevert rewinds to before the message and puts it back in the composer
 * @param busy a run is active (Edit from here is disabled, as the reference app disables it while working)
 */
export function UserMessageMeta({
    at,
    text,
    onRevert,
    busy,
}: {
    at?: string;
    text: string;
    onRevert?: () => void;
    busy?: boolean;
}) {
    return (
        <div
            className={cn(
                'flex w-full max-w-[80%] items-center justify-end pe-1 text-xs tabular-nums',
                revealOnHover('group')
            )}
        >
            <div className="flex shrink-0 items-center justify-end gap-x-2">
                <MessageTime at={at} />
                <div className="flex items-center gap-0.5">
                    {onRevert && (
                        <Tip label="Edit from here">
                            <Button
                                aria-label="Edit from here"
                                size="xs"
                                variant="ghost"
                                disabled={busy}
                                onClick={onRevert}
                            >
                                <PencilIcon className="size-3" />
                            </Button>
                        </Tip>
                    )}
                    {text && <MessageCopyButton text={text} />}
                </div>
            </div>
        </div>
    );
}

/**
 * The bar under a turn's final reply: a status badge when the turn didn't complete, Copy, then the time.
 * @param alwaysVisible true when the bar sits below the turn's trailing tool rows (no message row to hover)
 * @param status 'stopped' or 'failed' for a turn that didn't complete
 */
export function AssistantMessageMeta({
    at,
    text,
    status,
    alwaysVisible,
    className,
}: {
    at?: string;
    text: string;
    status?: 'stopped' | 'failed' | null;
    alwaysVisible?: boolean;
    className?: string;
}) {
    return (
        <div
            className={cn(
                'flex items-center gap-2 text-xs tabular-nums',
                alwaysVisible ? 'opacity-100' : revealOnHover('assistant'),
                className
            )}
        >
            {status && (
                <span className="rounded-full border border-border/70 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                    {status}
                </span>
            )}
            {text.trim() && <MessageCopyButton text={text} />}
            <MessageTime at={at} />
        </div>
    );
}
