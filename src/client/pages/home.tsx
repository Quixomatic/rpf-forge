import * as React from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderIcon, FolderOpenIcon, FolderPlusIcon, XIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { relTime } from '@/lib/utils';
import { useOpenProject } from '@/components/sidebar';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/primitives';
import { Empty } from '@/components/empty';

/**
 * The projects home (design §3.1): every known project with its state, and "Open folder" by path. (The full
 * table with instance, app, update set and git columns, and the New project wizard, come in F1 and F7.)
 */
export function HomePage() {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const projects = useQuery(trpc.projects.list.queryOptions());
    const open = useOpenProject();
    const remove = useMutation(
        trpc.projects.remove.mutationOptions({
            onSuccess: () => qc.invalidateQueries({ queryKey: trpc.projects.list.queryKey() }),
        })
    );
    const [path, setPath] = React.useState('');
    return (
        <div className="flex min-w-0 flex-1 flex-col">
            <header className="flex h-[var(--topbar-h)] shrink-0 items-center gap-3 px-5">
                <h1 className="text-sm font-medium">Projects</h1>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto">
                <div className="mx-auto flex max-w-4xl flex-col gap-6 px-6 pt-4 pb-12">
                    <form
                        onSubmit={(e) => {
                            e.preventDefault();
                            if (path.trim()) open.mutate({ path: path.trim() });
                        }}
                        className="flex items-center gap-2"
                    >
                        <div className="flex h-8 flex-1 items-center gap-2 rounded-[var(--control-radius)] border border-input bg-popover px-2.5 shadow-xs/5 focus-within:ring-2 focus-within:ring-ring/40 dark:bg-input/32">
                            <FolderOpenIcon className="size-4 text-icon-muted" />
                            <input
                                value={path}
                                onChange={(e) => setPath(e.target.value)}
                                placeholder="Open a folder: paste its path, e.g. C:\Users\you\rpf-projects\my-portal"
                                className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                            />
                        </div>
                        <Button type="submit" disabled={!path.trim() || open.isPending}>
                            Open folder
                        </Button>
                        <Button variant="outline" disabled title="The New project wizard comes in F7">
                            <FolderPlusIcon /> New
                        </Button>
                    </form>
                    {open.error && <div className="text-sm text-destructive-foreground">{open.error.message}</div>}

                    {projects.data && projects.data.length === 0 ? (
                        <div className="h-72 rounded-xl border border-dashed">
                            <Empty icon={FolderIcon} title="Open your first project">
                                A project is a workspace folder (one with forge.workspace.json), or any folder you want
                                to work in. Run <code className="font-mono">rpf forge</code> inside one to open it
                                directly.
                            </Empty>
                        </div>
                    ) : (
                        <div className="overflow-hidden rounded-xl border border-border/60 bg-card/40 shadow-xs/5">
                            {projects.data?.map((p, i) => (
                                <div
                                    key={p.id}
                                    className={`group flex items-center gap-3 px-4 py-3 ${i ? 'border-t border-border/50' : ''}`}
                                >
                                    <FolderIcon className="size-4 text-icon-muted" />
                                    <Link
                                        to="/p/$projectId"
                                        params={{ projectId: p.id }}
                                        className="min-w-0 flex-1"
                                        disabled={p.missing}
                                    >
                                        <div className="truncate text-sm font-medium">{p.name}</div>
                                        <div className="truncate font-mono text-xs text-muted-foreground">{p.path}</div>
                                    </Link>
                                    {p.missing && <Badge variant="warning">folder missing</Badge>}
                                    {!p.missing &&
                                        (p.workspace ? (
                                            <Badge variant="info">workspace</Badge>
                                        ) : (
                                            <Badge variant="outline">folder</Badge>
                                        ))}
                                    <span className="w-16 text-right text-xs text-muted-foreground tabular-nums">
                                        {relTime(p.lastOpened)}
                                    </span>
                                    <Button
                                        variant="ghost-muted"
                                        size="icon-xs"
                                        title="Remove from the list (files are not touched)"
                                        onClick={() => remove.mutate({ id: p.id })}
                                        className="opacity-0 group-hover:opacity-100"
                                    >
                                        <XIcon />
                                    </Button>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
