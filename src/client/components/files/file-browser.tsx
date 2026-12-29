import * as React from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileTree, useFileTree, useFileTreeSearch, useFileTreeSelector } from '@pierre/trees/react';
import type {
    ContextMenuItem as TreeMenuItem,
    FileTreeDirectoryHandle,
    FileTreeItemHandle,
    GitStatusEntry,
} from '@pierre/trees';
import { ChevronsDownUpIcon, ChevronsUpDownIcon, RefreshCwIcon } from 'lucide-react';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc';
import { levelState } from '@/lib/file-tree-levels';
import { cn } from '@/lib/utils';
import { useIsDark } from '@/lib/ui-state';
import { FILE_ICONS } from '@/lib/file-icons';
import { insertIntoComposer } from '@/lib/review-comments';
import { serializeFileLink } from '@/lib/composer-triggers';
import { Tip } from '#src/client/components/ui/primitives';
import { PointMenu, type PointMenuItem } from './surface';
import { LoadError, SkeletonRows } from '#src/client/components/ui/loading';

/**
 * The project's file tree (the reference app's file browser): `@pierre/trees` with its complete colored icon set,
 * compact rows, folders loaded one level at a time as they open, a search field that finds files anywhere in the
 * project, refresh and expand / collapse all, git status on rows, and a right-click menu (Copy path, Copy mention,
 * Add to chat, Download). Selecting a file opens it in its own tab. It's the Files tab on its own, and the explorer
 * column beside an open file.
 */

/**
 * A shade of the tree's text color (the panel's foreground), so rows read correctly in light and dark themes alike.
 * @param percent how much of the text color shows through
 */
const textTint = (percent: number) => `color-mix(in srgb, currentColor ${percent}%, transparent)`;

/**
 * CSS injected into the tree's shadow root. The --trees-*-override variables are @pierre/trees' theming hooks: rows sit
 * on the panel (no background of their own), hover and selection are faint tints with our rounded corners, and the
 * text uses the app's font at the sidebar's 12px. Long names end in a plain ellipsis instead of the library's own
 * truncation marker.
 */
const TREE_CSS = `
  :host {
    --trees-font-family-override: var(--font-sans);
    --trees-font-size-override: 0.75rem;
    --trees-bg-override: transparent;
    --trees-hover-bg-override: ${textTint(7)};
    --trees-selected-bg-override: ${textTint(12)};
    --trees-border-color-override: ${textTint(14)};
  }
  button[data-type='item'],
  button[data-type='item']::before {
    border-radius: var(--radius-md);
  }
  [data-truncate-marker] {
    display: none;
  }
  [data-truncate-content='visible'] {
    text-overflow: ellipsis;
    overflow: hidden;
  }
`;

/** Porcelain status → the tree's git status. */
function gitStatus(code: string): GitStatusEntry['status'] | null {
    if (code === '??') return 'untracked';
    if (code.includes('A')) return 'added';
    if (code.includes('D')) return 'deleted';
    if (code.includes('R')) return 'renamed';
    if (code === '!!') return 'ignored';
    return code ? 'modified' : null;
}

interface Entry {
    path: string;
    kind: 'file' | 'directory';
    git?: string;
}

/** Narrows a tree item to a folder (method results don't narrow the union on their own). */
const asDir = (item: FileTreeItemHandle | null): FileTreeDirectoryHandle | null =>
    item && item.isDirectory() ? (item as FileTreeDirectoryHandle) : null;

/** A tree id: folders end in a slash. */
const treeId = (e: Pick<Entry, 'path' | 'kind'>) => (e.kind === 'directory' ? `${e.path}/` : e.path);

/** Where the tree's expanded folders are remembered per project. */
const expandedKey = (projectId: string) => `forge.files.expanded:${projectId}`;

/** Reads the remembered expanded folders (tree ids). */
function readExpanded(projectId: string): string[] {
    try {
        const v = JSON.parse(localStorage.getItem(expandedKey(projectId)) || '[]');
        return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
    } catch {
        return [];
    }
}

