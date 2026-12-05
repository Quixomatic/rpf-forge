import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { SettingsLink } from '@/lib/settings-nav';
import { useTRPC } from '@/lib/trpc';
import {
    CircleAlertIcon,
    ExternalLinkIcon,
    MonitorIcon,
    MousePointerClickIcon,
    RotateCwIcon,
    XIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Empty } from './empty';
import { CenteredLoader } from './ui/loading';
import { DEV_READY_MESSAGE, devPhaseLabel, devPhaseProgress, type DevPhase } from '@quixomatic/rpf-core/dev/phase.ts';
import { Button } from './ui/button';
import { Tip } from './ui/primitives';
import { AnnotateButton, usePreviewAnnotate } from './preview-annotate';

export interface DevInfo {
    state: string;
    url?: string;
    enterUrl?: string;
    error?: string;
    code?: string;
    log: string[];
    /** While starting: what the boot is doing (rpf-core dev/phase.ts). */
    phase?: DevPhase;
}

/**
 * The last useful log line of a booting dev server (the loader's detail), without rpf's `[rpf dev]` prefix.
 * @param log the dev server's log lines
 * @returns the line, or ''
 */
export function lastLogLine(log: string[] | undefined): string {
    const lines = log || [];
    for (let i = lines.length - 1; i >= 0; i--) {
        const l = String(lines[i])
            .replace(/^\[rpf dev\]\s*/, '')
            .trim();
        if (l) return l;
    }
    return '';
}

/**
 * Where the agent's browser is, as a path on the same dev server the Preview frames, with a short label: the page's
 * route ("/pipeline") or "Home". Null when the agent is elsewhere (another server, nothing open yet).
 * @param agentUrl the agent browser's page URL
 * @param devUrl the dev server's URL
 */
export function agentPlace(
    agentUrl: string | undefined,
    devUrl: string | undefined
): { path: string; label: string } | null {
    if (!agentUrl || !devUrl) return null;
    let a: URL;
    let d: URL;
    try {
        a = new URL(agentUrl);
        d = new URL(devUrl);
    } catch {
        return null;
    }
    // The agent browser goes through 127.0.0.1 or localhost; either names the same dev server on that port.
    if (a.port !== d.port || !/^(127\.0\.0\.1|localhost)$/.test(a.hostname)) return null;
    if (!a.pathname.startsWith('/x/')) return null;
    const page = /\/params\/(?:.*\/)?page-id\/([^/]+)/.exec(a.pathname)?.[1];
    return { path: a.pathname + a.search, label: page ? `/${decodeURIComponent(page)}` : 'Home' };
}

/** The origin of a URL ('' when it doesn't parse). */
function originOf(url: string): string {
    try {
        return new URL(url).origin;
    } catch {
        return '';
    }
}

/**
 * The Preview tab (design §3.4, decision 6): the project's portal from its dev server, in an iframe, as the user (a
 * normal, write-capable session). The route box and width presets drive the frame; every navigation goes through the
 * dev server's enter link with `to=`, which also sets its run cookie, so the frame never shows a key prompt.
 */
