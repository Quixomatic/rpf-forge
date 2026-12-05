import * as React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckIcon, Code2Icon, CopyIcon, DownloadIcon, EyeIcon, FolderTreeIcon, WrapTextIcon } from 'lucide-react';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { openFileTab, setUi, useIsDark, useUi } from '@/lib/ui-state';
import {
    dismissFileSaveNotice,
    isFileSavePending,
    pendingFileText,
    resolveFileSave,
    useFileSaveNotice,
    useFileSaveProblem,
    type SaveProblem,
} from '@/lib/file-saves';
import { Markdown } from '#src/client/components/chat/markdown';
import { Button } from '#src/client/components/ui/button';
import { Tip } from '#src/client/components/ui/primitives';
import { FileBrowser } from './file-browser';
import { ExplorerPane } from './explorer-pane';
import { FileBreadcrumbs } from './breadcrumbs';
import { SUBHEADER_CLASS, SurfaceAction, SurfaceFailure, SurfaceLoading, SurfaceNotice } from './surface';

// The file surface itself loads lazily (right-panel.tsx), so the editor comes with it in one chunk.
import CodeSurface from './code-surface';
// The diff view (and its highlighter) only loads when a save conflict shows both versions.
const DiffView = React.lazy(() => import('#src/client/components/diff-view'));

/**
 * The file surface (the reference app's file preview panel): the open file on the left, the project's tree on the
 * right. With no file (the Files tab) the tree fills the panel.
 *
 * The subheader holds the breadcrumbs, then the actions the file allows: the rendered / source toggle (Markdown),
 * word wrap, copy contents, download (files the editor can't show) and the explorer toggle. The body is the editable
 * code view (autosaved; engine-owned files read-only), rendered Markdown, an image, or a state (loading, binary, too
 * large, an error that names the path it tried).
 */

const EXPLORER_KEY = 'forge.fileExplorerOpen';
const MARKDOWN_KEY = 'forge.renderMarkdown';

const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;
const MARKDOWN = /\.(md|mdx|markdown|mdown|mkd)$/i;

/** A boolean remembered in localStorage. */
function useStoredFlag(key: string, initial: boolean): [boolean, (v: boolean) => void] {
    const [value, setValue] = React.useState(() => {
        const v = localStorage.getItem(key);
        return v === null ? initial : v === 'true';
    });
    const set = React.useCallback(
        (v: boolean) => {
            setValue(v);
            localStorage.setItem(key, String(v));
        },
        [key]
    );
    return [value, set];
}

/** The raw-bytes URL of a project file (images, downloads). */
export const rawFileUrl = (projectId: string, path: string, download = false) =>
    `/api/files/${encodeURIComponent(projectId)}/raw?path=${encodeURIComponent(path)}${download ? '&download=1' : ''}`;

/** Starts a download of a project file. */
function download(projectId: string, path: string): void {
    const a = document.createElement('a');
    a.href = rawFileUrl(projectId, path, true);
    a.download = path.slice(path.lastIndexOf('/') + 1);
    a.click();
}

/**
 * The panel.
 * @param projectId the project
 * @param path the open file, or null for the tree on its own
 */
