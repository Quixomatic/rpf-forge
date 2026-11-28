import * as React from 'react';
import { Link } from '@tanstack/react-router';
import { CircleAlertIcon, ExternalLinkIcon, MonitorIcon, RotateCwIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Empty } from './empty';
import { Button } from './ui/button';
import { Tip } from './ui/primitives';

export interface DevInfo {
    state: string;
    url?: string;
    enterUrl?: string;
    error?: string;
    code?: string;
    log: string[];
}

/**
 * The Preview tab (design §3.4, decision 6): the project's portal from its dev server, in an iframe, as the user (a
 * normal, write-capable session). The route box and width presets drive the frame; every navigation goes through the
 * dev server's enter link with `to=`, which also sets its run cookie, so the frame never shows a key prompt.
 */
export function Preview({ dev, onRestart }: { dev?: DevInfo; onRestart: () => void }) {
    const [width, setWidth] = React.useState<number | null>(null);
    const [nonce, setNonce] = React.useState(0);
    const [route, setRoute] = React.useState('');
    const [typed, setTyped] = React.useState('');
    const live = dev && (dev.state === 'running' || dev.state === 'attached') && dev.enterUrl;
    const src = live ? `${dev!.enterUrl}${route ? `&to=${encodeURIComponent(route)}` : ''}` : '';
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
                {live ? (
                    <iframe
                        key={nonce}
                        src={src}
                        title="Preview"
                        className="mx-auto h-full border-0 bg-white"
                        style={{ width: width ? `${width}px` : '100%' }}
                    />
                ) : dev?.state === 'starting' ? (
                    <div className="flex h-full flex-col">
                        <div className="skeleton m-4 h-10 rounded-lg bg-foreground/6" />
                        <div className="skeleton mx-4 h-40 rounded-lg bg-foreground/6" />
                        <pre className="mt-auto max-h-40 overflow-hidden px-4 pb-3 font-mono text-2xs leading-relaxed whitespace-pre-wrap text-secondary-label">
                            {dev.log.slice(-8).join('\n') || 'Starting the dev server…'}
                        </pre>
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
                                        <Link to="/settings/$section" params={{ section: 'instances' }}>
                                            <Button size="sm" variant="outline">
                                                Add a profile
                                            </Button>
                                        </Link>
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
                    <Empty icon={MonitorIcon} title="No preview yet">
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
