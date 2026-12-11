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
import { startDrag } from '@/lib/drag';
import { cn } from '@/lib/utils';
import {
    MINI_PLAYER_DEFAULT_SOURCE,
    MINI_PLAYER_FRESH,
    placeMiniPlayer,
    resizeCursor,
    stepMiniPlayerGesture,
    type MiniPlayerGesture,
    type MiniPlayerMemory,
    type ResizeEdge,
} from '@/lib/mini-player-layout';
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
 * The agent's last pointer event per project, shared by every view (the reference app's browserPointerStore): the
 * Agent tab opened after the floating preview shows the cursor where it was, not only after the next move.
 */
const lastPointers = new Map<string, AgentPointer>();
/**
 * The agent browser's live view for a project: the newest screencast frame and the agent's pointer, paced by
 * `pointerSchedule`.
 * @param projectId the project
 * @param enabled subscribe (the browser runs headless)
 */
function useAgentLive(projectId: string, enabled: boolean) {
    const trpc = useTRPC();
    const [frame, setFrame] = React.useState<{ data: string; url: string; width: number; height: number } | null>(null);
    const [pointer, setPointerState] = React.useState<AgentPointer | null>(() => lastPointers.get(projectId) ?? null);
    /** Shows a pointer event and remembers it for the other views. */
    const setPointer = (p: AgentPointer) => {
        lastPointers.set(projectId, p);
        setPointerState(p);
    };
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
                {info.data?.error && (
                    <span role="alert" className="mt-2 block text-destructive-foreground">
                        The last start failed: {info.data.error}
                    </span>
                )}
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

/** What the floating preview needs to know about the chat area it sits in. */
interface MiniPlayerArea {
    /** The area's size (the timeline's box; the composer is below it). */
    width: number;
    height: number;
    /** The timeline's padding on each side (px). */
    padding: number;
    /** The chat column's widest (px). */
    maxChat: number;
}

/** What the floating preview asks of the timeline (px; 0: its usual padding). */
export interface MiniPlayerInsets {
    /** The timeline's right padding, so its column clears the player. */
    end: number;
    /** The timeline's bottom padding, so its last rows scroll clear of a player covering them. */
    bottom: number;
}

/**
 * Where each chat's floating preview was dragged and how wide it was made, for this session (as T3 Code's mini player
 * store: a reload starts every player at its default corner and size). Closing a player with its X forgets it.
 */
const miniPlayerMemory = new Map<string, MiniPlayerMemory>();

/**
 * Measures the chat area the floating preview sits in: its size, and the timeline's padding and column width.
 * @param ref the player's element (its parent is the chat area; the timeline's column is found inside it)
 * @param active whether the player shows (it renders nothing otherwise)
 * @returns the area, or null before the first measure
 */
function useMiniPlayerArea(ref: React.RefObject<HTMLElement | null>, active: boolean): MiniPlayerArea | null {
    const [area, setArea] = React.useState<MiniPlayerArea | null>(null);
    React.useLayoutEffect(() => {
        const el = active ? ref.current?.parentElement : null;
        if (!el) return;
        const measure = () => {
            const column = el.querySelector<HTMLElement>('[data-timeline-root]');
            const scroller = column?.parentElement;
            const next = {
                width: el.clientWidth,
                height: el.clientHeight,
                maxChat: column ? parseFloat(getComputedStyle(column).maxWidth) || column.clientWidth : 736,
                // The left padding: the player only ever changes the right one.
                padding: scroller ? parseFloat(getComputedStyle(scroller).paddingLeft) || 0 : 48,
            };
            setArea((cur) =>
                cur &&
                cur.width === next.width &&
                cur.height === next.height &&
                cur.maxChat === next.maxChat &&
                cur.padding === next.padding
                    ? cur
                    : next
            );
        };
        measure();
        const ro = new ResizeObserver(measure);
        ro.observe(el);
        return () => ro.disconnect();
    }, [ref, active]);
    return area;
}

/** The resize handles around the player: thin strips on the edges, small squares on the corners. */
const RESIZE_HANDLES: { edge: ResizeEdge; className: string }[] = [
    { edge: 'n', className: 'inset-x-3 -top-1 h-2' },
    { edge: 's', className: 'inset-x-3 -bottom-1 h-2' },
    { edge: 'e', className: 'inset-y-3 -right-1 w-2' },
    { edge: 'w', className: 'inset-y-3 -left-1 w-2' },
    { edge: 'nw', className: '-top-1 -left-1 size-4' },
    { edge: 'ne', className: '-top-1 -right-1 size-4' },
    { edge: 'sw', className: '-bottom-1 -left-1 size-4' },
    { edge: 'se', className: '-bottom-1 -right-1 size-4' },
];

/**
 * The floating view of the agent's browser (the reference app's ThreadPreviewMiniPlayer): shown over the chat when
 * the agent opens a page while the Agent tab isn't in view, so you see where it is and what it clicks without your
 * right panel being switched. It starts at the bottom right of the chat area, which ends above the composer; while a
 * readable chat column fits beside it the column moves aside, and in a narrower area it floats over the chat and the
 * timeline's end grows so the newest rows scroll clear of it (lib/mini-player-layout.ts). Its header drags it and
 * its edges and corners resize it; the chat remembers both for the session. The chat closes it when the turn ends.
 * "Open in right panel" moves it to the Agent tab; the X closes it.
 * @param props.projectId the project
 * @param props.chatId the chat (whose remembered position and size it uses)
 * @param props.onClose closes the mini player
 * @param props.onInsets told the timeline padding the player needs (zeros when it goes)
 */
export function AgentMiniPlayer({
    projectId,
    chatId,
    onClose,
    onInsets,
}: {
    projectId: string;
    chatId: string;
    onClose: () => void;
    onInsets?: (insets: MiniPlayerInsets) => void;
}) {
    const trpc = useTRPC();
    const info = useQuery(trpc.agent.info.queryOptions({ projectId }));
    const live = !!info.data?.running && info.data?.headless !== false;
    const { frame, pointer } = useAgentLive(projectId, live);
    const ref = React.useRef<HTMLElement>(null);
    const area = useMiniPlayerArea(ref, live);
    const [memory, setMemory] = React.useState<MiniPlayerMemory>(
        () => miniPlayerMemory.get(chatId) ?? MINI_PLAYER_FRESH
    );
    /** Remembers a new position or size for this chat and shows it. */
    const remember = (next: MiniPlayerMemory) => {
        miniPlayerMemory.set(chatId, next);
        setMemory(next);
    };
    const source = frame ? { width: frame.width, height: frame.height } : MINI_PLAYER_DEFAULT_SOURCE;
    const layout =
        area && live
            ? placeMiniPlayer({
                  area: { width: area.width, height: area.height },
                  padding: area.padding,
                  maxChat: area.maxChat,
                  source,
                  memory,
              })
            : null;
    // The timeline's padding follows the layout; it goes back to its own when the player goes.
    const insetsRef = React.useRef(onInsets);
    insetsRef.current = onInsets;
    const end = layout && area && layout.chatInsetEnd ? Math.round(layout.chatInsetEnd + area.padding) : 0;
    const bottom = layout ? layout.timelineEndInset : 0;
    React.useEffect(() => {
        insetsRef.current?.({ end, bottom });
    }, [end, bottom]);
    React.useEffect(() => () => insetsRef.current?.({ end: 0, bottom: 0 }), []);
    // A drag or resize under way ends (cancelled) if the player goes.
    const stopGesture = React.useRef<(() => void) | null>(null);
    React.useEffect(() => () => stopGesture.current?.(), []);
    /**
     * Starts dragging the player (from its header) or resizing it (from an edge or a corner).
     * @param e the pointerdown
     * @param edge the edge or corner pressed (null: the header)
     */
    const beginGesture = (e: React.PointerEvent<HTMLElement>, edge: ResizeEdge | null) => {
        if (e.button !== 0 || !layout || !area) return;
        e.stopPropagation();
        const size = { width: area.width, height: area.height };
        let gesture: MiniPlayerGesture = {
            origin: { x: e.clientX, y: e.clientY },
            frame: layout.frame,
            edge,
            source,
            moved: false,
        };
        // The gesture builds on the latest memory, not the one this render closed over.
        let latest = memory;
        stopGesture.current?.();
        stopGesture.current = startDrag(e, edge ? resizeCursor(edge) : 'grabbing', {
            onMove: (ev) => {
                const step = stepMiniPlayerGesture(gesture, { x: ev.clientX, y: ev.clientY }, size);
                if (step.kind === 'wait') return;
                gesture = { ...gesture, moved: true };
                latest =
                    step.kind === 'move'
                        ? { ...latest, position: step.position, lastInteraction: 'drag' }
                        : {
                              position: { x: step.frame.x, y: step.frame.y },
                              width: step.frame.width,
                              lastInteraction: 'resize',
                          };
                remember(latest);
            },
            onEnd: () => {
                stopGesture.current = null;
            },
        });
    };
    if (!live) return null;
    return (
        <section
            ref={ref}
            aria-label="Floating browser preview"
            data-agent-mini-player
            data-overlaps-chat={layout?.overlapsChat || undefined}
            className="pointer-events-auto absolute z-30 flex flex-col rounded-xl border bg-popover shadow-lg"
            style={{
                left: layout?.frame.x ?? 0,
                top: layout?.frame.y ?? 0,
                width: layout?.frame.width ?? 240,
                height: layout?.frame.height,
                // Hidden until measured, so it never flashes over the chat.
                visibility: layout ? undefined : 'hidden',
            }}
        >
            <div
                onPointerDown={(e) => beginGesture(e, null)}
                title="Drag to move"
                className="flex h-8 shrink-0 cursor-grab touch-none items-center gap-1 rounded-t-xl border-b ps-2.5 pe-1 select-none"
            >
                <MousePointerClickIcon className="size-3 shrink-0 text-icon-muted" />
                <span className="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground">
                    {frame?.url || 'The agent’s browser'}
                </span>
                <Tip label="Open in right panel">
                    <button
                        type="button"
                        aria-label="Open in right panel"
                        onPointerDown={(e) => e.stopPropagation()}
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
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={() => {
                            // Closing forgets where it was dragged and how big it was made (T3's close does too).
                            miniPlayerMemory.delete(chatId);
                            onClose();
                        }}
                        className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-icon-muted hover:bg-accent hover:text-foreground"
                    >
                        <XIcon className="size-3.5" />
                    </button>
                </Tip>
            </div>
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-b-xl bg-muted p-1.5">
                {frame ? (
                    <LiveFrame frame={frame} pointer={pointer} />
                ) : (
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <Spinner size="sm" muted /> Waiting for the first frame…
                    </div>
                )}
            </div>
            {RESIZE_HANDLES.map((h) => (
                <div
                    key={h.edge}
                    aria-hidden
                    data-mini-player-resize={h.edge}
                    onPointerDown={(e) => beginGesture(e, h.edge)}
                    className={cn('absolute z-10 touch-none', h.className)}
                    style={{ cursor: resizeCursor(h.edge) }}
                />
            ))}
        </section>
    );
}
