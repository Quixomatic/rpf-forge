import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { EyeIcon, PlusIcon, SquareTerminalIcon, XIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { setUi, useUi } from '@/lib/ui-state';
import { cn } from '@/lib/utils';
import { Empty } from './empty';
import { Spinner } from './ui/activity';
import { Tip } from './ui/primitives';
import { CenteredLoader } from './ui/loading';

const TerminalView = React.lazy(() => import('./terminal-view'));

/**
 * The project's terminals (design §5.3): the user's shells and read-only views of the agent's commands, with the
 * session list on the right (the reference drawer's group list: w-36, 22px rows, text-2xs) and a + for a new shell.
 * Used in the drawer under the chat and in the right panel's Terminal tab.
 */
export function TerminalPanel({ projectId, autoCreate }: { projectId: string; autoCreate?: boolean }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const ui = useUi();
    const list = useQuery(trpc.terminals.list.queryOptions({ projectId }));
    const create = useMutation(
        trpc.terminals.create.mutationOptions({
            onSuccess: (s) => {
                qc.invalidateQueries({ queryKey: trpc.terminals.list.queryKey({ projectId }) });
                setUi({ activeTerminal: s.id });
            },
        })
    );
    const close = useMutation(
        trpc.terminals.close.mutationOptions({
            onSuccess: () => qc.invalidateQueries({ queryKey: trpc.terminals.list.queryKey({ projectId }) }),
        })
    );
    const sessions = list.data || [];
    const active =
        sessions.find((s) => s.id === ui.activeTerminal) ||
        sessions.filter((s) => s.kind === 'shell')[0] ||
        sessions[0];
    // Opening the drawer with no shell yet starts one, as a terminal drawer does.
    React.useEffect(() => {
        if (autoCreate && list.data && !list.data.some((s) => s.kind === 'shell') && !create.isPending)
            create.mutate({ projectId });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [autoCreate, list.data]);
    return (
        <div className="flex h-full min-h-0">
            <div className="relative min-w-0 flex-1">
                {active ? (
                    <React.Suspense
                        fallback={
                            <div className="flex h-full items-center justify-center">
                                <Spinner size="sm" muted />
                            </div>
                        }
                    >
                        <TerminalView key={active.id} sessionId={active.id} />
                    </React.Suspense>
                ) : list.isLoading ? (
                    <CenteredLoader title="Opening the terminal…" />
                ) : (
                    <Empty icon={SquareTerminalIcon} title="No terminal yet">
                        A shell in the project folder. The agent’s commands show here too, read-only, while they run.
                    </Empty>
                )}
            </div>
            <div className="flex w-36 shrink-0 flex-col border-l border-border/80 py-1">
                {sessions.map((s) => (
                    <div
                        key={s.id}
                        className={cn(
                            'group mx-1 flex h-[22px] cursor-pointer items-center gap-1.5 rounded px-1.5 text-2xs',
                            s.id === active?.id
                                ? 'bg-accent text-foreground'
                                : 'text-muted-foreground hover:bg-accent/60'
                        )}
                        onClick={() => setUi({ activeTerminal: s.id })}
                        title={s.title}
                    >
                        {s.kind === 'command' ? (
                            <EyeIcon className="size-3 shrink-0" />
                        ) : (
                            <SquareTerminalIcon className="size-3 shrink-0" />
                        )}
                        <span className="min-w-0 flex-1 truncate font-mono">{s.title}</span>
                        {s.exitCode !== null && (
                            <span
                                className={cn(
                                    'tabular-nums',
                                    s.exitCode ? 'text-destructive-foreground' : 'text-success-foreground'
                                )}
                            >
                                {s.exitCode}
                            </span>
                        )}
                        <button
                            aria-label="Close"
                            onClick={(e) => {
                                e.stopPropagation();
                                close.mutate({ id: s.id });
                            }}
                            className="hidden size-4 items-center justify-center rounded text-muted-foreground group-hover:inline-flex hover:text-foreground"
                        >
                            <XIcon className="size-3" />
                        </button>
                    </div>
                ))}
                <Tip label="New terminal">
                    <button
                        onClick={() => create.mutate({ projectId })}
                        className="mx-1 mt-0.5 flex h-[22px] items-center gap-1.5 rounded px-1.5 text-2xs text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                    >
                        <PlusIcon className="size-3" /> New
                    </button>
                </Tip>
            </div>
        </div>
    );
}

/**
 * The terminal drawer under the chat: 280px by default, 180px to 75% of the window, resizable from its top edge,
 * toggled with Ctrl/⌘+` or the header's terminal button.
 */
export function TerminalDrawer({ projectId }: { projectId: string }) {
    const ui = useUi();
    if (!ui.drawerOpen) return null;
    const onDown = (e: React.PointerEvent) => {
        e.preventDefault();
        const move = (ev: PointerEvent) => {
            const h = window.innerHeight - ev.clientY;
            setUi({ drawerHeight: Math.min(window.innerHeight * 0.75, Math.max(180, h)) });
        };
        const up = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
            document.body.style.cursor = '';
        };
        document.body.style.cursor = 'row-resize';
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
    };
    return (
        <div className="relative shrink-0 border-t border-border/80 bg-background" style={{ height: ui.drawerHeight }}>
            <div
                onPointerDown={onDown}
                className="group absolute -top-2 left-0 z-10 flex h-4 w-full cursor-row-resize items-center"
            >
                <div className="h-0.5 w-full transition-colors group-hover:bg-border" />
            </div>
            <TerminalPanel projectId={projectId} autoCreate />
        </div>
    );
}
