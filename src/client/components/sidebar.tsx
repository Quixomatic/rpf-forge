import * as React from 'react';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
    ChartNoAxesColumnIcon,
    ChevronDownIcon,
    FolderIcon,
    FolderOpenIcon,
    FolderPlusIcon,
    ListFilterIcon,
    ClockIcon,
    CheckIcon,
    PanelLeftIcon,
    SearchIcon,
    SettingsIcon,
    SquarePenIcon,
} from 'lucide-react';
import { useTRPC, type ProjectRow } from '@/lib/trpc';
import { setUi, useUi } from '@/lib/ui-state';
import { cn, isMac } from '@/lib/utils';
import { isDesktop } from '@/lib/desktop';
import { Button } from './ui/button';
import { Kbd, Tip } from './ui/primitives';
import { ForgeMark } from './brand';
import { ChatCard } from './sidebar-card';
import { MenuContent, MenuItem, MenuLabel, MenuRoot, MenuTrigger } from './ui/primitives';
import { SettingsLink } from '@/lib/settings-nav';
import { devDot } from './workspace-bar';
import { UpdateButton } from './update-button';
import { LoadError, SkeletonRows } from './ui/loading';

/**
 * The projects-and-chats sidebar (design §3.4): project groups with their chats, a search field, new chat, and the
 * footer (settings, usage, version). Resizable from its right edge; Ctrl/⌘+B collapses it.
 */
