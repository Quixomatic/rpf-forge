import * as React from 'react';
import { Dialog as SheetDialog } from '@base-ui/react/dialog';
import { useQueries } from '@tanstack/react-query';
import {
    AppWindowIcon,
    BotIcon,
    CircleAlertIcon,
    FileDiffIcon,
    FolderTreeIcon,
    GitCompareArrowsIcon,
    LibraryBigIcon,
    ListChecksIcon,
    MousePointerClickIcon,
    PlusIcon,
    XIcon,
    SquareTerminalIcon,
    UploadIcon,
    type LucideIcon,
} from 'lucide-react';
import { fileOfTab, setUi, subOfTab, useUi, type PanelTab, type PanelTabId } from '@/lib/ui-state';
import { useTRPC } from '@/lib/trpc';
import { SubagentPane } from './chat/subagents';
import { Timeline } from './chat/timeline';
import { flushFileSave, isFileSavePending, useFileSaves } from '@/lib/file-saves';
import { FileTypeIcon } from '@/lib/file-icons';
import { cn } from '@/lib/utils';
import { Empty } from './empty';
import { AgentTab } from './agent-tab';
import { TerminalPanel } from './terminal-panel';
import { DiffTab } from './diff-tab';
import { PointMenu, type PointMenuItem } from './files/surface';
import { PlanTab } from './plan-tab';
import { ReferencesTab } from './references-tab';
import { CompareTab } from './compare-tab';
import { BuildPlanTab, usePanelPlans } from './build-plan-tab';
import { Preview, type DevInfo } from './preview';
import { Button } from './ui/button';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from './ui/primitives';

/**
 * The right panel (design §3.4): tabs for Preview, Agent, Diff, Files, References, Compare, Terminal, Problems and
 * Push plan, resizable from its left edge. Tabs fill in phase by phase; each shows what it will hold until then.
 * While the chat (or the project) has plans, a Build plan tab is pinned first (.plans/forge-portal-builder.md §6.4):
 * it has no close button and goes away with the plans.
 */

/** The pinned Build plan tab (shown only while there are plans). */
const BUILD_TAB = { id: 'build' as PanelTab, label: 'Build plan', icon: ListChecksIcon };

const TABS: { id: PanelTab; label: string; icon: LucideIcon }[] = [
    { id: 'preview', label: 'Preview', icon: AppWindowIcon },
    { id: 'agent', label: 'Agent', icon: MousePointerClickIcon },
    { id: 'diff', label: 'Diff', icon: FileDiffIcon },
    { id: 'files', label: 'Files', icon: FolderTreeIcon },
    { id: 'refs', label: 'References', icon: LibraryBigIcon },
    { id: 'compare', label: 'Compare', icon: GitCompareArrowsIcon },
    { id: 'terminal', label: 'Terminal', icon: SquareTerminalIcon },
    { id: 'problems', label: 'Problems', icon: CircleAlertIcon },
    { id: 'plan', label: 'Push plan', icon: UploadIcon },
];

/** Tab bodies that are not built yet. */
const LATER: Partial<Record<PanelTab, { icon: LucideIcon; title: string; text: string }>> = {
    agent: {
        icon: MousePointerClickIcon,
        title: 'The agent’s browser',
        text: 'A live view of the read-only browser the agent uses to look at and click through the portal.',
    },
    diff: {
        icon: FileDiffIcon,
        title: 'No changes yet',
        text: 'Every edit the agent makes shows here, per turn or for the session, with undo.',
    },
    files: { icon: FolderTreeIcon, title: 'Files', text: 'The project tree, with changed files marked.' },
    terminal: {
        icon: SquareTerminalIcon,
        title: 'Terminal',
        text: 'Your shell in the project folder, and live views of the agent’s commands.',
    },
    problems: {
        icon: CircleAlertIcon,
        title: 'No problems',
        text: 'Compile errors, missing components and console errors from the preview show here.',
    },
    plan: {
        icon: UploadIcon,
        title: 'No push plan',
        text: 'Check and plan a push to the instance; every push is reviewed in a dialog before it runs.',
    },
};

