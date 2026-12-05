import * as React from 'react';
import { useMutation } from '@tanstack/react-query';
import { MousePointerClickIcon, SquareDashedMousePointerIcon, XIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { attachmentUrl } from '@/lib/attachments';
import {
    putAnnotation,
    sendWithAnnotations,
    canSendAnnotations,
    type PendingAnnotation,
} from '@/lib/preview-annotations';
import { annotationLabel, normalizeAnnotation } from '@quixomatic/rpf-core/annotations/annotation.ts';
import { ANNOTATE_MESSAGE, acceptAnnotateMessage, annotateNonce } from '@quixomatic/rpf-core/annotations/channel.ts';
import { Tip } from './ui/primitives';

/**
 * Preview annotation in Forge (.plans/forge-portal-builder.md §7.6, B8; T3's PreviewView pick flow): the Preview
 * tab's "Point at it" button starts the dev page's annotation mode (dev-host runtime/annotate.ts) by message; the
 * page sends back what the user picked and wrote. The annotation goes into the composer at once as a chip while the
 * server saves it and crops its screenshot; Send (Ctrl/Cmd+Enter in the page's editor) sends the composer's message
 * once the screenshot is in. The iframe is another origin, so messages are the only way in or out.
 *
 * Each "Point at it" is a session with its own nonce (rpf-core annotations/channel.ts): a message counts only while
 * the session is on, from the frame's own window, at the dev server's origin, with that nonce; the session ends with
 * the first submit, cancel or "mode off". In a component workspace the frame is the component stage, which relays
 * the session to its own iframe of the dev host (rpf-dev-host stage/relay.ts); nothing here differs.
 */

/**
 * Annotation mode for the Preview's frame.
 * @param projectId the project
 * @param frame the preview iframe
 * @param origin the dev server's origin ('' while there is no live preview)
 * @param generation changes when the frame reloads (the new page starts without the mode)
 * @returns whether the mode is on, and its toggle
 */
export function usePreviewAnnotate(
    projectId: string,
    frame: React.RefObject<HTMLIFrameElement | null>,
    origin: string,
    generation: number
): { active: boolean; toggle: () => void } {
    const trpc = useTRPC();
    const add = useMutation(trpc.annotations.add.mutationOptions());
    const [active, setActive] = React.useState(false);
    const addRef = React.useRef(add.mutateAsync);
    addRef.current = add.mutateAsync;
    // The running session's nonce (null: no session, nothing from the page is taken).
    const session = React.useRef<string | null>(null);

    React.useEffect(() => {
        if (!origin) return;
        /** Ends the session: later messages of it are ignored. */
        const end = () => {
            session.current = null;
            setActive(false);
        };
        const onMessage = (e: MessageEvent) => {
            const m = acceptAnnotateMessage(e, {
                origin,
                source: frame.current?.contentWindow || null,
                nonce: session.current,
            });
            if (!m) return;
            if (m.op === 'state') {
                if (m.active) setActive(true);
                else end();
            } else if (m.op === 'cancel') end();
            else if (m.op === 'submit') {
                end();
                // The page is untrusted: the annotation is checked and clamped before it goes anywhere.
                const annotation = normalizeAnnotation(m.annotation);
                if (!annotation) return;
                const pending: PendingAnnotation = { annotation, status: 'capturing' };
                putAnnotation(projectId, pending);
                const sendNow = m.submission === 'send';
                addRef
                    .current({ projectId, annotation: annotation as unknown as Record<string, unknown> })
                    .then((r) => {
                        putAnnotation(projectId, {
                            annotation: (normalizeAnnotation(r.annotation) ||
                                annotation) as PendingAnnotation['annotation'],
                            status: 'ready',
                            ...(r.attachment ? { attachment: r.attachment } : {}),
                            ...(r.shotPath ? { shotPath: r.shotPath } : {}),
                            ...(r.shotError ? { shotError: r.shotError } : {}),
                        });
                    })
                    .catch((err: unknown) => {
                        putAnnotation(projectId, {
                            ...pending,
                            status: 'ready',
                            shotError: String((err as Error)?.message || err),
                        });
                    })
                    .finally(() => {
                        if (sendNow) sendWithAnnotations();
                    });
            }
        };
        window.addEventListener('message', onMessage);
        return () => window.removeEventListener('message', onMessage);
    }, [origin, projectId, frame]);

    // A reloaded or replaced frame starts without the mode (and its session is over).
    React.useEffect(() => {
        session.current = null;
        setActive(false);
    }, [origin, generation]);

    const toggle = React.useCallback(() => {
        const win = frame.current?.contentWindow;
        if (!win || !origin) return;
        if (active && session.current) {
            win.postMessage({ type: ANNOTATE_MESSAGE, op: 'cancel', nonce: session.current }, origin);
            session.current = null;
            setActive(false);
            return;
        }
        const nonce = annotateNonce();
        session.current = nonce;
        win.postMessage({ type: ANNOTATE_MESSAGE, op: 'start', nonce, send: canSendAnnotations() }, origin);
        frame.current?.focus();
        setActive(true);
    }, [active, frame, origin]);

    return { active, toggle };
}

/**
 * The Preview toolbar's "Point at it" button (on while the page is in annotation mode).
 * @param props.active the mode is on
 * @param props.disabled no live preview
 * @param props.onClick toggles the mode
 */
export function AnnotateButton({
    active,
    disabled,
    onClick,
}: {
    active: boolean;
    disabled: boolean;
    onClick: () => void;
}) {
    return (
        <Tip
            label={
                active ? 'Stop pointing (Esc)' : 'Point at it: pick an element or drag a box, then say what to change'
            }
        >
            <button
                type="button"
                disabled={disabled}
                onClick={onClick}
                aria-pressed={active}
                aria-label="Point at it"
                data-forge-annotate=""
                className={cn(
                    'inline-flex size-6 items-center justify-center rounded-md text-icon-muted hover:bg-accent hover:text-foreground disabled:opacity-50',
                    active && 'bg-primary/15 text-primary hover:bg-primary/20 hover:text-primary'
                )}
            >
                <SquareDashedMousePointerIcon className="size-3.5" />
            </button>
        </Tip>
    );
}

/**
 * What an annotation chip's tooltip shows (T3 ComposerPreviewAnnotationDetails): the screenshot, then the page, the
 * comment and what was picked.
 * @param props.entry the annotation
 * @param props.projectId the project (the screenshot's URL)
 */
function AnnotationDetails({ entry, projectId }: { entry: PendingAnnotation; projectId: string }) {
    const a = entry.annotation;
    const names = [
        ...a.elements.map(
            (t) => t.element.portal?.placement?.name || t.element.portal?.placement?.component || t.element.tagName
        ),
        ...a.regions.map((_r, i) => `region ${i + 1}`),
    ];
    return (
        <span className="block w-72 overflow-hidden py-0.5">
            {entry.attachment ? (
                <img
                    src={attachmentUrl(projectId, entry.attachment.id)}
                    alt="Annotated preview crop"
                    className="mb-1.5 block max-h-40 w-full rounded-sm bg-muted object-contain"
                />
            ) : (
                <span className="mb-1.5 block rounded-sm bg-muted/60 px-2 py-1.5 text-muted-foreground">
                    {entry.status === 'capturing'
                        ? 'Taking the screenshot…'
                        : `Screenshot unavailable${entry.shotError ? `: ${entry.shotError}` : ''}`}
                </span>
            )}
            <span className="block truncate font-medium text-foreground">{a.pageTitle || a.pageUrl}</span>
            <span className="block text-muted-foreground">
                {a.route ? '/' + a.route : 'Home'} · {a.viewport.width}px {a.viewport.device}, {a.viewport.theme}
            </span>
            {a.comment.trim() && <span className="mt-1 block whitespace-pre-wrap text-foreground">{a.comment}</span>}
            {names.length > 0 && <span className="mt-1 block text-muted-foreground">{names.join(', ')}</span>}
        </span>
    );
}

/** The preview-annotation color of the chips (T3's chip accent for this kind; Forge's blue, apart from review violet). */
const CHIP = 'text-[oklch(0.6_0.17_250)]';

/**
 * An annotation waiting in the composer: the pointer icon and its label, the details in a tooltip, a spinner state
 * while the screenshot is taken, and a remove button on hover (the review-comment chip's shape).
 * @param props.entry the annotation
 * @param props.projectId the project
 * @param props.onRemove drops it from the next message
 */
export function AnnotationChip({
    entry,
    projectId,
    onRemove,
}: {
    entry: PendingAnnotation;
    projectId: string;
    onRemove: () => void;
}) {
    const label = annotationLabel(entry.annotation);
    return (
        <span className={cn('group/chip inline-flex max-w-full items-center gap-[0.2em] text-sm font-medium', CHIP)}>
            <Tip side="top" label={<AnnotationDetails entry={entry} projectId={projectId} />}>
                <span
                    className={cn(
                        'inline-flex min-w-0 items-center gap-[0.2em]',
                        entry.status === 'capturing' && 'animate-pulse'
                    )}
                    aria-label={`Preview annotation, ${label}`}
                    data-forge-annotation-chip={entry.annotation.id}
                >
                    <MousePointerClickIcon className="size-[1em] shrink-0" />
                    <span className="truncate">{label}</span>
                </span>
            </Tip>
            <button
                type="button"
                aria-label={`Remove ${label}`}
                onClick={onRemove}
                className="flex size-4 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-0 group-hover/chip:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100"
            >
                <XIcon className="size-3" />
            </button>
        </span>
    );
}

/**
 * An annotation in a sent message (the bubble): the composer chip's face, the record's text in its tooltip.
 * @param props.label the marker's label
 * @param props.payload the envelope entry (what the agent read), when the message has it
 */
export function SentAnnotationChip({ label, payload }: { label: string; payload: string | null }) {
    const lines = (payload || '').split('\n');
    const pick = (key: string) => lines.find((l) => l.startsWith(key + ': '))?.slice(key.length + 2);
    const components = lines
        .filter((l) => /^ {2}portal component: /.test(l))
        .map((l) => l.replace(/^ {2}portal component: /, ''));
    return (
        <Tip
            side="top"
            label={
                <span className="block max-w-80 space-y-1 py-0.5">
                    <span className="block truncate font-medium text-foreground">
                        {pick('page') || 'Preview annotation'}
                    </span>
                    {pick('route') && (
                        <span className="block text-muted-foreground">
                            {pick('route')} · {pick('viewport')}
                        </span>
                    )}
                    {pick('comment') && (
                        <span className="block whitespace-pre-wrap text-foreground">{pick('comment')}</span>
                    )}
                    {components.length > 0 && (
                        <span className="block text-muted-foreground">{components.join(', ')}</span>
                    )}
                    {pick('targets') && <span className="block text-muted-foreground">{pick('targets')}</span>}
                </span>
            }
        >
            <span
                className={cn(
                    'inline-flex max-w-full items-center gap-[0.2em] align-baseline leading-[normal] font-medium [&_svg]:size-[1em] [&_svg]:shrink-0',
                    CHIP
                )}
                aria-label={`Preview annotation, ${label}`}
            >
                <MousePointerClickIcon aria-hidden="true" />
                <span className="truncate">{label}</span>
            </span>
        </Tip>
    );
}