export function FilePanel({ projectId, path }: { projectId: string; path: string | null }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const dark = useIsDark();
    const ui = useUi();
    const project = useQuery(trpc.projects.get.queryOptions({ id: projectId }));
    const projectName = project.data?.name || 'Project';
    const image = !!path && IMAGE.test(path);
    const markdown = !!path && MARKDOWN.test(path);
    const fileKey = trpc.files.read.queryKey({ projectId, path: path || '' });
    const file = useQuery({
        ...trpc.files.read.queryOptions({ projectId, path: path || '' }),
        enabled: !!path && !image,
        // File events refetch it (lib/live.ts), and so does showing the tab or returning to the window, so a tab
        // never opens on an older copy; while a write is pending the editor's text wins over the disk.
        staleTime: Infinity,
        refetchOnMount: 'always',
        refetchOnWindowFocus: 'always',
    });
    const [explorerOpen, setExplorerOpen] = useStoredFlag(EXPLORER_KEY, true);
    const [renderMarkdown, setRenderMarkdown] = useStoredFlag(MARKDOWN_KEY, false);
    const [wrap, setWrap] = React.useState(true);
    const [copied, setCopied] = React.useState(false);
    const problem = useFileSaveProblem(projectId, path || '');
    const notice = useFileSaveNotice(projectId, path || '');
    const reveal = ui.fileReveal && ui.fileReveal.path === path ? ui.fileReveal : null;

    /**
     * Ctrl/Cmd+click on an import in the code view: its target (rpf-core's import rules, resolved by the server) opens
     * in a file tab, at the `declare module` line for the host kit and runtime.
     * @param specifier the import specifier
     */
    const openImport = (specifier: string) => {
        if (!path) return;
        qc.fetchQuery(trpc.files.resolveImport.queryOptions({ projectId, from: path, specifier }))
            .then((t) => {
                if (t) openFileTab(t.path, t.line);
                else
                    toast.info(`No file for ${specifier} in this project`, {
                        description: specifier.includes(':')
                            ? 'Records outside the project come from .forge/deps: refresh them with rpf types (or a pull).'
                            : undefined,
                    });
            })
            .catch((e) => toast.error(`Could not open ${specifier}`, { description: (e as Error).message }));
    };

    // The cache as it is now, not the observer's copy: a confirmed write updates the cache and clears the pending text
    // in one step, and the observer would hand the older read to the editor for a render in between.
    const d = (path && !image ? (qc.getQueryData(fileKey) as typeof file.data) : undefined) ?? file.data;
    const textual = !!d && !d.binary && !d.tooLarge;
    // A reveal shows the source (the line has to be visible) until the user toggles back.
    const rendered = markdown && renderMarkdown && textual && !reveal?.line;
    const showsRawText = !!path && !image && textual && !rendered;
    const pendingText = path ? pendingFileText(projectId, path) : null;
    const copyable = textual ? (pendingText ?? d!.content) : null;

    const refetch = () => qc.invalidateQueries({ queryKey: trpc.files.read.queryKey({ projectId, path: path || '' }) });
    const copy = async () => {
        if (copyable === null) return;
        try {
            await navigator.clipboard.writeText(copyable);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
        } catch (e) {
            toast.error('Could not copy file', { description: (e as Error).message });
        }
    };
    // A folder crumb shows the tree (the Files tab), revealing that folder.
    const openFolder = (folder: string) => {
        setUi({
            panelTab: 'files',
            closedTabs: (ui.closedTabs || []).filter((t) => t !== 'files'),
            fileReveal: folder ? { path: folder, line: null, id: Date.now() } : null,
        });
    };

    const tree = (
        <FileBrowser
            projectId={projectId}
            // The Files tab reveals a folder a breadcrumb asked for.
            selectedPath={path ?? ui.fileReveal?.path ?? null}
            revealId={path ? reveal?.id : ui.fileReveal?.id}
            onOpenFile={(p) => openFileTab(p)}
            onRefreshSelected={path && !image ? refetch : undefined}
        />
    );
    if (!path)
        return (
            <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
                <div className="flex min-h-0 flex-1 overflow-hidden">
                    <ExplorerPane resizable={false}>{tree}</ExplorerPane>
                </div>
            </div>
        );

    return (
        <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
            <div className={SUBHEADER_CLASS} data-surface-subheader>
                <FileBreadcrumbs
                    projectId={projectId}
                    projectName={projectName}
                    path={path}
                    onOpenFile={(p) => openFileTab(p)}
                    onOpenFolder={openFolder}
                />
                {markdown && textual && (
                    <SurfaceAction
                        label={rendered ? 'Show markdown source' : 'Show rendered markdown'}
                        pressed={rendered}
                        onPress={() => {
                            setRenderMarkdown(!rendered);
                            // Pressing it overrides a pending line reveal.
                            if (!rendered && reveal?.line) setUi({ fileReveal: { ...reveal, line: null } });
                        }}
                    >
                        {rendered ? <Code2Icon /> : <EyeIcon />}
                    </SurfaceAction>
                )}
                {showsRawText && (
                    <SurfaceAction
                        label={wrap ? 'Disable word wrap' : 'Enable word wrap'}
                        pressed={wrap}
                        onPress={() => setWrap(!wrap)}
                    >
                        <WrapTextIcon />
                    </SurfaceAction>
                )}
                {copyable !== null && copyable.length > 0 && (
                    <SurfaceAction label={copied ? 'Copied' : 'Copy contents'} onPress={copy}>
                        {copied ? <CheckIcon /> : <CopyIcon />}
                    </SurfaceAction>
                )}
                {!!d && (d.binary || d.tooLarge) && (
                    <SurfaceAction label="Save file" onPress={() => download(projectId, path)}>
                        <DownloadIcon />
                    </SurfaceAction>
                )}
                <SurfaceAction
                    label={explorerOpen ? 'Hide file explorer' : 'Show file explorer'}
                    pressed={explorerOpen}
                    onPress={() => setExplorerOpen(!explorerOpen)}
                >
                    <FolderTreeIcon />
                </SurfaceAction>
            </div>
            {textual && d!.readOnly && (
                <SurfaceNotice tone="muted">
                    Read-only: this file is owned by the workspace engine (pull and push update it).
                </SurfaceNotice>
            )}
            {problem?.kind === 'failed' && (
                <SurfaceNotice tone="error">
                    <span className="min-w-0 flex-1">Not saved: {problem.message}</span>
                    <Button size="xs" variant="outline" onClick={() => void resolveFileSave(projectId, path, 'disk')}>
                        Reload
                    </Button>
                    <Button size="xs" variant="outline" onClick={() => void resolveFileSave(projectId, path, 'retry')}>
                        Retry
                    </Button>
                </SurfaceNotice>
            )}
            {problem?.kind === 'conflict' && <ConflictNotice projectId={projectId} path={path} problem={problem} />}
            {notice === 'merged' && !problem && (
                <SurfaceNotice tone="muted">
                    <span className="min-w-0 flex-1">
                        The file changed on disk while you were editing: those changes are merged into yours.
                    </span>
                    <Button size="xs" variant="ghost" onClick={() => dismissFileSaveNotice(projectId, path)}>
                        Dismiss
                    </Button>
                </SurfaceNotice>
            )}
            {notice === 'markers' && !problem && (
                <SurfaceNotice tone="warning">
                    <span className="min-w-0 flex-1">
                        Resolve each <code className="font-mono">{'<<<<<<< yours … >>>>>>> on disk'}</code> block to
                        save: keep the lines you want and delete the markers. Nothing is written until they are gone.
                    </span>
                </SurfaceNotice>
            )}
            <div className="flex min-h-0 flex-1 overflow-hidden">
                <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                    {image ? (
                        <ImagePreview projectId={projectId} path={path} />
                    ) : file.isLoading ? (
                        <SurfaceLoading />
                    ) : file.error ? (
                        <div role="alert" className="flex min-h-0 flex-1 flex-col overflow-auto">
                            <div className="my-auto flex shrink-0 flex-col gap-3 px-6 py-6 text-center text-xs leading-relaxed">
                                <p className="text-destructive-foreground">
                                    {file.error.data?.code === 'NOT_FOUND'
                                        ? 'The file could not be accessed or read. It may be missing or inaccessible.'
                                        : file.error.data?.code === 'BAD_REQUEST'
                                          ? 'The requested path is outside the workspace.'
                                          : file.error.message}
                                </p>
                                <p className="text-muted-foreground">
                                    Attempted path
                                    <code className="block font-mono break-all text-foreground select-all">{path}</code>
                                </p>
                                <p className="text-muted-foreground">
                                    Workspace folder:{' '}
                                    <code className="font-mono break-all select-all">{project.data?.path || ''}</code>.
                                    Check the link's path or locate the file in Files.
                                </p>
                            </div>
                        </div>
                    ) : d && (d.binary || d.tooLarge) ? (
                        <SurfaceFailure
                            message={
                                <span className="text-muted-foreground">
                                    {d.binary
                                        ? 'The file is binary and cannot be displayed as text.'
                                        : `The file is ${(d.size / 1024 / 1024).toFixed(1)} MB, over the 2 MB the editor opens.`}{' '}
                                    <button
                                        type="button"
                                        onClick={() => download(projectId, path)}
                                        className="cursor-pointer text-foreground underline underline-offset-2"
                                    >
                                        Download it
                                    </button>
                                </span>
                            }
                        />
                    ) : d && rendered ? (
                        <div
                            className="min-h-0 flex-1 overflow-auto px-6 py-5"
                            tabIndex={-1}
                            onKeyDown={(e) => {
                                // Select all selects the rendered document, not the page.
                                if (
                                    (e.ctrlKey || e.metaKey) &&
                                    !e.shiftKey &&
                                    !e.altKey &&
                                    e.key.toLowerCase() === 'a'
                                ) {
                                    e.preventDefault();
                                    window.getSelection()?.selectAllChildren(e.currentTarget);
                                }
                            }}
                        >
                            <div className="mx-auto max-w-3xl">
                                <Markdown text={pendingText ?? d.content} />
                            </div>
                        </div>
                    ) : d ? (
                        <CodeSurface
                            key={`${path}:${dark ? 'dark' : 'light'}`}
                            projectId={projectId}
                            path={d.path}
                            // While a write is pending, a refetch must not replace the text being typed.
                            contents={isFileSavePending(projectId, path) ? (pendingText ?? d.content) : d.content}
                            hash={d.hash}
                            readOnly={!!d.readOnly}
                            dark={dark}
                            wrap={wrap}
                            revealLine={reveal?.line ?? null}
                            revealId={reveal?.id ?? 0}
                            onOpenImport={openImport}
                        />
                    ) : null}
                </div>
                {explorerOpen && <ExplorerPane resizable>{tree}</ExplorerPane>}
            </div>
        </div>
    );
}

