import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Menu as M } from '@base-ui/react/menu';
import { ArrowLeftIcon, CheckIcon, ChevronRightIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { FileTypeIcon } from '@/lib/file-icons';
import { Spinner } from '#src/client/components/ui/activity';
import { Tip } from '#src/client/components/ui/primitives';

/**
 * The open file's path as breadcrumbs (the reference app's): the project, each folder, then the file in medium weight.
 * A folder crumb opens the Files tab at that folder; the chevron after a crumb opens a menu of that folder's contents,
 * where a folder steps in (with "Back to …"), and a file opens.
 */

const menuRow =
    'flex min-h-7 cursor-default items-center gap-2 rounded-sm px-2 py-1 text-sm outline-none select-none data-[disabled]:opacity-50 data-[highlighted]:bg-accent [&>svg]:size-4 [&>svg]:shrink-0';

/** The name shown for a path ('' is the project). */
const labelOf = (path: string, projectName: string) => path.slice(path.lastIndexOf('/') + 1) || projectName;

/**
 * The contents of one folder in a crumb's menu.
 * @param projectId the project
 * @param dir the folder shown ('' is the root)
 * @param root the crumb's own folder: "Back" stops there
 * @param currentFile the open file (checked in the list)
 */
function FolderMenu({
    projectId,
    projectName,
    dir,
    root,
    currentFile,
    onDir,
    onOpenFile,
}: {
    projectId: string;
    projectName: string;
    dir: string;
    root: string;
    currentFile: string;
    onDir: (dir: string) => void;
    onOpenFile: (path: string) => void;
}) {
    const trpc = useTRPC();
    const q = useQuery(trpc.files.tree.queryOptions({ projectId, path: dir }));
    const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : dir ? '' : null;
    const canGoBack =
        dir !== root && parent !== null && (root === '' || parent === root || parent.startsWith(root + '/'));
    return (
        <M.Popup
            className="glass max-h-[min(24rem,var(--available-height))] min-w-48 max-w-72 origin-[var(--transform-origin)] overflow-y-auto rounded-lg p-1 outline-none transition-[opacity,scale] duration-150 data-[ending-style]:scale-98 data-[ending-style]:opacity-0 data-[starting-style]:scale-98 data-[starting-style]:opacity-0"
            onKeyDown={(e) => {
                if (e.key !== 'ArrowLeft' || !canGoBack || parent === null) return;
                e.preventDefault();
                e.stopPropagation();
                onDir(parent);
            }}
        >
            {canGoBack && parent !== null && (
                <>
                    <M.Item className={menuRow} closeOnClick={false} onClick={() => onDir(parent)}>
                        <ArrowLeftIcon className="text-icon-muted" />
                        <span className="truncate">Back to {labelOf(parent, projectName)}</span>
                    </M.Item>
                    <M.Separator className="mx-2 my-1 h-px bg-border" />
                </>
            )}
            {q.isLoading ? (
                <M.Item className={menuRow} disabled>
                    <Spinner size="sm" muted />
                    Loading folder…
                </M.Item>
            ) : q.error ? (
                <M.Item className={menuRow} closeOnClick={false} onClick={() => q.refetch()}>
                    Retry loading folder
                </M.Item>
            ) : !q.data?.length ? (
                <M.Item className={menuRow} disabled>
                    This folder is empty.
                </M.Item>
            ) : (
                q.data.map((e) =>
                    e.type === 'dir' ? (
                        <M.Item key={e.path} className={menuRow} closeOnClick={false} onClick={() => onDir(e.path)}>
                            <FileTypeIcon path={e.path} kind="directory" />
                            <span className="min-w-0 flex-1 truncate" title={e.path}>
                                {e.name}
                            </span>
                            <ChevronRightIcon className="text-icon-muted" />
                        </M.Item>
                    ) : (
                        <M.Item
                            key={e.path}
                            className={menuRow}
                            aria-current={e.path === currentFile ? 'page' : undefined}
                            onClick={() => onOpenFile(e.path)}
                        >
                            <FileTypeIcon path={e.path} />
                            <span className="min-w-0 flex-1 truncate" title={e.path}>
                                {e.name}
                            </span>
                            {e.path === currentFile && <CheckIcon className="text-foreground" />}
                        </M.Item>
                    )
                )
            )}
        </M.Popup>
    );
}

/**
 * The chevron after a crumb, opening its folder's contents.
 * @param crumb the crumb's folder path ('' is the root)
 */
function CrumbMenu(props: {
    projectId: string;
    projectName: string;
    crumb: string;
    label: string;
    currentFile: string;
    onOpenFile: (path: string) => void;
}) {
    const [open, setOpen] = React.useState(false);
    const [dir, setDir] = React.useState(props.crumb);
    return (
        <M.Root
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                if (next) setDir(props.crumb);
            }}
        >
            <M.Trigger
                aria-label={`Browse ${props.label}`}
                className="relative mx-0.5 flex h-5 w-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground/60 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-[popup-open]:bg-accent data-[popup-open]:text-foreground"
            >
                <ChevronRightIcon className="size-3.5" />
            </M.Trigger>
            {open && (
                <M.Portal>
                    <M.Positioner side="bottom" align="start" sideOffset={4} className="z-50 outline-none">
                        <FolderMenu
                            projectId={props.projectId}
                            projectName={props.projectName}
                            dir={dir}
                            root={props.crumb}
                            currentFile={props.currentFile}
                            onDir={setDir}
                            onOpenFile={(p) => {
                                setOpen(false);
                                props.onOpenFile(p);
                            }}
                        />
                    </M.Positioner>
                </M.Portal>
            )}
        </M.Root>
    );
}

