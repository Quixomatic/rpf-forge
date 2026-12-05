import * as React from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderIcon, FolderOpenIcon, FolderPlusIcon, XIcon } from 'lucide-react';
import { useTRPC, type ProjectRow } from '@/lib/trpc';
import { cn, relTime } from '@/lib/utils';
import { setUi, useUi } from '@/lib/ui-state';
import { isDesktop } from '@/lib/desktop';
import { devDot } from '@/components/workspace-bar';
import { useOpenProject } from '@/components/sidebar';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/primitives';
import { Empty } from '@/components/empty';
import { Bone, LoadError, Loading } from '@/components/ui/loading';

/**
 * The projects home (design §3.1): every known project with its state, "Open folder" by path, and New (the
 * new-project wizard, components/new-project.tsx).
 */
export function HomePage() {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const ui = useUi();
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
            <header
                className={cn(
                    'flex h-[var(--topbar-h)] shrink-0 items-center gap-3 px-5',
                    // The desktop app: the top bar drags the window, clear of the window controls (lib/desktop.ts).
                    isDesktop && 'drag-region wco:pr-[var(--workspace-native-controls-inset)]',
                    !ui.sidebarOpen && 'ps-[max(1.25rem,var(--desktop-leading-inset))]'
                )}
            >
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
                        <Button variant="outline" onClick={() => setUi({ newProject: 'choose' })}>
                            <FolderPlusIcon /> New
                        </Button>
                    </form>
                    {open.error && <div className="text-sm text-destructive-foreground">{open.error.message}</div>}

                    {projects.data && projects.data.length === 0 ? (
                        <div className="h-72 rounded-xl border border-dashed">
                            <Empty icon={FolderIcon} title="Create your first project">
                                Start a new portal, pull an existing one, or copy one, all from the New button. A folder
                                with forge.workspace.json opens with Open folder, or run{' '}
                                <code className="font-mono">rpf forge</code> inside it.
                                <div className="mt-4 flex justify-center gap-2">
                                    <Button size="sm" onClick={() => setUi({ newProject: 'new' })}>
                                        New portal
                                    </Button>
                                    <Button size="sm" variant="outline" onClick={() => setUi({ newProject: 'pull' })}>
                                        Pull a portal
                                    </Button>
                                    <Button size="sm" variant="outline" onClick={() => setUi({ newProject: 'copy' })}>
                                        Copy a portal
                                    </Button>
                                </div>
                            </Empty>
                        </div>
                    ) : (
                        <div className="overflow-hidden rounded-xl border border-border/60 bg-card/40 shadow-xs/5">
                            <div className="grid grid-cols-[minmax(10rem,1.4fr)_1fr_0.8fr_1fr_1.2fr_5rem_6rem_1.5rem] items-center gap-3 border-b border-border/50 px-4 py-2 text-xs font-medium whitespace-nowrap text-muted-foreground">
                                <span>Project</span>
                                <span>Instance · profile</span>
                                <span>Portal</span>
                                <span>App</span>
                                <span>Update set</span>
                                <span>Active</span>
                                <span>Git</span>
                                <span />
                            </div>
                            {projects.data?.map((p, i) => (
                                <ProjectTableRow
                                    key={p.id}
                                    project={p}
                                    first={i === 0}
                                    onRemove={() => remove.mutate({ id: p.id })}
                                />
                            ))}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

/** One row of the projects table: manifest facts, profile, activity and git (local reads, design §3.1). */
function ProjectTableRow({
    project: p,
    first,
    onRemove,
}: {
    project: ProjectRow;
    first: boolean;
    onRemove: () => void;
}) {
    const trpc = useTRPC();
    const info = useQuery({ ...trpc.projects.info.queryOptions({ id: p.id }), enabled: !p.missing });
    const f = info.data?.facts;
    const git = info.data?.git;
    const changes = git ? Object.keys(git.changes).length : 0;
    const cell = 'min-w-0 truncate text-xs text-muted-foreground';
    return (
        <div
            className={cn(
                'group grid grid-cols-[minmax(10rem,1.4fr)_1fr_0.8fr_1fr_1.2fr_5rem_6rem_1.5rem] items-center gap-3 px-4 py-2.5 hover:bg-accent/40',
                !first && 'border-t border-border/50'
            )}
        >
            <Link
                to="/p/$projectId"
                params={{ projectId: p.id }}
                disabled={p.missing}
                className="flex min-w-0 items-center gap-2.5"
            >
                <span className={cn('size-1.5 shrink-0 rounded-full', devDot(info.data?.dev))} />
                <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{p.name}</span>
                    <span className="block truncate font-mono text-2xs text-muted-foreground" title={p.path}>
                        {p.path}
                    </span>
                </span>
            </Link>
            {p.missing ? (
                <span className="col-span-5">
                    <Badge variant="warning">folder missing</Badge>
                </span>
            ) : !f ? (
                <span className={cn(cell, 'col-span-4')}>
                    {info.isLoading ? (
                        <Loading label="Reading the workspace…" className="flex w-full items-center gap-6">
                            <Bone className="w-24" />
                            <Bone className="w-16" />
                            <Bone className="w-20" />
                        </Loading>
                    ) : info.error ? (
                        <LoadError
                            compact
                            title="Couldn't read the workspace"
                            error={info.error}
                            onRetry={() => void info.refetch()}
                            className="px-0"
                        />
                    ) : (
                        'not a workspace (no forge.workspace.json)'
                    )}
                </span>
            ) : (
                <>
                    <span className={cell} title={f.instance}>
                        {f.host}
                        {info.data?.profile ? (
                            ` · ${info.data.profile}`
                        ) : (
                            <span className="text-warning-foreground"> · no profile</span>
                        )}
                    </span>
                    <span className={cell}>{f.portal || '—'}</span>
                    <span className={cell} title={f.appName}>
                        {f.scope || '—'}
                    </span>
                    <span className={cell}>{f.updateSet || '—'}</span>
                </>
            )}
            {!p.missing && !f && <span />}
            <span className="text-xs text-muted-foreground tabular-nums">
                {relTime(info.data?.lastActivity || p.lastOpened)}
            </span>
            <span className={cell}>
                {git?.repo ? (
                    <>
                        {git.branch} {changes ? <span className="text-warning-foreground">✎{changes}</span> : '✓'}
                        {git.ahead ? ` ↑${git.ahead}` : ''}
                    </>
                ) : info.data ? (
                    'no git'
                ) : (
                    ''
                )}
            </span>
            <Button
                variant="ghost-muted"
                size="icon-xs"
                title="Remove from the list (files are not touched)"
                onClick={onRemove}
                className="opacity-0 group-hover:opacity-100"
            >
                <XIcon />
            </Button>
        </div>
    );
}