/**
 * Closes right panel tabs. When the active one goes, its neighbor takes over (the next tab, else the previous); closing
 * every open tab closes the panel instead, as the reference app's panel does when its last surface goes. A file tab's
 * pending write is flushed as it closes.
 * @param ids the tabs to close
 * @param open the tabs open now, in order (fixed tabs, then file tabs)
 * @param active the active tab
 * @param closed the fixed tabs closed before
 * @param files the open file tabs' paths
 * @param projectId the project (to flush file saves)
 * @param subsOpen the open sub-agent tabs' child chat ids
 */
function closeTabs(
    ids: PanelTabId[],
    open: PanelTabId[],
    active: PanelTabId,
    closed: PanelTab[],
    files: string[],
    projectId: string,
    subsOpen: string[] = []
) {
    const gone = new Set(ids);
    for (const id of ids) {
        const f = fileOfTab(id);
        if (f) flushFileSave(projectId, f);
    }
    const rest = open.filter((t) => !gone.has(t));
    const fixed = ids.filter((t) => !fileOfTab(t) && !subOfTab(t)) as PanelTab[];
    const nextFiles = files.filter((f) => !gone.has(`file:${f}`));
    // Sub-agent tabs close like file tabs: their chat stays (it belongs to the parent), only the tab goes.
    const openSubagents = subsOpen.filter((c) => !gone.has(`sub:${c}`));
    if (!rest.length)
        return setUi({ panelOpen: false, openFiles: nextFiles, openSubagents, closedTabs: [...closed, ...fixed] });
    let next = active;
    if (gone.has(active)) {
        // The first surviving tab at or after the active one's place, else the last one before it.
        const i = open.indexOf(active);
        next =
            open.slice(i).find((t) => !gone.has(t)) ??
            open
                .slice(0, i)
                .reverse()
                .find((t) => !gone.has(t))!;
    }
    setUi({ closedTabs: [...closed, ...fixed], openFiles: nextFiles, openSubagents, panelTab: next });
}

/**
 * The open sub-agent tabs of this project with their titles: a tab whose chat isn't in this project (or is gone)
 * isn't shown.
 * @param projectId the project
 * @param ids the open child chat ids
 */
function useSubagentTabs(projectId: string, ids: string[]): { id: string; title: string }[] {
    const trpc = useTRPC();
    const q = useQueries({
        queries: ids.map((id) => ({ ...trpc.chats.get.queryOptions({ projectId, chatId: id }), retry: false })),
    });
    return ids.flatMap((id, i) => {
        const c = q[i]?.data as { title?: string; lineage?: unknown } | undefined;
        return c?.lineage ? [{ id, title: c.title || 'Sub-agent' }] : [];
    });
}

// The file surface (editor, highlighter, tree) loads with the first Files or file tab, not with the app.
const FilePanel = React.lazy(() => import('./files/file-panel').then((m) => ({ default: m.FilePanel })));

/** A file tab's title: the file name (the reference app shows just the name; the path is its tooltip). */
const fileTitle = (path: string) => path.slice(path.lastIndexOf('/') + 1);