/**
 * The breadcrumbs.
 * @param path the open file
 * @param projectName the first crumb
 * @param onOpenFile opens a file from a crumb menu
 * @param onOpenFolder shows a folder (the Files tab at it)
 */
export function FileBreadcrumbs({
    projectId,
    projectName,
    path,
    onOpenFile,
    onOpenFolder,
}: {
    projectId: string;
    projectName: string;
    path: string;
    onOpenFile: (path: string) => void;
    onOpenFolder: (path: string) => void;
}) {
    const parts = path.split('/');
    // '' (the project), then every folder, then the file.
    const crumbs = ['', ...parts.map((_, i) => parts.slice(0, i + 1).join('/'))];
    const navRef = React.useRef<HTMLElement>(null);
    // Keep the file's crumb in view when the path is wider than the bar.
    React.useEffect(() => {
        navRef.current
            ?.querySelector('[data-current-file-crumb="true"]')
            ?.scrollIntoView({ block: 'nearest', inline: 'end' });
    }, [path]);
    return (
        <nav
            ref={navRef}
            aria-label="File path"
            className="flex h-full min-w-0 flex-1 items-center overflow-x-auto text-xs [scrollbar-width:none]"
        >
            <ol className="flex w-max items-center">
                {crumbs.map((c, i) => {
                    const current = i === crumbs.length - 1;
                    const label = labelOf(c, projectName);
                    return (
                        <li
                            key={c || 'project'}
                            className="flex shrink-0 items-center"
                            data-current-file-crumb={current}
                        >
                            {current ? (
                                <Tip label={c}>
                                    <span
                                        aria-current="page"
                                        className="block max-w-40 truncate rounded-sm px-0.5 font-medium text-foreground"
                                    >
                                        {label}
                                    </span>
                                </Tip>
                            ) : (
                                <Tip label={c || projectName}>
                                    <button
                                        type="button"
                                        onClick={() => onOpenFolder(c)}
                                        className={cn(
                                            'block max-w-40 cursor-pointer truncate rounded-sm px-0.5 text-left text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset'
                                        )}
                                    >
                                        {label}
                                    </button>
                                </Tip>
                            )}
                            {!current && (
                                <CrumbMenu
                                    projectId={projectId}
                                    projectName={projectName}
                                    crumb={c}
                                    label={label}
                                    currentFile={path}
                                    onOpenFile={onOpenFile}
                                />
                            )}
                        </li>
                    );
                })}
            </ol>
        </nav>
    );
}