export function Sidebar() {
    const ui = useUi();
    const trpc = useTRPC();
    const projects = useQuery(trpc.projects.list.queryOptions());
    const [filter, setFilter] = React.useState('');
    const [searching, setSearching] = React.useState(false);
    const params = useParams({ strict: false }) as { projectId?: string; chatId?: string };

    const list = (projects.data || []).filter((p) => !filter || p.name.toLowerCase().includes(filter.toLowerCase()));

    return (
        <aside
            data-app-sidebar
            className="relative flex h-full shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground"
            style={{ width: ui.sidebarWidth }}
        >
            <div
                className={cn(
                    // In the desktop app the top bar drags the window, clear of macOS's traffic lights (lib/desktop.ts).
                    'flex h-[var(--topbar-h)] shrink-0 items-center gap-2 ps-[max(0.5rem,var(--desktop-leading-inset))] pe-2',
                    isDesktop && 'drag-region'
                )}
            >
                <Tip
                    label={
                        <span>
                            Hide sidebar <Kbd className="ml-1">{isMac ? '⌘' : 'Ctrl'} B</Kbd>
                        </span>
                    }
                >
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => setUi({ sidebarOpen: false })}
                        className="text-sidebar-icon"
                    >
                        <PanelLeftIcon />
                    </Button>
                </Tip>
                <ForgeMark className="h-[1.15em] w-auto" />
                <span className="-ms-1 text-sm font-medium tracking-tight">Forge</span>
            </div>
            <div className="flex items-center gap-1 px-2">
                {searching ? (
                    <input
                        autoFocus
                        value={filter}
                        onChange={(e) => setFilter(e.target.value)}
                        onBlur={() => !filter && setSearching(false)}
                        onKeyDown={(e) => e.key === 'Escape' && (setFilter(''), setSearching(false))}
                        placeholder="Search"
                        className="h-8 min-w-0 flex-1 rounded-md bg-sidebar-control px-2 text-sm outline-none placeholder:text-sidebar-muted-foreground"
                    />
                ) : (
                    <button
                        // The reference app's search row opens the command palette (projects, chats, actions).
                        onClick={() =>
                            window.dispatchEvent(new CustomEvent('forge:command', { detail: 'commandPalette.toggle' }))
                        }
                        className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover"
                    >
                        <SearchIcon className="size-4 text-sidebar-icon" />
                        Search
                        <Kbd className="ml-auto">{isMac ? '⌘' : 'Ctrl'} K</Kbd>
                    </button>
                )}
                <MenuRoot>
                    <Tip label="View">
                        <MenuTrigger
                            aria-label="Sidebar view"
                            className="inline-flex size-7 items-center justify-center rounded-md text-sidebar-icon outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground data-[popup-open]:bg-sidebar-row-hover"
                        >
                            <ListFilterIcon className="size-4" />
                        </MenuTrigger>
                    </Tip>
                    <MenuContent align="start" className="w-48">
                        <MenuLabel>Show chats</MenuLabel>
                        <MenuItem onClick={() => setUi({ sidebarView: 'recent' })}>
                            <ClockIcon /> <span className="flex-1">By recency</span>
                            {ui.sidebarView === 'recent' && <CheckIcon className="!text-foreground" />}
                        </MenuItem>
                        <MenuItem onClick={() => setUi({ sidebarView: 'projects' })}>
                            <FolderIcon /> <span className="flex-1">By project</span>
                            {ui.sidebarView === 'projects' && <CheckIcon className="!text-foreground" />}
                        </MenuItem>
                    </MenuContent>
                </MenuRoot>
                <Tip label="New project">
                    <button
                        type="button"
                        aria-label="New project"
                        onClick={() => setUi({ newProject: 'choose' })}
                        className="inline-flex size-7 items-center justify-center rounded-md text-sidebar-icon hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                    >
                        <FolderPlusIcon className="size-4" />
                    </button>
                </Tip>
                <NewChatButton projectId={params.projectId} />
            </div>

            <nav className="min-h-0 flex-1 overflow-y-auto p-2">
                {ui.sidebarView === 'recent' ? (
                    <RecentChats filter={filter} activeChat={params.chatId} />
                ) : (
                    <>
                        <SectionHeader label="Projects" count={projects.data?.length} />
                        {projects.isLoading && <SidebarSkeleton label="Loading projects…" />}
                        {projects.error && !projects.data && (
                            <LoadError
                                compact
                                title="Couldn't load the projects"
                                error={projects.error}
                                onRetry={() => void projects.refetch()}
                            />
                        )}
                        {projects.data && projects.data.length === 0 && (
                            <div className="py-6 text-center text-xs text-muted-foreground/60">
                                No projects yet
                                <div className="mt-2">
                                    <button
                                        type="button"
                                        onClick={() => setUi({ newProject: 'choose' })}
                                        className="inline-flex items-center gap-1 rounded-md border border-sidebar-border px-2 py-1 text-2xs text-sidebar-muted-foreground hover:text-sidebar-foreground"
                                    >
                                        <FolderPlusIcon className="size-3" /> New project
                                    </button>
                                </div>
                            </div>
                        )}
                        {list.map((p) => (
                            <ProjectGroup
                                key={p.id}
                                project={p}
                                activeProject={params.projectId}
                                activeChat={params.chatId}
                            />
                        ))}
                    </>
                )}
            </nav>

            <div className="flex items-center gap-0.5 px-2 pt-1 pb-2">
                <Tip label="Settings">
                    <SettingsLink
                        section="general"
                        className="inline-flex size-8 items-center justify-center rounded-md text-sidebar-muted-foreground/80 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                    >
                        <SettingsIcon className="size-4" />
                    </SettingsLink>
                </Tip>
                <Tip label="Usage">
                    <SettingsLink
                        section="usage"
                        className="inline-flex size-8 items-center justify-center rounded-md text-sidebar-muted-foreground/80 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                    >
                        <ChartNoAxesColumnIcon className="size-4" />
                    </SettingsLink>
                </Tip>
                <Tip label="All projects">
                    <Link
                        to="/"
                        className="inline-flex size-8 items-center justify-center rounded-md text-sidebar-muted-foreground/80 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                    >
                        <FolderOpenIcon className="size-4" />
                    </Link>
                </Tip>
                {/* The reference app's updater: periodic checks, install in place, restart. */}
                <UpdateButton />
            </div>
            <ResizeRail />
        </aside>
    );
}

/** "New chat" for the current project (or the first project). */
function NewChatButton({ projectId }: { projectId?: string }) {
    const trpc = useTRPC();
    const nav = useNavigate();
    const projects = useQuery(trpc.projects.list.queryOptions());
    const target = projectId || projects.data?.[0]?.id;
    return (
        <Tip label={<span>New chat {target ? '' : '(open a project first)'}</span>}>
            <Button
                variant="ghost"
                size="icon-sm"
                disabled={!target}
                onClick={() => target && nav({ to: '/p/$projectId', params: { projectId: target } })}
                className="text-sidebar-icon"
            >
                <SquarePenIcon />
            </Button>
        </Tip>
    );
}