export function RightPanel({ projectId, dev, onRestart }: { projectId: string; dev?: DevInfo; onRestart: () => void }) {
    const ui = useUi();
    const later = LATER[ui.panelTab as PanelTab];
    const files = ui.openFiles || [];
    const subs = useSubagentTabs(projectId, ui.openSubagents || []);
    const planCount = usePanelPlans(projectId).data?.length || 0;
    useFileSaves();
    const [menu, setMenu] = React.useState<{ at: { x: number; y: number }; id: PanelTabId } | null>(null);
    const closed = ui.closedTabs || [];
    // A closed tab opened from elsewhere (View diff, a file, the plan card) comes back.
    React.useEffect(() => {
        if (closed.includes(ui.panelTab as PanelTab)) setUi({ closedTabs: closed.filter((t) => t !== ui.panelTab) });
    }, [ui.panelTab, closed]);
    const open = [
        ...(planCount ? [BUILD_TAB] : []),
        ...TABS.filter((t) => !closed.includes(t.id) || t.id === ui.panelTab),
    ];
    const reopen = TABS.filter((t) => !open.includes(t));
    // Every open tab in strip order: the fixed tabs, then one per open file.
    const order: PanelTabId[] = [
        ...open.map((t) => t.id),
        ...files.map((f) => `file:${f}` as const),
        ...subs.map((c) => `sub:${c.id}` as const),
    ];
    // The pinned Build plan tab never closes (Close others / all leave it).
    const closeMany = (ids: PanelTabId[]) =>
        closeTabs(
            ids.filter((t) => t !== 'build'),
            order,
            ui.panelTab,
            closed,
            files,
            projectId,
            ui.openSubagents || []
        );
    const close = (id: PanelTabId) => closeMany([id]);
    const tabs: {
        id: PanelTabId;
        label: string;
        icon: React.ReactNode;
        title?: string;
        pending?: boolean;
        pinned?: boolean;
    }[] = [
        ...open.map((t) => ({
            id: t.id as PanelTabId,
            label: t.label,
            icon: <t.icon className="size-3" />,
            pinned: t.id === 'build',
        })),
        ...files.map((f) => ({
            id: `file:${f}` as PanelTabId,
            label: fileTitle(f),
            title: f,
            icon: <FileTypeIcon path={f} className="size-3" />,
            pending: isFileSavePending(projectId, f),
        })),
        // Sub-agents' chats (the reference app's side thread tabs): "Agent: <title>".
        ...subs.map((c) => ({
            id: `sub:${c.id}` as PanelTabId,
            label: `Agent: ${c.title}`,
            title: c.title,
            icon: <BotIcon className="size-3" />,
        })),
    ];
    // A newly opened or activated tab (an "Agent: …" tab appears at the end of a crowded strip) can sit outside the
    // scrolled strip: bring it into view (T3's RightPanelTabs). A sub-agent tab renders only once its chat loads, so
    // its arrival in the strip re-runs this too.
    const stripRef = React.useRef<HTMLDivElement>(null);
    const activeShown = tabs.some((t) => t.id === ui.panelTab);
    React.useEffect(() => {
        if (!activeShown) return;
        const strip = stripRef.current;
        if (!strip || strip.scrollWidth <= strip.clientWidth) return;
        strip.querySelector<HTMLElement>("[data-active-tab='true']")?.scrollIntoView({
            block: 'nearest',
            inline: 'nearest',
        });
    }, [ui.panelTab, activeShown]);
    const menuIndex = menu ? order.indexOf(menu.id) : -1;
    const menuItems: PointMenuItem[] = menu
        ? [
              ...(fileOfTab(menu.id) ? [{ id: 'copy-path', label: 'Copy path' }] : []),
              { id: 'close', label: 'Close' },
              { id: 'close-others', label: 'Close others', disabled: order.length <= 1 },
              { id: 'close-to-right', label: 'Close to the right', disabled: menuIndex >= order.length - 1 },
              { id: 'close-all', label: 'Close all', disabled: order.length === 0 },
          ]
        : [];
    const pickMenu = (action: string) => {
        if (!menu) return;
        const id = menu.id;
        setMenu(null);
        if (action === 'copy-path') void navigator.clipboard.writeText(fileOfTab(id) || '');
        else if (action === 'close') close(id);
        else if (action === 'close-others') closeMany(order.filter((t) => t !== id));
        else if (action === 'close-to-right') closeMany(order.slice(order.indexOf(id) + 1));
        else if (action === 'close-all') closeMany(order);
    };
    // Narrow windows get the panel as a sheet over the chat; wide ones keep it inline and resizable.
    const sheet = useNarrow();
    const panel = (
        <section
            className={cn(
                'relative flex h-full shrink-0 flex-col bg-background',
                sheet ? 'w-full bg-popover' : 'border-l'
            )}
            style={sheet ? undefined : { width: ui.panelWidth }}
        >
            <div
                ref={stripRef}
                className="flex h-[var(--topbar-h)] shrink-0 items-center gap-1 overflow-x-auto pl-2 [scrollbar-width:none]"
            >
                {tabs.map((t) => (
                    // The reference app's tab: the icon slot turns into a close X while the tab is hovered; a middle
                    // click closes it too.
                    <div
                        key={t.id}
                        onClick={(e) => {
                            if (e.target === e.currentTarget) setUi({ panelTab: t.id });
                        }}
                        onAuxClick={(e) => {
                            if (e.button === 1 && !t.pinned) close(t.id);
                        }}
                        onContextMenu={(e) => {
                            e.preventDefault();
                            setMenu({ at: { x: e.clientX, y: e.clientY }, id: t.id });
                        }}
                        title={t.title}
                        data-active-tab={ui.panelTab === t.id}
                        className={cn(
                            'group/tab flex h-6 max-w-36 shrink-0 cursor-pointer items-center gap-0.5 rounded-md pr-2 pl-1.5 text-xs',
                            ui.panelTab === t.id
                                ? 'bg-accent text-foreground'
                                : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                        )}
                    >
                        {t.pinned ? (
                            <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden>
                                {t.icon}
                            </span>
                        ) : (
                            <button
                                type="button"
                                aria-label={`Close ${t.label}`}
                                onClick={() => close(t.id)}
                                className="group/close relative flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm hover:bg-muted"
                            >
                                <span className="flex group-hover/tab:hidden group-focus-visible/close:hidden">
                                    {t.icon}
                                </span>
                                {/* A file with a write still pending shows a dot on its icon. */}
                                {t.pending && (
                                    <span
                                        className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-current group-hover/tab:hidden"
                                        aria-hidden
                                    />
                                )}
                                <XIcon className="hidden size-3 group-hover/tab:block group-focus-visible/close:block" />
                            </button>
                        )}
                        <button
                            type="button"
                            aria-pressed={ui.panelTab === t.id}
                            onClick={() => setUi({ panelTab: t.id })}
                            className="flex min-w-0 cursor-pointer items-center"
                        >
                            <span className="truncate">{t.label}</span>
                        </button>
                    </div>
                ))}
                {reopen.length > 0 && (
                    <MenuRoot>
                        <MenuTrigger
                            render={
                                <Button
                                    aria-label="Open a tab"
                                    title="Open a tab"
                                    className="shrink-0"
                                    size="icon-xs"
                                    variant="ghost-muted"
                                />
                            }
                        >
                            <PlusIcon className="size-3.5" />
                        </MenuTrigger>
                        <MenuContent align="start" sideOffset={6}>
                            {reopen.map((t) => (
                                <MenuItem key={t.id} onClick={() => setUi({ panelTab: t.id })}>
                                    <t.icon />
                                    {t.label}
                                </MenuItem>
                            ))}
                        </MenuContent>
                    </MenuRoot>
                )}
            </div>
            <div className="min-h-0 flex-1 border-t">
                {ui.panelTab === 'build' ? (
                    <BuildPlanTab projectId={projectId} />
                ) : ui.panelTab === 'preview' ? (
                    <Preview projectId={projectId} dev={dev} onRestart={onRestart} />
                ) : ui.panelTab === 'agent' ? (
                    <AgentTab projectId={projectId} />
                ) : ui.panelTab === 'terminal' ? (
                    <TerminalPanel projectId={projectId} />
                ) : ui.panelTab === 'diff' ? (
                    <DiffTab projectId={projectId} />
                ) : subOfTab(ui.panelTab) ? (
                    <SubagentPane
                        key={ui.panelTab}
                        projectId={projectId}
                        childChatId={subOfTab(ui.panelTab)!}
                        timeline={(messages, running) => (
                            <Timeline messages={messages} running={running} runStarted={0} onApprove={() => {}} />
                        )}
                    />
                ) : fileOfTab(ui.panelTab) ? (
                    <React.Suspense fallback={null}>
                        <FilePanel key={ui.panelTab} projectId={projectId} path={fileOfTab(ui.panelTab)} />
                    </React.Suspense>
                ) : ui.panelTab === 'refs' ? (
                    <ReferencesTab projectId={projectId} />
                ) : ui.panelTab === 'compare' ? (
                    <CompareTab projectId={projectId} />
                ) : ui.panelTab === 'plan' ? (
                    <PlanTab projectId={projectId} />
                ) : ui.panelTab === 'files' ? (
                    <React.Suspense fallback={null}>
                        <FilePanel projectId={projectId} path={null} />
                    </React.Suspense>
                ) : later ? (
                    <Empty icon={later.icon} title={later.title}>
                        {later.text}
                    </Empty>
                ) : null}
            </div>
            <PointMenu at={menu?.at ?? null} items={menuItems} onPick={pickMenu} onClose={() => setMenu(null)} />
            {!sheet && <PanelResize />}
        </section>
    );
    return sheet ? <RightPanelSheet>{panel}</RightPanelSheet> : panel;
}

