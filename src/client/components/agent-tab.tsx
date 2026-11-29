import * as React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import {
    AppWindowIcon,
    EyeOffIcon,
    MousePointer2Icon,
    MousePointerClickIcon,
    PanelRightOpenIcon,
    XIcon,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { setUi } from '@/lib/ui-state';
import { pointerSchedule } from '@/lib/agent-pointer';
import { Empty } from './empty';
import { Button } from './ui/button';
import { Badge, Tip } from './ui/primitives';
import { Spinner } from './ui/activity';

/** Where the agent's pointer went, in the page's CSS pixels (server `Pointer`). */
interface AgentPointer {
    x: number;
    y: number;
    phase: 'move' | 'click';
    sequence: number;
}

/** How long the cursor stays fully opaque after each move or click (the reference app's value). */
const CURSOR_ACTIVE_MS = 700;
/**
 * The agent browser's live view for a project: the newest screencast frame and the agent's pointer, paced by
 * `pointerSchedule`.
 * @param projectId the project
 * @param enabled subscribe (the browser runs headless)
 */
function useAgentLive(projectId: string, enabled: boolean) {
    const trpc = useTRPC();
    const [frame, setFrame] = React.useState<{ data: string; url: string; width: number; height: number } | null>(null);
    const [pointer, setPointer] = React.useState<AgentPointer | null>(null);
    const nextAt = React.useRef(0);
    const timers = React.useRef(new Set<number>());
    React.useEffect(() => {
        const pending = timers.current;
        return () => {
            for (const t of pending) window.clearTimeout(t);
            pending.clear();
        };
    }, []);
    /** Shows a pointer event at its scheduled time. */
    const onPointer = (p: AgentPointer) => {
        const now = performance.now();
        const s = pointerSchedule(p.phase, now, nextAt.current);
        nextAt.current = s.nextAt;
        if (s.showAt <= now) return setPointer(p);
        const t = window.setTimeout(() => {
            timers.current.delete(t);
            setPointer(p);
        }, s.showAt - now);
        timers.current.add(t);
    };
    useSubscription(
        trpc.agent.frames.subscriptionOptions(
            { projectId },
            { enabled, onData: (f) => ('pointer' in f ? onPointer(f.pointer) : setFrame(f)) }
        )
    );
    return { frame, pointer };
}

/**
 * The cursor's opacity: full while active, then dimmed. Nobody else can drive the agent's browser from Forge (the
 * live view is read-only), so the agent is always the controller and the resting value is the agent one.
 * @param active whether the last event is younger than CURSOR_ACTIVE_MS
 * @returns the opacity
 */
export function agentCursorOpacity(active: boolean): number {
    return active ? 1 : 0.35;
}

/**
 * The live frame with the agent's cursor over it. The frame is scaled to fit, so the cursor's CSS-pixel position is
 * scaled by the drawn width over the page width (measured, since the image resizes with the panel).
 * @param props.frame the newest screencast frame
 * @param props.pointer the agent's last pointer event, if any
 */
function LiveFrame({
    frame,
    pointer,
}: {
    frame: { data: string; width: number; height: number };
    pointer: AgentPointer | null;
}) {
    const img = React.useRef<HTMLImageElement>(null);
    const [drawn, setDrawn] = React.useState(0);
    React.useLayoutEffect(() => {
        const el = img.current;
        if (!el) return;
        const ro = new ResizeObserver(() => setDrawn(el.clientWidth));
        ro.observe(el);
        setDrawn(el.clientWidth);
        return () => ro.disconnect();
    }, []);
    // The image has a 1px border: positions are measured from its content box.
    const scale = frame.width ? drawn / frame.width : 1;
    return (
        <div className="relative max-w-full">
            <img
                ref={img}
                src={`data:image/jpeg;base64,${frame.data}`}
                alt="Live view of the agent’s browser"
                className="block max-w-full rounded-lg border bg-white shadow-xs/5"
                style={{ aspectRatio: `${frame.width} / ${frame.height}` }}
            />
            {pointer && drawn ? (
                <AgentCursor
                    phase={pointer.phase}
                    sequence={pointer.sequence}
                    left={pointer.x * scale + 1}
                    top={pointer.y * scale + 1}
                />
            ) : null}
        </div>
    );
}

/**
 * The agent's cursor (the reference app's agent browser cursor): a MousePointer2 in primary with a background fill,
 * gliding to each new position over 150ms, a primary ripple on clicks, opaque for 700ms after each event and then
 * dimmed.
 * @param props.phase move or click (click adds the ripple)
 * @param props.sequence the event's sequence number (restarts the fade and the ripple)
 * @param props.left / props.top the position inside the frame, in drawn pixels
 */
export function AgentCursor({
    phase,
    sequence,
    left,
    top,
}: {
    phase: 'move' | 'click';
    sequence: number;
    left: number;
    top: number;
}) {
    const [inactive, setInactive] = React.useState<number | null>(null);
    React.useEffect(() => {
        const t = window.setTimeout(() => setInactive(sequence), CURSOR_ACTIVE_MS);
        return () => window.clearTimeout(t);
    }, [sequence]);
    return (
        <div
            className="pointer-events-none absolute top-0 left-0 z-40 transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none"
            style={{
                opacity: agentCursorOpacity(inactive !== sequence),
                transform: `translate3d(${left}px, ${top}px, 0)`,
            }}
            aria-hidden="true"
            data-agent-cursor
        >
            {phase === 'click' ? (
                <span
                    key={sequence}
                    className="absolute top-0.5 left-0.5 size-4 animate-status-ping rounded-full bg-primary/25 motion-reduce:animate-none"
                />
            ) : null}
            <MousePointer2Icon className="relative size-5 -translate-x-0.5 -translate-y-0.5 fill-background stroke-2 text-primary drop-shadow-sm" />
        </div>
    );
}

/**
 * The Agent tab (design §3.4, decision 8): a live view of the agent's browser (headless by default) as a stream of
 * screencast frames, with a "Read-only" badge (rpf refuses its instance writes unless the chat allows browser writes,
 * each approved) and "Open window" to watch it in a real Chrome window instead.
 */
export function AgentTab({ projectId }: { projectId: string }) {
    const trpc = useTRPC();
    const info = useQuery(trpc.agent.info.queryOptions({ projectId }));
    const reopen = useMutation(trpc.agent.openWindow.mutationOptions());
    const running = !!info.data?.running;
    const { frame, pointer } = useAgentLive(projectId, running && info.data?.headless !== false);
    if (!running)
        return (
            <Empty icon={MousePointerClickIcon} title="The agent’s browser">
                It starts the first time the agent opens a page of the preview. Here you watch it live: it looks and
                clicks, and it can’t change instance data unless you allow browser writes for the chat.
            </Empty>
        );
    return (
        <div className="flex h-full flex-col">
            <div className="flex h-9 shrink-0 items-center gap-2 border-b px-2">
                <Badge variant="info">Read-only</Badge>
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
                    {frame?.url || ''}
                </span>
                {info.data?.headless === false ? (
                    <Button
                        size="xs"
                        variant="outline"
                        disabled={reopen.isPending}
                        onClick={() => reopen.mutate({ projectId, headless: true })}
                    >
                        <EyeOffIcon /> Back to headless
                    </Button>
                ) : (
                    <Button
                        size="xs"
                        variant="outline"
                        disabled={reopen.isPending}
                        onClick={() => reopen.mutate({ projectId, headless: false })}
                    >
                        <AppWindowIcon /> Open window
                    </Button>
                )}
            </div>
            <div className="flex min-h-0 flex-1 items-start justify-center overflow-auto bg-muted p-3">
                {info.data?.headless === false ? (
                    <Empty icon={AppWindowIcon} title="Showing in a window">
                        The agent’s browser is open as a window on your desktop. Switch back to headless to watch it
                        here.
                    </Empty>
                ) : frame ? (
                    <LiveFrame frame={frame} pointer={pointer} />
                ) : (
                    <div className="flex h-full items-center gap-2 text-xs text-muted-foreground">
                        <Spinner size="sm" muted /> Waiting for the first frame…
                    </div>
                )}
            </div>
        </div>
    );
}

/**
 * The floating view of the agent's browser (the reference app's ThreadPreviewMiniPlayer): shown over the chat when
 * the agent opens a page while the Agent tab isn't in view, so you see where it is and what it clicks without your
 * right panel being switched. "Open in right panel" moves it to the Agent tab; the X closes it.
 * @param props.projectId the project
 * @param props.onClose closes the mini player
 */
export function AgentMiniPlayer({ projectId, onClose }: { projectId: string; onClose: () => void }) {
    const trpc = useTRPC();
    const info = useQuery(trpc.agent.info.queryOptions({ projectId }));
    const live = !!info.data?.running && info.data?.headless !== false;
    const { frame, pointer } = useAgentLive(projectId, live);
    if (!live) return null;
    return (
        <section
            aria-label="Floating browser preview"
            data-agent-mini-player
            className="pointer-events-auto absolute right-3 bottom-3 z-30 flex w-80 max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-xl border bg-popover shadow-lg"
        >
            <div className="flex h-8 shrink-0 items-center gap-1 border-b ps-2.5 pe-1">
                <MousePointerClickIcon className="size-3 shrink-0 text-icon-muted" />
                <span className="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground">
                    {frame?.url || 'The agent’s browser'}
                </span>
                <Tip label="Open in right panel">
                    <button
                        type="button"
                        aria-label="Open in right panel"
                        onClick={() => {
                            setUi({ panelOpen: true, panelTab: 'agent' });
                            onClose();
                        }}
                        className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-icon-muted hover:bg-accent hover:text-foreground"
                    >
                        <PanelRightOpenIcon className="size-3.5" />
                    </button>
                </Tip>
                <Tip label="Close floating preview">
                    <button
                        type="button"
                        aria-label="Close floating preview"
                        onClick={onClose}
                        className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-icon-muted hover:bg-accent hover:text-foreground"
                    >
                        <XIcon className="size-3.5" />
                    </button>
                </Tip>
            </div>
            <div className="flex items-center justify-center bg-muted p-1.5">
                {frame ? (
                    <LiveFrame frame={frame} pointer={pointer} />
                ) : (
                    <div className="flex h-32 items-center gap-2 text-xs text-muted-foreground">
                        <Spinner size="sm" muted /> Waiting for the first frame…
                    </div>
                )}
            </div>
        </section>
    );
}