/** A small section label with a hairline rule, as in the reference sidebar. */
function SectionHeader({ label, count }: { label: string; count?: number }) {
    return (
        <div className="flex h-8 items-center gap-2 px-2 text-xs font-medium text-sidebar-muted-foreground">
            {label}
            <span className="h-px flex-1 bg-sidebar-border/50" />
            {count ? <span className="tabular-nums">{count}</span> : null}
        </div>
    );
}

/** A project folder row and, when expanded, its chats. */
function ProjectGroup({
    project,
    activeProject,
    activeChat,
}: {
    project: ProjectRow;
    activeProject?: string;
    activeChat?: string;
}) {
    const trpc = useTRPC();
    const nav = useNavigate();
    const [open, setOpen] = React.useState(project.id === activeProject || !activeProject);
    React.useEffect(() => {
        if (project.id === activeProject) setOpen(true);
    }, [activeProject, project.id]);
    const chats = useQuery({ ...trpc.chats.list.queryOptions({ projectId: project.id }), enabled: open });
    const modelName = useModelNames();
    const pinChat = usePinChat();
    const running = project.running.length > 0;
    // Pinned chats first (the reference sidebar's pinned group), each part newest first as the server sorts.
    const ordered = [...(chats.data || [])].sort((a, b) => Number(b.pinned) - Number(a.pinned));
    return (
        <div className="mt-1 first:mt-0">
            <div
                role="button"
                tabIndex={0}
                onClick={() => setOpen(!open)}
                onKeyDown={(e) => e.key === 'Enter' && setOpen(!open)}
                className={cn(
                    'group flex h-8 cursor-default items-center gap-2.5 rounded-[var(--control-radius)] px-2.5 select-none hover:bg-sidebar-row-hover',
                    project.missing && 'opacity-60'
                )}
                title={project.path}
            >
                <FolderIcon className="size-4 text-sidebar-icon" />
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground/90">
                    {project.name}
                </span>
                {running && <span className="size-1.5 rounded-full bg-info" title="A chat is running" />}
                {project.dev !== 'idle' && (
                    <span
                        className={cn('size-1.5 rounded-full', devDot(project.dev))}
                        title={`Dev server: ${project.dev}`}
                    />
                )}
                {!open && chats.data?.length ? (
                    <span className="text-xs text-sidebar-muted-foreground tabular-nums group-hover:hidden">
                        {chats.data.length}
                    </span>
                ) : null}
                <button
                    title={`New chat in ${project.name}`}
                    onClick={(e) => {
                        e.stopPropagation();
                        nav({ to: '/p/$projectId', params: { projectId: project.id } });
                    }}
                    className="hidden size-6 items-center justify-center rounded-md text-muted-foreground group-hover:inline-flex hover:bg-sidebar-row-active hover:text-foreground"
                >
                    <SquarePenIcon className="size-3.5" />
                </button>
                <ChevronDownIcon
                    className={cn('size-3 text-sidebar-icon transition-transform', !open && '-rotate-90')}
                />
            </div>
            {open && (
                <div className="mt-0.5 flex flex-col gap-px">
                    {ordered.map((c) => (
                        <div key={c.id} className="ps-3.5">
                            <ChatCard
                                chat={{ ...c, projectId: project.id, modelName: modelName(c.model) }}
                                active={c.id === activeChat}
                                showProject={false}
                                onPin={(pinned) => pinChat(project.id, c.id, pinned)}
                            />
                        </div>
                    ))}
                    {chats.data && chats.data.length === 0 && (
                        <div className="h-8 ps-9 text-xs leading-8 text-sidebar-muted-foreground/70">No chats yet</div>
                    )}
                </div>
            )}
        </div>
    );
}

/** Loading placeholder rows. */
/**
 * The sidebar's rows while projects or chats load: folder rows with a label (the real rows' height).
 * @param props.label what is loading, for assistive tech
 */
