import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRightIcon, FileIcon, FolderIcon, FolderOpenIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { setUi } from '@/lib/ui-state';
import { Spinner } from './ui/activity';

/**
 * The Files tab (design §3.4): the project tree, folders first, loaded one level at a time, with git badges
 * (modified, added, untracked, deleted) and a dot on folders that contain changes. `.git/`, `.forge/` and
 * `node_modules/` are hidden.
 */

/** Badge letter and color for a porcelain status code. */
function badge(code: string | undefined): { letter: string; className: string } | null {
    if (!code) return null;
    if (code === 'changed') return { letter: '•', className: 'text-warning-foreground' };
    if (code === '??' || code.includes('A'))
        return { letter: code === '??' ? 'U' : 'A', className: 'text-success-foreground' };
    if (code.includes('D')) return { letter: 'D', className: 'text-destructive-foreground' };
    if (code.includes('R')) return { letter: 'R', className: 'text-info-foreground' };
    return { letter: 'M', className: 'text-warning-foreground' };
}

function Level({ projectId, path, depth }: { projectId: string; path: string; depth: number }) {
    const trpc = useTRPC();
    const q = useQuery(trpc.files.tree.queryOptions({ projectId, path }));
    if (q.isLoading)
        return (
            <div className="flex h-6 items-center" style={{ paddingInlineStart: 8 + depth * 12 }}>
                <Spinner size="xs" muted />
            </div>
        );
    if (q.error) return <div className="px-3 py-1 text-xs text-destructive-foreground">{q.error.message}</div>;
    return (
        <>
            {q.data?.map((e) => (
                <Node key={e.path} projectId={projectId} entry={e} depth={depth} />
            ))}
        </>
    );
}

function Node({
    projectId,
    entry,
    depth,
}: {
    projectId: string;
    entry: { name: string; path: string; type: 'dir' | 'file'; git?: string };
    depth: number;
}) {
    const [open, setOpen] = React.useState(false);
    const b = badge(entry.git);
    const Icon = entry.type === 'dir' ? (open ? FolderOpenIcon : FolderIcon) : FileIcon;
    return (
        <>
            <button
                type="button"
                onClick={() =>
                    entry.type === 'dir' ? setOpen(!open) : setUi({ panelTab: 'file', openFile: entry.path })
                }
                title={entry.path}
                className="group flex h-6 w-full items-center gap-1.5 rounded-md pe-2 text-left text-[13px] hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset"
                style={{ paddingInlineStart: 6 + depth * 12 }}
            >
                <span className="flex size-3.5 shrink-0 items-center justify-center">
                    {entry.type === 'dir' && (
                        <ChevronRightIcon
                            className={cn(
                                'size-3 text-icon-muted transition-transform duration-200',
                                open && 'rotate-90'
                            )}
                        />
                    )}
                </span>
                <Icon className="size-3.5 shrink-0 text-icon-muted" />
                <span className={cn('min-w-0 flex-1 truncate', b ? b.className : 'text-foreground/85')}>
                    {entry.name}
                </span>
                {b && <span className={cn('shrink-0 font-mono text-[11px]', b.className)}>{b.letter}</span>}
            </button>
            {open && <Level projectId={projectId} path={entry.path} depth={depth + 1} />}
        </>
    );
}

export function FilesTab({ projectId }: { projectId: string }) {
    return (
        <div className="h-full overflow-y-auto p-1.5">
            <Level projectId={projectId} path="" depth={0} />
        </div>
    );
}