/**
 * A save conflict: the file changed on disk while the user edited it, and both changed the same lines. The diff
 * from the version on disk to the user's text is always shown, so "Keep mine" never replaces newer content blindly:
 * red lines are what it would remove from the file, green lines what it would add.
 * @param projectId the project
 * @param path the file
 * @param problem the conflict (both versions)
 */
function ConflictNotice({
    projectId,
    path,
    problem,
}: {
    projectId: string;
    path: string;
    problem: Extract<SaveProblem, { kind: 'conflict' }>;
}) {
    return (
        <div className="flex max-h-[45%] shrink-0 flex-col border-b border-warning/20 bg-warning/8">
            <SurfaceNotice tone="warning">
                <span className="min-w-0 flex-1">
                    This file changed on disk while you were editing, and both changed the same lines. Your edits are
                    not saved yet. Below: the file on disk (red) against your version (green).
                </span>
                <Tip label="Drop your unsaved edits and show the file as it is on disk">
                    <Button size="xs" variant="outline" onClick={() => void resolveFileSave(projectId, path, 'disk')}>
                        Use disk version
                    </Button>
                </Tip>
                <Tip label="Put both versions in the editor between conflict markers, to keep the lines you want">
                    <Button
                        size="xs"
                        variant="outline"
                        onClick={() => void resolveFileSave(projectId, path, 'markers')}
                    >
                        Merge by hand
                    </Button>
                </Tip>
                <Tip label="Save your version over the file on disk: the red lines below are removed">
                    <Button size="xs" variant="outline" onClick={() => void resolveFileSave(projectId, path, 'mine')}>
                        Keep mine
                    </Button>
                </Tip>
            </SurfaceNotice>
            <div className="min-h-0 overflow-auto bg-background">
                <React.Suspense fallback={<SurfaceLoading />}>
                    <DiffView path={path} oldText={problem.disk} newText={problem.mine} />
                </React.Suspense>
            </div>
        </div>
    );
}

/**
 * An image file, centered and scaled down to fit, on the panel (the reference app's image preview).
 * @param projectId the project
 * @param path the image
 */
function ImagePreview({ projectId, path }: { projectId: string; path: string }) {
    const [state, setState] = React.useState<'loading' | 'ok' | 'error'>('loading');
    // The file changes on disk → a new URL (the server doesn't cache it, but the browser would).
    const [nonce, setNonce] = React.useState(0);
    const src = `${rawFileUrl(projectId, path)}&v=${nonce}`;
    if (state === 'error')
        return (
            <SurfaceFailure
                message="Unable to load workspace image."
                onRetry={() => {
                    setState('loading');
                    setNonce((n) => n + 1);
                }}
            />
        );
    return (
        <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
            {state === 'loading' && <SurfaceLoading className="absolute inset-0" />}
            <img
                src={src}
                alt={path}
                onLoad={() => setState('ok')}
                onError={() => setState('error')}
                className={cn('max-h-full max-w-full object-contain', state !== 'ok' && 'invisible')}
            />
        </div>
    );
}
