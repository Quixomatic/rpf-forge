import * as React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { FileDiffIcon, FolderGit2Icon, GitCommitHorizontalIcon, HandIcon, SquarePenIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { openFileTab, setUi, useUi } from '@/lib/ui-state';
import { cn } from '@/lib/utils';
import { useDiffPrefs } from '@/lib/diff-prefs';
import { DiffStat } from './chat/work-rows';
import { Empty } from './empty';
import { Spinner } from './ui/activity';
import { Button } from './ui/button';
import { Tip } from './ui/primitives';
import { LoadError, SkeletonRows } from './ui/loading';

const DiffView = React.lazy(() => import('./diff-view'));

/**
 * The Diff tab (design §6): a scope switcher (this turn · session · instance base · git HEAD), unified / split, the changed files (agent
 * edits ✎, outside edits ✋, new / deleted) with Accept and Revert in the session scope, and the selected file's diff.
 * Diffs are read-only; Edit opens the file in a file tab.
 */
export function DiffTab({ projectId }: { projectId: string }) {
    const trpc = useTRPC();
    const ui = useUi();
    // Unified / split is Settings › Diffs' layout; the toolbar toggle changes the setting, as the reference app's does.
    const split = useDiffPrefs().layout === 'split';
    const setDiffs = useMutation(trpc.settings.setDiffs.mutationOptions());
    const { chatId = '' } = useParams({ strict: false }) as { chatId?: string };
    const scope = ui.diffScope;
    const files = useQuery(trpc.diffs.files.queryOptions({ projectId, chatId, scope }));
    const list = files.data || [];
    const selected = list.find((f) => f.path === ui.diffPath) || list[0];
    const diff = useQuery({
        ...trpc.diffs.file.queryOptions({ projectId, chatId, scope, path: selected?.path || '' }),
        enabled: !!selected,
    });
    const accept = useMutation(trpc.diffs.accept.mutationOptions());
    const revert = useMutation(trpc.diffs.revert.mutationOptions());
    const scopes: { id: typeof scope; label: string }[] = [
        { id: 'turn', label: 'This turn' },
        { id: 'session', label: 'Session' },
        { id: 'instance', label: 'vs instance' },
        { id: 'head', label: 'vs git HEAD' },
    ];
    return (
        <div className="flex h-full flex-col">
            <div className="flex h-9 shrink-0 items-center gap-1 border-b px-2">
                <div className="inline-flex rounded-md bg-accent p-0.5">
                    {scopes.map((s) => (
                        <button
                            key={s.id}
                            onClick={() => setUi({ diffScope: s.id })}
                            className={cn(
                                'h-5 rounded px-2 text-2xs',
                                scope === s.id
                                    ? 'bg-background font-medium text-foreground shadow-xs/5'
                                    : 'text-muted-foreground hover:text-foreground'
                            )}
                        >
                            {s.label}
                        </button>
                    ))}
                </div>
                <span className="ms-auto" />
                <div className="inline-flex rounded-md bg-accent p-0.5">
                    {(['unified', 'split'] as const).map((v) => (
                        <button
                            key={v}
                            onClick={() => setDiffs.mutate({ layout: v === 'split' ? 'split' : 'stacked' })}
                            className={cn(
                                'h-5 rounded px-2 text-2xs capitalize',
                                split === (v === 'split')
                                    ? 'bg-background font-medium text-foreground shadow-xs/5'
                                    : 'text-muted-foreground hover:text-foreground'
                            )}
                        >
                            {v}
                        </button>
                    ))}
                </div>
            </div>
            {files.isLoading ? (
                <SkeletonRows count={6} detail label="Reading the changes…" className="p-1" />
            ) : files.error && !files.data ? (
                <LoadError title="Couldn't read the changes" error={files.error} onRetry={() => void files.refetch()} />
            ) : !list.length ? (
                scope === 'head' ? (
                    <NoHeadChanges projectId={projectId} />
                ) : (
                    <Empty icon={FileDiffIcon} title="No changes">
                        {scope === 'instance'
                            ? 'The files match the instance base (the last pull or push), or this folder has no base yet.'
                            : chatId
                              ? 'The agent’s edits in this chat show here, with undo.'
                              : 'Open a chat to see its changes.'}
                    </Empty>
                )
            ) : (
                <>
                    <div className="max-h-[40%] shrink-0 overflow-y-auto border-b py-1">
                        {list.map((f) => (
                            <div
                                key={f.path}
                                onClick={() => setUi({ diffPath: f.path })}
                                className={cn(
                                    'group mx-1 flex h-7 cursor-pointer items-center gap-2 rounded-md px-2 text-[13px]',
                                    f.path === selected?.path ? 'bg-accent' : 'hover:bg-accent/60'
                                )}
                            >
                                <Tip
                                    label={
                                        f.origin === 'outside'
                                            ? 'Changed outside Forge'
                                            : f.origin === 'git'
                                              ? 'git status'
                                              : 'Edited by the agent'
                                    }
                                >
                                    <span className="flex size-4 items-center justify-center text-icon-muted">
                                        {f.origin === 'outside' ? (
                                            <HandIcon className="size-3.5" />
                                        ) : (
                                            <SquarePenIcon className="size-3.5" />
                                        )}
                                    </span>
                                </Tip>
                                <span
                                    className={cn(
                                        'min-w-0 flex-1 truncate font-mono text-xs',
                                        f.status === 'deleted' && 'line-through opacity-70'
                                    )}
                                >
                                    {f.path}
                                </span>
                                {f.status !== 'modified' && (
                                    <span className="text-2xs text-muted-foreground">{f.status}</span>
                                )}
                                <DiffStat added={f.added} removed={f.removed} />
                                {scope === 'session' && chatId && (
                                    <span className="hidden items-center gap-1 group-hover:flex">
                                        <Button
                                            size="xs"
                                            variant="ghost-muted"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                revert.mutate({ projectId, chatId, path: f.path });
                                            }}
                                        >
                                            Revert
                                        </Button>
                                        <Button
                                            size="xs"
                                            variant="outline"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                accept.mutate({ projectId, chatId, path: f.path });
                                            }}
                                        >
                                            Accept
                                        </Button>
                                    </span>
                                )}
                            </div>
                        ))}
                    </div>
                    <div className="min-h-0 flex-1 overflow-auto">
                        {selected && (
                            <div className="flex h-8 items-center gap-2 border-b px-3 text-xs">
                                <span className="min-w-0 flex-1 truncate font-mono">{selected.path}</span>
                                {selected.status !== 'deleted' && (
                                    <Button size="xs" variant="ghost" onClick={() => openFileTab(selected.path)}>
                                        Edit
                                    </Button>
                                )}
                            </div>
                        )}
                        {diff.data ? (
                            <React.Suspense
                                fallback={
                                    <div className="flex h-20 items-center justify-center">
                                        <Spinner size="sm" muted />
                                    </div>
                                }
                            >
                                <DiffView
                                    path={diff.data.path}
                                    oldText={diff.data.old}
                                    newText={diff.data.new}
                                    split={split}
                                />
                            </React.Suspense>
                        ) : null}
                    </div>
                </>
            )}
        </div>
    );
}

/**
 * The empty "vs git HEAD" view: nothing changed, or why there is nothing to compare with (no commit yet, no
 * repository, git not answering).
 */
function NoHeadChanges({ projectId }: { projectId: string }) {
    const trpc = useTRPC();
    const head = useQuery(trpc.diffs.head.queryOptions({ projectId }));
    if (head.isLoading) return <SkeletonRows count={6} detail label="Reading the changes…" className="p-1" />;
    switch (head.data?.state) {
        case 'no-commits':
            return (
                <Empty icon={GitCommitHorizontalIcon} title="No commits yet">
                    This repository has no commit to compare with. Make the first one, and later changes show here.
                </Empty>
            );
        case 'no-repository':
            return (
                <Empty icon={FolderGit2Icon} title="Not a git repository">
                    This folder isn’t under git. Run git init and make a first commit to compare with it here. The
                    agent’s edits show under Session either way.
                </Empty>
            );
        case 'unavailable':
            return (
                <Empty icon={FolderGit2Icon} title="git didn’t answer">
                    {head.data.problem}
                </Empty>
            );
        default:
            return (
                <Empty icon={FileDiffIcon} title="No changes">
                    Nothing differs from git HEAD.
                </Empty>
            );
    }
}
