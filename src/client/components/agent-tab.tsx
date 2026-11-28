import * as React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { AppWindowIcon, EyeOffIcon, MousePointerClickIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { Empty } from './empty';
import { Button } from './ui/button';
import { Badge } from './ui/primitives';
import { Spinner } from './ui/activity';

/**
 * The Agent tab (design §3.4, decision 8): a live view of the agent's browser (headless by default) as a stream of
 * screencast frames, with a "Read-only" badge (rpf refuses its instance writes unless the chat allows browser writes,
 * each approved) and "Open window" to watch it in a real Chrome window instead.
 */
export function AgentTab({ projectId }: { projectId: string }) {
    const trpc = useTRPC();
    const info = useQuery(trpc.agent.info.queryOptions({ projectId }));
    const reopen = useMutation(trpc.agent.openWindow.mutationOptions());
    const [frame, setFrame] = React.useState<{ data: string; url: string; width: number; height: number } | null>(null);
    const running = !!info.data?.running;
    useSubscription(
        trpc.agent.frames.subscriptionOptions(
            { projectId },
            { enabled: running && info.data?.headless !== false, onData: (f) => setFrame(f) }
        )
    );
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
                    <img
                        src={`data:image/jpeg;base64,${frame.data}`}
                        alt="Live view of the agent’s browser"
                        className="max-w-full rounded-lg border bg-white shadow-xs/5"
                        style={{ aspectRatio: `${frame.width} / ${frame.height}` }}
                    />
                ) : (
                    <div className="flex h-full items-center gap-2 text-xs text-muted-foreground">
                        <Spinner size="sm" muted /> Waiting for the first frame…
                    </div>
                )}
            </div>
        </div>
    );
}