function SidebarSkeleton({ label }: { label: string }) {
    return <SkeletonRows count={4} label={label} rowClassName="h-8 px-2.5" className="py-0.5" />;
}

/**
 * The drag rail on the sidebar's right edge: a 16px hit area with a 2px line on hover. Dragging below 75% of the
 * minimum collapses the sidebar; a double click resets the width.
 */
function ResizeRail() {
    const MIN = 208;
    const onDown = (e: React.PointerEvent) => {
        e.preventDefault();
        const move = (ev: PointerEvent) => {
            const max = Math.max(MIN, window.innerWidth - 640);
            if (ev.clientX < MIN * 0.75) setUi({ sidebarOpen: false });
            else setUi({ sidebarOpen: true, sidebarWidth: Math.min(max, Math.max(MIN, ev.clientX)) });
        };
        const up = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
            document.body.style.cursor = '';
        };
        document.body.style.cursor = 'col-resize';
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
    };
    return (
        <div
            onPointerDown={onDown}
            onDoubleClick={() => setUi({ sidebarWidth: 256 })}
            className="group absolute top-0 -right-2 z-10 flex h-full w-4 cursor-col-resize justify-center"
        >
            <div className="h-full w-0.5 transition-colors group-hover:bg-sidebar-border" />
        </div>
    );
}

/** Invalidates the project list (after opening a folder elsewhere). */
export function useRefreshProjects() {
    const trpc = useTRPC();
    const qc = useQueryClient();
    return () => qc.invalidateQueries({ queryKey: trpc.projects.list.queryKey() });
}

/** Opens a folder as a project and navigates to it. */
export function useOpenProject() {
    const trpc = useTRPC();
    const nav = useNavigate();
    const qc = useQueryClient();
    return useMutation(
        trpc.projects.open.mutationOptions({
            onSuccess: (p) => {
                qc.invalidateQueries({ queryKey: trpc.projects.list.queryKey() });
                nav({ to: '/p/$projectId', params: { projectId: p.id } });
            },
        })
    );
}

/** Model display names by connection + id (for the cards' meta line). */
function useModelNames() {
    const trpc = useTRPC();
    const models = useQuery(trpc.models.queryOptions());
    return (m: { connectionId: string; model: string } | null) => {
        if (!m) return '';
        const g = models.data?.find((x) => x.connectionId === m.connectionId);
        return g?.models.find((x) => x.id === m.model)?.name || m.model;
    };
}

/** The Recent view: every project's chats as cards, newest first. */
function RecentChats({ filter, activeChat }: { filter: string; activeChat?: string }) {
    const trpc = useTRPC();
    const recent = useQuery(trpc.chats.recent.queryOptions({ limit: 60 }));
    const pinChat = usePinChat();
    const list = (recent.data || [])
        .slice()
        .sort((a, b) => Number(b.pinned) - Number(a.pinned))
        .filter(
            (c) =>
                !filter ||
                c.title.toLowerCase().includes(filter.toLowerCase()) ||
                c.projectName.toLowerCase().includes(filter.toLowerCase())
        );
    if (recent.isLoading) return <SidebarSkeleton label="Loading chats…" />;
    if (recent.error && !recent.data)
        return (
            <LoadError
                compact
                title="Couldn't load the chats"
                error={recent.error}
                onRetry={() => void recent.refetch()}
            />
        );
    if (!list.length)
        return (
            <div className="py-6 text-center text-xs text-muted-foreground/60">
                {filter ? 'No matching chats' : 'No chats yet'}
            </div>
        );
    return (
        <div className="flex flex-col gap-px">
            {list.map((c) => (
                <ChatCard
                    key={c.id}
                    chat={c}
                    active={c.id === activeChat}
                    showProject
                    onPin={(pinned) => pinChat(c.projectId, c.id, pinned)}
                />
            ))}
        </div>
    );
}

/** Pins or unpins a chat (the row's hover action and pin indicator). */
function usePinChat() {
    const trpc = useTRPC();
    const mut = useMutation(trpc.chats.setPinned.mutationOptions());
    return (projectId: string, chatId: string, pinned: boolean) => mut.mutate({ projectId, chatId, pinned });
}