export function Preview({ projectId, dev, onRestart }: { projectId: string; dev?: DevInfo; onRestart: () => void }) {
    const trpc = useTRPC();
    const [width, setWidth] = React.useState<number | null>(null);
    const [nonce, setNonce] = React.useState(0);
    const [route, setRoute] = React.useState('');
    const [typed, setTyped] = React.useState('');
    const live = dev && (dev.state === 'running' || dev.state === 'attached') && dev.enterUrl;
    const src = live ? `${dev!.enterUrl}${route ? `&to=${encodeURIComponent(route)}` : ''}` : '';
    // Preview annotation (B8): the frame's page takes "point at it" by message at the dev server's origin.
    const frameRef = React.useRef<HTMLIFrameElement>(null);
    const origin = live ? originOf(dev!.enterUrl!) : '';
    const annotate = usePreviewAnnotate(projectId, frameRef, origin, nonce);
    // The frame's page is loading (a new src or a reload): the loader covers it until the page's load event.
    const [loadingPage, setLoadingPage] = React.useState(true);
    React.useEffect(() => setLoadingPage(true), [src, nonce]);
    // The loader goes at whichever comes first: the page's ready message (the dev host or the stage has drawn) or
    // the frame's load event. No timer ever holds it over content (and, past the 150 ms reveal delay, a fast local
    // load shows nothing at all).
    React.useEffect(() => {
        if (!origin) return;
        const onReady = (e: MessageEvent) => {
            if (
                e.origin === origin &&
                e.source === frameRef.current?.contentWindow &&
                e.data &&
                e.data.type === DEV_READY_MESSAGE
            )
                setLoadingPage(false);
        };
        window.addEventListener('message', onReady);
        return () => window.removeEventListener('message', onReady);
    }, [origin]);
    // The agent works in its own browser; when that is another page of this portal, offer to follow it (as the
    // reference app reveals an agent's browser rather than moving the user's). Dismissed per agent page.
    const agent = useQuery(trpc.agent.info.queryOptions({ projectId }));
    const place = live ? agentPlace(agent.data?.url, dev!.url) : null;
    const [dismissed, setDismissed] = React.useState('');
    const follow =
        place && place.path !== route && place.path !== dismissed && !(place.label === 'Home' && !route) ? place : null;
    return (
        <div className="flex h-full flex-col">
            <div className="flex h-9 shrink-0 items-center gap-1 border-b px-2">
                <Tip label="Reload">
                    <button
                        disabled={!live}
                        onClick={() => setNonce(nonce + 1)}
                        className="inline-flex size-6 items-center justify-center rounded-md text-icon-muted hover:bg-accent hover:text-foreground disabled:opacity-50"
                    >
                        <RotateCwIcon className="size-3.5" />
                    </button>
                </Tip>
                <form
                    className="min-w-0 flex-1"
                    onSubmit={(e) => {
                        e.preventDefault();
                        setRoute(typed.startsWith('/') ? typed : typed ? '/' + typed : '');
                        setNonce(nonce + 1);
                    }}
                >
                    <input
                        value={typed}
                        onChange={(e) => setTyped(e.target.value)}
                        disabled={!live}
                        placeholder={live ? 'portal home' : ''}
                        className="h-6 w-full rounded-md bg-accent px-2 font-mono text-xs text-muted-foreground outline-none placeholder:text-muted-foreground/60 focus:text-foreground"
                    />
                </form>
                <AnnotateButton active={annotate.active} disabled={!live} onClick={annotate.toggle} />
                {[390, 768, 1440].map((w) => (
                    <button
                        key={w}
                        onClick={() => setWidth(width === w ? null : w)}
                        className={cn(
                            'h-6 rounded-md px-1.5 text-2xs text-muted-foreground tabular-nums hover:bg-accent',
                            width === w && 'bg-accent text-foreground'
                        )}
                    >
                        {w}
                    </button>
                ))}
                <Tip label="Open in a tab">
                    <a
                        href={src || undefined}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex size-6 items-center justify-center rounded-md text-icon-muted hover:bg-accent hover:text-foreground"
                    >
                        <ExternalLinkIcon className="size-3.5" />
                    </a>
                </Tip>
            </div>
            <div className="relative min-h-0 flex-1 overflow-auto bg-muted">
                {follow && (
                    <div className="absolute top-2 left-1/2 z-10 flex -translate-x-1/2 items-center gap-0.5 rounded-full border bg-popover/90 py-0.5 pr-0.5 pl-2.5 text-xs shadow-md backdrop-blur-md">
                        <MousePointerClickIcon className="size-3 text-icon-muted" />
                        <span className="ml-1 text-muted-foreground">Agent is on</span>
                        <button
                            onClick={() => {
                                setRoute(follow.path);
                                setTyped(follow.path);
                                setNonce(nonce + 1);
                            }}
                            className="ml-0.5 rounded-full px-1.5 py-0.5 font-medium text-foreground hover:bg-accent"
                        >
                            Open {follow.label}
                        </button>
                        <Tip label="Dismiss">
                            <button
                                onClick={() => setDismissed(follow.path)}
                                aria-label="Dismiss"
                                className="inline-flex size-5 items-center justify-center rounded-full text-icon-muted hover:bg-accent hover:text-foreground"
                            >
                                <XIcon className="size-3" />
                            </button>
                        </Tip>
                    </div>
                )}
                {live ? (
                    <>
                        <iframe
                            key={nonce}
                            ref={frameRef}
                            src={src}
                            title="Preview"
                            className="mx-auto h-full border-0 bg-white"
                            style={{ width: width ? `${width}px` : '100%' }}
                            onLoad={() => setLoadingPage(false)}
                        />
                        {loadingPage && (
                            <div className="absolute inset-0 bg-muted" data-forge-preview-loading="">
                                <CenteredLoader title="Loading the page…" detail={route || 'portal home'} />
                            </div>
                        )}
                    </>
                ) : !dev || dev.state === 'starting' || dev.state === 'idle' ? (
                    <div className="h-full" data-forge-preview-loading="">
                        <CenteredLoader
                            title={devPhaseLabel(dev?.phase)}
                            progress={devPhaseProgress(dev?.phase)}
                            detail={lastLogLine(dev?.log)}
                        />
                    </div>
                ) : dev?.state === 'failed' ? (
                    <Empty
                        icon={CircleAlertIcon}
                        title={
                            dev.code === 'no_profile'
                                ? 'No profile for this instance'
                                : dev.code === 'no_portal'
                                  ? 'Nothing to preview'
                                  : 'The dev server failed'
                        }
                        actions={
                            dev.code === 'no_portal' ? null : (
                                <>
                                    {dev.code === 'no_profile' && (
                                        <SettingsLink section="instances">
                                            <Button size="sm" variant="outline">
                                                Add a profile
                                            </Button>
                                        </SettingsLink>
                                    )}
                                    <Button size="sm" variant="outline" onClick={onRestart}>
                                        <RotateCwIcon /> Restart
                                    </Button>
                                </>
                            )
                        }
                    >
                        {dev.error}
                    </Empty>
                ) : (
                    <Empty
                        icon={MonitorIcon}
                        title="The dev server is stopped"
                        actions={
                            <Button size="sm" variant="outline" onClick={onRestart}>
                                <RotateCwIcon /> Start it
                            </Button>
                        }
                    >
                        The project’s portal appears here, live, once its dev server is running.
                    </Empty>
                )}
            </div>
            {live && (
                <div className="flex shrink-0 items-center gap-1.5 border-t px-3 py-1 text-2xs text-muted-foreground">
                    <span className="size-1.5 rounded-full bg-success" />
                    your session · live data (not read-only)
                    {dev!.state === 'attached' && <span className="ml-auto">attached to your rpf dev</span>}
                </div>
            )}
        </div>
    );
}
