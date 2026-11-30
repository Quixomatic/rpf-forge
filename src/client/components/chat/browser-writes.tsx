import * as React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { GlobeIcon, ShieldIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { duration } from '@/lib/utils';
import { Button } from '#src/client/components/ui/button';

/**
 * Writes the agent's browser tried to make while this chat has Browser writes on (design §11): each is parked by the
 * dev server until the user answers here. Shown above the composer as approval cards (method, table or path, the
 * field names, never values), with a countdown to the automatic decline.
 */
export function BrowserWrites({ chatId }: { chatId: string }) {
    const trpc = useTRPC();
    const writes = useQuery(trpc.agent.writes.queryOptions({ chatId }));
    const answer = useMutation(trpc.agent.answerWrite.mutationOptions());
    const [now, setNow] = React.useState(Date.now());
    const list = writes.data || [];
    React.useEffect(() => {
        if (!list.length) return;
        const t = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(t);
    }, [list.length]);
    if (!list.length) return null;
    return (
        <div className="mx-auto mb-2 flex w-full max-w-[var(--chat-max)] flex-col gap-2">
            {list.map((w) => (
                <div key={w.id} className="rounded-lg border bg-background p-3 text-xs shadow-xs/5">
                    <div className="flex items-center gap-1.5 font-medium">
                        <GlobeIcon className="size-3.5 text-icon-muted" />
                        The agent’s browser wants to write to the instance
                        <span className="ms-auto font-normal text-muted-foreground tabular-nums">
                            declines in {duration(Date.parse(w.expiresAt) - now)}
                        </span>
                    </div>
                    <div className="mt-1.5 font-mono text-[11.5px] text-foreground/85">
                        {w.method} {w.table ? `${w.table}${w.sysId ? `/${w.sysId}` : ''}` : w.path}
                        {w.action ? ` · action ${w.action}` : ''}
                    </div>
                    {w.fields && w.fields.length > 0 && (
                        <div className="mt-1 text-muted-foreground">Fields: {w.fields.join(', ')}</div>
                    )}
                    <div className="mt-2.5 flex items-center gap-2">
                        <ShieldIcon className="size-3 text-warning-foreground" />
                        <span className="text-warning-foreground">Waiting for approval</span>
                        <span className="ms-auto" />
                        <Button
                            size="xs"
                            variant="outline"
                            onClick={() => answer.mutate({ id: w.id, approved: false })}
                        >
                            Decline
                        </Button>
                        <Button size="xs" onClick={() => answer.mutate({ id: w.id, approved: true })}>
                            Approve
                        </Button>
                    </div>
                </div>
            ))}
        </div>
    );
}