/** Below this width the panel is a sheet over the chat (the reference app's inline-layout breakpoint). */
const SHEET_QUERY = '(max-width: 980px)';

/**
 * Whether the window is narrow enough for the sheet.
 * @returns true while SHEET_QUERY matches
 */
function useNarrow(): boolean {
    const [narrow, setNarrow] = React.useState(() => window.matchMedia(SHEET_QUERY).matches);
    React.useEffect(() => {
        const mq = window.matchMedia(SHEET_QUERY);
        const on = () => setNarrow(mq.matches);
        mq.addEventListener('change', on);
        return () => mq.removeEventListener('change', on);
    }, []);
    return narrow;
}

/**
 * The right panel as a sheet on narrow windows (the reference app's right panel sheet): it slides in from the right
 * over the page tinted to 60% with a light blur, min(42vw, 28rem) wide (min 20rem; under 760px min(88vw, 24rem)), on the popover surface with
 * a start border. Esc or a backdrop click closes it (the panel toggle's state), held Esc repeats don't.
 * @param props.children the panel
 */
function RightPanelSheet({ children }: { children: React.ReactNode }) {
    return (
        <SheetDialog.Root
            open
            onOpenChange={(open, details) => {
                if (open) return;
                // A held Esc keeps repeating after a nested popup closes: only a fresh press closes the sheet.
                if (details.reason === 'escape-key' && (details.event as KeyboardEvent | undefined)?.repeat)
                    return details.cancel();
                setUi({ panelOpen: false });
            }}
        >
            <SheetDialog.Portal>
                <SheetDialog.Backdrop className="fixed inset-0 z-40 bg-background/60 backdrop-blur-xs transition-all duration-200 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
                <div className="fixed inset-0 z-40 flex justify-end" data-slot="sheet-viewport">
                    <SheetDialog.Popup
                        aria-label="Workspace panel"
                        className="relative flex h-full max-h-full w-[min(42vw,28rem)] max-w-[28rem] min-w-80 flex-col border-s bg-popover text-popover-foreground shadow-lg/5 transition-[opacity,translate] duration-200 ease-in-out will-change-transform data-[ending-style]:translate-x-8 data-[ending-style]:opacity-0 data-[starting-style]:translate-x-8 data-[starting-style]:opacity-0 max-[760px]:w-[min(88vw,24rem)] max-[760px]:min-w-0"
                    >
                        {children}
                    </SheetDialog.Popup>
                </div>
            </SheetDialog.Portal>
        </SheetDialog.Root>
    );
}

/** Drag the panel's left edge to resize (min 360, max 70% of the window). */
function PanelResize() {
    const onDown = (e: React.PointerEvent) => {
        e.preventDefault();
        const move = (ev: PointerEvent) => {
            const w = window.innerWidth - ev.clientX;
            setUi({ panelWidth: Math.min(window.innerWidth * 0.7, Math.max(360, w)) });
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
            className="group absolute top-0 -left-2 z-10 flex h-full w-4 cursor-col-resize justify-center"
        >
            <div className="h-full w-0.5 transition-colors group-hover:bg-border" />
        </div>
    );
}