/**
 * The file tree.
 * @param projectId the project
 * @param selectedPath the open file (selected and revealed), or null
 * @param revealId changes each time the same file is opened again, to reveal it again
 * @param onOpenFile opens a file (root-relative path)
 * @param onRefreshSelected reloads the open file too when Refresh is pressed
 */
export function FileBrowser({
    projectId,
    selectedPath,
    revealId,
    onOpenFile,
    onRefreshSelected,
}: {
    projectId: string;
    selectedPath: string | null;
    revealId?: number;
    onOpenFile: (path: string) => void;
    onRefreshSelected?: () => void;
}) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const dark = useIsDark();
    const project = useQuery(trpc.projects.get.queryOptions({ id: projectId }));
    // Folders listed so far ('' is the root); each is one live query, refreshed by the server's file events.
    const [loaded, setLoaded] = React.useState<string[]>(() => ['']);
    const load = React.useCallback((dir: string) => setLoaded((cur) => (cur.includes(dir) ? cur : [...cur, dir])), []);
    const levels = useQueries({
        queries: loaded.map((dir) => trpc.files.tree.queryOptions({ projectId, path: dir })),
        combine: levelState,
    });
    const [query, setQuery] = React.useState('');
    const [debounced, setDebounced] = React.useState('');
    React.useEffect(() => {
        const t = setTimeout(() => setDebounced(query.trim()), 200);
        return () => clearTimeout(t);
    }, [query]);
    const search = useQuery({
        ...trpc.files.search.queryOptions({ projectId, query: debounced.slice(0, 256) }),
        enabled: !!debounced,
    });
    const searchPending = !!query.trim() && (query.trim() !== debounced || search.isFetching);

    // Every entry known: the listed folders, plus search hits and their parent folders while searching.
    const entries = React.useMemo(() => {
        const map = new Map<string, Entry>();
        for (const level of levels.data)
            for (const e of level || [])
                map.set(e.path, { path: e.path, kind: e.type === 'dir' ? 'directory' : 'file', git: e.git });
        if (debounced && search.data)
            for (const hit of search.data.entries) {
                if (!map.has(hit.path)) map.set(hit.path, { path: hit.path, kind: hit.kind });
                const parts = hit.path.split('/');
                for (let i = 1; i < parts.length; i++) {
                    const dir = parts.slice(0, i).join('/');
                    if (!map.has(dir)) map.set(dir, { path: dir, kind: 'directory' });
                }
            }
        return [...map.values()];
    }, [levels, debounced, search.data]);
    const kinds = React.useMemo(() => new Map(entries.map((e) => [e.path, e.kind] as const)), [entries]);
    const kindsRef = React.useRef(kinds);
    kindsRef.current = kinds;
    const directories = React.useMemo(() => entries.filter((e) => e.kind === 'directory').map(treeId), [entries]);
    const ready = levels.ready;
    const error = levels.error || search.error?.message || '';

    // Right-click menu: the tree reports the row; the pointer position comes from the captured contextmenu event.
    const pointer = React.useRef<{ x: number; y: number; at: number } | null>(null);
    const [menu, setMenu] = React.useState<{ at: { x: number; y: number }; item: TreeMenuItem } | null>(null);
    const syncing = React.useRef(false);
    const pickedInTree = React.useRef<string | null>(null);

    const { model } = useFileTree({
        composition: {
            contextMenu: {
                triggerMode: 'right-click',
                onOpen: (item, context) => {
                    const p = pointer.current;
                    const fresh = p !== null && performance.now() - p.at < 1000;
                    const rect = context.anchorElement.getBoundingClientRect();
                    context.close({ restoreFocus: !fresh });
                    setMenu({ at: fresh ? { x: p.x, y: p.y } : { x: rect.left, y: rect.bottom }, item });
                },
            },
        },
        dragAndDrop: false,
        density: 'compact',
        fileTreeSearchMode: 'hide-non-matches',
        flattenEmptyDirectories: true,
        initialExpansion: 'closed',
        icons: FILE_ICONS,
        onSelectionChange: (paths) => {
            if (syncing.current) return;
            const picked = paths.at(-1)?.replace(/\/$/, '');
            if (picked && kindsRef.current.get(picked) === 'file') {
                pickedInTree.current = picked;
                onOpenFile(picked);
            }
        },
        paths: [],
        search: false,
        unsafeCSS: TREE_CSS,
    });
    const treeSearch = useFileTreeSearch(model);

    // Push the known paths into the tree: the first time as a reset, then as add / remove batches.
    const previous = React.useRef<string[] | null>(null);
    const expanded = React.useRef(new Set<string>());
    const [pendingExpanded] = React.useState(() => new Set(readExpanded(projectId)));
    React.useEffect(() => {
        if (!ready) return;
        const ids = entries.map(treeId).sort();
        const before = previous.current;
        previous.current = ids;
        if (before === null) {
            model.resetPaths(ids);
            return;
        }
        const was = new Set(before);
        const now = new Set(ids);
        const ops = [
            ...ids.filter((id) => !was.has(id)).map((path) => ({ type: 'add' as const, path })),
            ...before.filter((id) => !now.has(id)).map((path) => ({ type: 'remove' as const, path, recursive: true })),
        ];
        if (ops.length) model.batch(ops);
    }, [entries, ready, model]);

    // Git status on file rows (the tree marks folders that contain changes itself).
    React.useEffect(() => {
        const status: GitStatusEntry[] = [];
        for (const e of entries) {
            if (e.kind !== 'file' || !e.git) continue;
            const s = gitStatus(e.git);
            if (s) status.push({ path: e.path, status: s });
        }
        model.setGitStatus(status);
    }, [entries, model]);

    // Opening a folder lists it; remembered folders reopen as their parents load.
    React.useEffect(() => {
        const sync = () => {
            if (model.isSearchOpen()) return;
            let changed = false;
            for (const id of directories) {
                const item = asDir(model.getItem(id));
                if (!item) continue;
                if (pendingExpanded.delete(id)) item.expand();
                if (item.isExpanded()) {
                    if (!expanded.current.has(id)) {
                        expanded.current.add(id);
                        changed = true;
                    }
                    load(id.slice(0, -1));
                } else if (expanded.current.delete(id)) changed = true;
            }
            if (changed)
                localStorage.setItem(expandedKey(projectId), JSON.stringify([...expanded.current, ...pendingExpanded]));
        };
        sync();
        return model.subscribe(sync);
    }, [directories, model, load, projectId, pendingExpanded]);

    // The open file: load its folders, then expand, select and scroll to it (only when it wasn't picked here).
    React.useEffect(() => {
        if (!selectedPath) return;
        const parts = selectedPath.split('/');
        for (let i = 1; i < parts.length; i++) load(parts.slice(0, i).join('/'));
        if (kindsRef.current.get(selectedPath) === 'directory') load(selectedPath);
    }, [selectedPath, revealId, load, kinds]);
    const handled = React.useRef<string>('');
    React.useEffect(() => {
        if (!selectedPath || !ready) return;
        const key = `${selectedPath}#${revealId ?? 0}`;
        if (handled.current === key) return;
        // A folder (a breadcrumb's) has a trailing-slash id.
        const isDir = kindsRef.current.get(selectedPath) === 'directory';
        const id = isDir ? `${selectedPath}/` : selectedPath;
        const item = model.getItem(id);
        if (!item) return;
        handled.current = key;
        if (pickedInTree.current === selectedPath) {
            pickedInTree.current = null;
            return;
        }
        syncing.current = true;
        setQuery('');
        model.closeSearch();
        for (const p of model.getSelectedPaths()) model.getItem(p)?.deselect();
        const parts = selectedPath.split('/');
        for (let i = 1; i < parts.length; i++) {
            asDir(model.getItem(`${parts.slice(0, i).join('/')}/`))?.expand();
        }
        asDir(item)?.expand();
        item.select();
        model.scrollToPath(id, { focus: false, offset: 'center' });
        queueMicrotask(() => {
            syncing.current = false;
        });
    }, [selectedPath, revealId, ready, entries, model]);

    const onSearch = (value: string) => {
        setQuery(value);
        if (!value.trim()) treeSearch.close();
        else treeSearch.setValue(value);
    };
    const searchRef = React.useRef<HTMLInputElement>(null);
    const allExpanded = useFileTreeSelector(
        model,
        (m) =>
            directories.length > 0 &&
            directories.every((id) => {
                return !!asDir(m.getItem(id))?.isExpanded();
            })
    );
    const toggleAll = () => {
        const open = !allExpanded;
        for (const id of directories) {
            const item = asDir(model.getItem(id));
            if (item) open ? item.expand() : item.collapse();
        }
    };
    const refresh = () => {
        for (const dir of loaded)
            qc.invalidateQueries({ queryKey: trpc.files.tree.queryKey({ projectId, path: dir }) });
        if (debounced) search.refetch();
        onRefreshSelected?.();
    };
    const refreshing = levels.refreshing;
    const noMatches = !!treeSearch.value.trim() && treeSearch.matchingPaths.length === 0;

    const menuItems: PointMenuItem[] = menu
        ? [
              ...(menu.item.kind === 'file' ? [{ id: 'download', label: 'Download' }] : []),
              { id: 'copy-path', label: 'Copy path' },
              { id: 'copy-mention', label: 'Copy mention' },
              { id: 'add-to-chat', label: 'Add to chat' },
          ]
        : [];
    const pick = async (id: string) => {
        if (!menu) return;
        const rel = menu.item.path.replace(/\/$/, '');
        // A mention is a markdown file link, which the composer draws as a file chip (a bare @path stays text).
        const mention = serializeFileLink(rel);
        setMenu(null);
        try {
            if (id === 'download') {
                const a = document.createElement('a');
                a.href = `/api/files/${encodeURIComponent(projectId)}/raw?path=${encodeURIComponent(rel)}&download=1`;
                a.download = rel.slice(rel.lastIndexOf('/') + 1);
                a.click();
            } else if (id === 'copy-path') {
                const root = project.data?.path || '';
                const sep = root.includes('\\') ? '\\' : '/';
                await navigator.clipboard.writeText(root ? `${root}${sep}${rel.split('/').join(sep)}` : rel);
            } else if (id === 'copy-mention') {
                await navigator.clipboard.writeText(mention);
            } else if (id === 'add-to-chat') {
                if (!insertIntoComposer(`${mention} `))
                    toast.error('Unable to add to chat', {
                        description: 'Open a chat for this project and try again.',
                    });
            }
        } catch (e) {
            toast.error(id === 'copy-path' ? 'Failed to copy path' : 'Failed to copy mention', {
                description: (e as Error).message,
            });
        }
    };

    return (
        <div
            className="flex min-h-0 flex-1 flex-col bg-background"
            data-file-browser-panel={projectId}
            onContextMenuCapture={(e) => {
                pointer.current = { x: e.clientX, y: e.clientY, at: performance.now() };
            }}
            onKeyDown={(e) => {
                // Ctrl/Cmd+F in the tree jumps to its search field.
                if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
                    e.preventDefault();
                    searchRef.current?.focus();
                    searchRef.current?.select();
                }
            }}
        >
            <div className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2">
                <Tip label={refreshing ? 'Refreshing…' : 'Refresh files'}>
                    <button
                        type="button"
                        aria-label="Refresh workspace files"
                        onClick={refresh}
                        className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-icon-muted hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    >
                        <RefreshCwIcon className={cn('size-3.5', refreshing && 'animate-spin')} />
                    </button>
                </Tip>
                <input
                    ref={searchRef}
                    type="text"
                    role="searchbox"
                    name="project-files-search"
                    aria-label={`Search ${project.data?.name || 'project'} files`}
                    placeholder="Search files"
                    spellCheck={false}
                    value={query}
                    onChange={(e) => onSearch(e.target.value)}
                    onKeyDown={(e) => {
                        if (e.key !== 'Escape' || e.nativeEvent.isComposing) return;
                        if (query) {
                            e.preventDefault();
                            e.stopPropagation();
                            onSearch('');
                            return;
                        }
                        e.currentTarget.blur();
                    }}
                    className="h-7 min-w-0 flex-1 rounded-md bg-transparent px-2 text-xs text-foreground outline-none placeholder:text-muted-foreground hover:bg-accent/50 focus-visible:bg-accent/50"
                />
                {directories.length > 0 && (
                    <Tip label={allExpanded ? 'Collapse all folders' : 'Expand all folders'}>
                        <button
                            type="button"
                            aria-label={allExpanded ? 'Collapse all folders' : 'Expand all folders'}
                            onClick={toggleAll}
                            className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-icon-muted hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                        >
                            {allExpanded ? (
                                <ChevronsDownUpIcon className="size-3.5" />
                            ) : (
                                <ChevronsUpDownIcon className="size-3.5" />
                            )}
                        </button>
                    </Tip>
                )}
            </div>
            {error && <LoadError compact title={`Couldn't list the files: ${error}`} error={error} onRetry={refresh} />}
            {!!query.trim() && search.data?.truncated && !searchPending && (
                <div className="px-3 py-1 text-xs text-muted-foreground">
                    More matches available. Refine your search.
                </div>
            )}
            {(!ready || searchPending) &&
                (entries.length > 0 && !noMatches ? (
                    <div role="status" className="sr-only">
                        Loading files…
                    </div>
                ) : error ? null : (
                    // The tree's rows: folders first, a few nested files, as the Explorer lays them out.
                    <SkeletonRows
                        count={9}
                        label="Loading files…"
                        rowClassName="h-6 px-3"
                        indent={[12, 12, 28, 28, 28, 12, 12, 12, 12]}
                    />
                ))}
            {noMatches ? (
                ready && !searchPending && !error ? (
                    <div role="status" className="px-3 py-4 text-xs text-muted-foreground">
                        No matching files.
                    </div>
                ) : null
            ) : (
                <FileTree
                    model={model}
                    aria-label={`${project.data?.name || 'Project'} files`}
                    className="min-h-0 flex-1 overflow-hidden"
                    style={
                        {
                            colorScheme: dark ? 'dark' : 'light',
                            '--trees-fg-override': 'var(--foreground)',
                            '--trees-fg-muted-override': 'var(--muted-foreground)',
                            '--trees-status-ignored-override': 'var(--muted-foreground)',
                        } as React.CSSProperties
                    }
                    onClickCapture={(e) => {
                        // The tree reports no change when its only selected row is clicked again: reopen it then.
                        if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey)
                            return;
                        const sel = model.getSelectedPaths();
                        const only = sel.length === 1 ? sel[0] : undefined;
                        if (!only || kindsRef.current.get(only) !== 'file') return;
                        const onRow = e.nativeEvent
                            .composedPath()
                            .some((n) => n instanceof HTMLElement && n.getAttribute('data-item-path') === only);
                        if (!onRow) return;
                        pickedInTree.current = only;
                        onOpenFile(only);
                    }}
                    onPointerOver={(e) => {
                        // Clipped names get their full path as a native tooltip (the tree can't scroll sideways).
                        const row = e.nativeEvent
                            .composedPath()
                            .find(
                                (n): n is HTMLElement =>
                                    n instanceof HTMLElement && n.matches("button[data-type='item']")
                            );
                        if (!row) return;
                        const label = row.getAttribute('aria-label');
                        const clipped = Array.from(
                            row.querySelectorAll<HTMLElement>("[data-truncate-content='visible']")
                        ).some((el) => el.scrollWidth > el.clientWidth);
                        if (label && clipped) row.title = label;
                        else row.removeAttribute('title');
                    }}
                />
            )}
            <PointMenu at={menu?.at ?? null} items={menuItems} onPick={pick} onClose={() => setMenu(null)} />
        </div>
    );
}
