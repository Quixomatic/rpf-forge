import * as React from 'react';
import { Dialog as SheetDialog } from '@base-ui/react/dialog';
import { useQueries } from '@tanstack/react-query';
import { closestCenter, DndContext, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { restrictToFirstScrollableAncestor, restrictToHorizontalAxis } from '@dnd-kit/modifiers';
import { horizontalListSortingStrategy, SortableContext, useSortable, type SortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
    AppWindowIcon,
    BotIcon,
    ChevronLeftIcon,
    ChevronRightIcon,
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
import { arrangeTabs, closableTabs, isTabPinned, moveTabs, selectionRange } from '@/lib/panel-tabs';
import { useTRPC } from '@/lib/trpc';
import { SubagentPane } from './chat/subagents';
import { Timeline } from './chat/timeline';
import { flushFileSave, isFileSavePending, useFileSaves } from '@/lib/file-saves';
import { FileTypeIcon } from '@/lib/file-icons';
import { cn } from '@/lib/utils';
import { isDesktop } from '@/lib/desktop';
import { Empty } from './empty';
import { AgentTab } from './agent-tab';
import { Spinner } from './ui/activity';
import { TerminalPanel } from './terminal-panel';
import { DiffTab } from './diff-tab';
import { PointMenu, type PointMenuItem } from './files/surface';
import { PlanTab } from './plan-tab';
import { ReferencesTab } from './references-tab';
import { CompareTab } from './compare-tab';
import { BuildPlanTab, usePanelPlans } from './build-plan-tab';
import { Preview, type DevInfo } from './preview';
import { Button } from './ui/button';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger, ScrollArea, Tip } from './ui/primitives';

/**
 * The right panel (design §3.4): tabs for Preview, Agent, Diff, Files, References, Compare, Terminal, Problems and
 * Push plan, resizable from its left edge. Tabs fill in phase by phase; each shows what it will hold until then.
 * While the chat (or the project) has plans, a Build plan tab leads (.plans/forge-portal-builder.md §6.4) and goes away
 * with the plans. Build plan, Preview, Agent, Diff, Files and Push plan are pinned by default (panel-tabs.ts): no close
 * button until the user unpins one from its context menu. The strip is the reference app's RightPanelTabs: it scrolls
 * sideways with faded edges and scroll buttons, tabs drag to reorder, and Shift+click selects a run of tabs.
 */

const TABS: { id: PanelTab; label: string; icon: LucideIcon }[] = [
    // Shown only while there are plans.
    { id: 'build', label: 'Build plan', icon: ListChecksIcon },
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

/** What a tab shows while its surface is still loading: a spinner, never a blank pane that looks like nothing opened. */
function PanelLoading() {
    return (
        <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
            <Spinner size="sm" muted /> Opening…
        </div>
    );
}

/** A file tab's title: the file name (the reference app shows just the name; the path is its tooltip). */
const fileTitle = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** Scroll positions within this many pixels of an edge count as at the edge (the reference app's tolerance). */
const TAB_SCROLL_EDGE_TOLERANCE = 1;
/** The arrow buttons page the strip by this share of its width... */
const TAB_SCROLL_PAGE_SHARE = 0.75;
/** ...but never by less than this (a narrow strip would barely move). */
const TAB_SCROLL_MIN_PAGE = 120;

/** Whether the tab strip overflows, and which way it can still scroll. */
interface TabStripScroll {
    hasOverflow: boolean;
    canScrollLeft: boolean;
    canScrollRight: boolean;
}

/**
 * Reads the strip's scroll position. Positions within TAB_SCROLL_EDGE_TOLERANCE of an end count as at the end
 * (fractional widths at some zoom levels never reach it exactly).
 * @param viewport the strip's scrolling element
 */
function measureTabStrip(viewport: HTMLElement): TabStripScroll {
    const hidden = viewport.scrollWidth - viewport.clientWidth;
    const hasOverflow = hidden > TAB_SCROLL_EDGE_TOLERANCE;
    const offset = viewport.scrollLeft;
    return {
        hasOverflow,
        canScrollLeft: hasOverflow && offset > TAB_SCROLL_EDGE_TOLERANCE,
        canScrollRight: hasOverflow && offset < hidden - TAB_SCROLL_EDGE_TOLERANCE,
    };
}
const TAB_DRAG_MODIFIERS = [restrictToHorizontalAxis, restrictToFirstScrollableAncestor];

/**
 * The tab strip's scrolling viewport inside its ScrollArea root.
 * @param root the ScrollArea root
 */
function tabScrollViewport(root: HTMLDivElement | null): HTMLDivElement | null {
    return root?.querySelector<HTMLDivElement>('[data-slot="scroll-area-viewport"]') ?? null;
}

/** One tab in the strip. */
interface StripTab {
    id: PanelTabId;
    label: string;
    icon: React.ReactNode;
    title?: string;
    pending?: boolean;
    pinned: boolean;
}

export function RightPanel({ projectId, dev, onRestart }: { projectId: string; dev?: DevInfo; onRestart: () => void }) {
    const ui = useUi();
    const later = LATER[ui.panelTab as PanelTab];
    const files = ui.openFiles || [];
    const subs = useSubagentTabs(projectId, ui.openSubagents || []);
    const planCount = usePanelPlans(projectId).data?.length || 0;
    useFileSaves();
    const [menu, setMenu] = React.useState<{ at: { x: number; y: number }; id: PanelTabId } | null>(null);
    const closed = ui.closedTabs || [];
    const pins = ui.tabPins;
    // A closed tab opened from elsewhere (View diff, a file, the plan card) comes back.
    React.useEffect(() => {
        if (closed.includes(ui.panelTab as PanelTab)) setUi({ closedTabs: closed.filter((t) => t !== ui.panelTab) });
    }, [ui.panelTab, closed]);
    const available = TABS.filter((t) => t.id !== 'build' || planCount > 0);
    // A pinned tab is always open, even if an older layout listed it as closed.
    const open = available.filter((t) => isTabPinned(t.id, pins) || !closed.includes(t.id) || t.id === ui.panelTab);
    const reopen = available.filter((t) => !open.includes(t));
    const byId = new Map<PanelTabId, StripTab>([
        ...open.map(
            (t) =>
                [
                    t.id,
                    {
                        id: t.id,
                        label: t.label,
                        icon: <t.icon className="size-3" />,
                        pinned: isTabPinned(t.id, pins),
                    },
                ] as const
        ),
        ...files.map(
            (f) =>
                [
                    `file:${f}` as const,
                    {
                        id: `file:${f}` as const,
                        label: fileTitle(f),
                        title: f,
                        icon: <FileTypeIcon path={f} className="size-3" />,
                        pending: isFileSavePending(projectId, f),
                        pinned: false,
                    },
                ] as const
        ),
        // Sub-agents' chats (the reference app's side thread tabs): "Agent: <title>".
        ...subs.map(
            (c) =>
                [
                    `sub:${c.id}` as const,
                    {
                        id: `sub:${c.id}` as const,
                        label: `Agent: ${c.title}`,
                        title: c.title,
                        icon: <BotIcon className="size-3" />,
                        pinned: false,
                    },
                ] as const
        ),
    ]);
    // Every open tab in strip order: the default order (fixed tabs, files, sub-agents) as the user dragged it.
    const order = arrangeTabs([...byId.keys()], ui.tabOrder);
    const tabs = order.map((id) => byId.get(id)!);
    // Pinned tabs never close (Close others / to the right / all leave them).
    const closeMany = (ids: PanelTabId[]) =>
        closeTabs(closableTabs(ids, pins), order, ui.panelTab, closed, files, projectId, ui.openSubagents || []);
    const close = (id: PanelTabId) => closeMany([id]);
    // An older layout can list a now-pinned tab as closed: drop that, or unpinning would hide the tab at once.
    const togglePin = (id: PanelTabId) =>
        setUi({ tabPins: { ...pins, [id]: !isTabPinned(id, pins) }, closedTabs: closed.filter((t) => t !== id) });
    const moveMany = (ids: PanelTabId[], target: PanelTabId) => setUi({ tabOrder: moveTabs(order, ids, target) });

    // Shift+click selects the run from the active tab to the clicked one (the reference app's selection). It only lives
    // while its anchor is the active tab and both ends are still in this project's strip.
    const [selection, setSelection] = React.useState<{ scope: string; anchorId: PanelTabId; endId: PanelTabId } | null>(
        null
    );
    const selectedIds =
        selection && selection.scope === projectId && selection.anchorId === ui.panelTab
            ? selectionRange(order, selection.anchorId, selection.endId)
            : [];
    const hasSelection = selectedIds.length > 0;
    if (selection !== null && !hasSelection) setSelection(null);
    const clearSelection = React.useCallback(() => setSelection(null), []);
    const activeShown = byId.has(ui.panelTab);
    /**
     * Activates a tab, or with Shift extends the selection from the active tab to it.
     * @param id the tab
     * @param extend Shift was held
     */
    const activate = (id: PanelTabId, extend: boolean) => {
        if (extend && activeShown) {
            setSelection(id === ui.panelTab ? null : { scope: projectId, anchorId: ui.panelTab, endId: id });
            return;
        }
        setSelection(null);
        setUi({ panelTab: id });
    };

    const tabListRef = React.useRef<HTMLDivElement | null>(null);
    const [scroll, setScroll] = React.useState<TabStripScroll>({
        hasOverflow: false,
        canScrollLeft: false,
        canScrollRight: false,
    });
    /**
     * Wires the strip's ScrollArea (a ref callback, so it rewires when the panel moves between inline and sheet): the
     * overflow and edge state, and a vertical wheel turned into sideways scrolling.
     * @param root the ScrollArea root, or null as it unmounts
     */
    const attachTabList = React.useCallback((root: HTMLDivElement | null) => {
        tabListRef.current = root;
        const viewport = tabScrollViewport(root);
        if (!viewport) return;
        const update = () => {
            const next = measureTabStrip(viewport);
            // Same flags: keep the old object so the strip doesn't re-render on every scroll event.
            setScroll((prev) =>
                (Object.keys(next) as (keyof TabStripScroll)[]).every((k) => prev[k] === next[k]) ? prev : next
            );
        };
        // Only a vertical mouse wheel is translated: consuming horizontal input would keep Chromium from starting the
        // gesture scroll that swipe navigation tracks.
        const onWheel = (e: WheelEvent) => {
            if (e.ctrlKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
            let delta = e.deltaY;
            if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) delta *= 16;
            if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) delta *= viewport.clientWidth;
            const before = viewport.scrollLeft;
            viewport.scrollLeft += delta;
            // At an end the page gets the wheel back.
            if (viewport.scrollLeft === before) return;
            e.preventDefault();
            update();
        };
        const observer = new ResizeObserver(update);
        observer.observe(viewport);
        if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);
        viewport.addEventListener('scroll', update, { passive: true });
        viewport.addEventListener('wheel', onWheel, { passive: false });
        update();
        return () => {
            tabListRef.current = null;
            observer.disconnect();
            viewport.removeEventListener('scroll', update);
            viewport.removeEventListener('wheel', onWheel);
        };
    }, []);
    /**
     * Pages the strip sideways by most of its visible width, so a tab cut off at the edge stays in view; animated
     * unless the user asked for reduced motion.
     * @param direction -1 for left, 1 for right
     */
    const scrollTabs = (direction: -1 | 1) => {
        const strip = tabScrollViewport(tabListRef.current);
        if (!strip) return;
        const page = Math.max(TAB_SCROLL_MIN_PAGE, strip.clientWidth * TAB_SCROLL_PAGE_SHARE);
        const animate = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        strip.scrollBy({ left: page * direction, behavior: animate ? 'smooth' : 'auto' });
    };
    // A newly active tab, or tabs that start overflowing, can sit outside the scrolled strip (T3's RightPanelTabs). A
    // sub-agent tab renders only once its chat loads, so its arrival in the strip re-runs this too.
    React.useEffect(() => {
        if (!activeShown || !scroll.hasOverflow) return;
        tabListRef.current
            ?.querySelector<HTMLElement>("[data-active-tab='true']")
            ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }, [ui.panelTab, activeShown, scroll.hasOverflow]);

    const menuIndex = menu ? order.indexOf(menu.id) : -1;
    const menuSelected = menu ? selectedIds.includes(menu.id) : false;
    const menuPinned = menu ? isTabPinned(menu.id, pins) : false;
    const menuFixed = menu ? !fileOfTab(menu.id) && !subOfTab(menu.id) : false;
    const anyClosable = (ids: PanelTabId[]) => closableTabs(ids, pins).length > 0;
    const menuItems: PointMenuItem[] = menu
        ? [
              ...(menuFixed ? [{ id: 'pin', label: menuPinned ? 'Unpin tab' : 'Pin tab' }] : []),
              ...(fileOfTab(menu.id) ? [{ id: 'copy-path', label: 'Copy path' }] : []),
              menuSelected
                  ? {
                        id: 'close-selected',
                        label: 'Close selected tabs',
                        disabled: !anyClosable(selectedIds),
                        separated: menuFixed || !!fileOfTab(menu.id),
                    }
                  : {
                        id: 'close',
                        label: 'Close',
                        disabled: menuPinned,
                        separated: menuFixed || !!fileOfTab(menu.id),
                    },
              {
                  id: 'close-others',
                  label: 'Close others',
                  disabled: !anyClosable(order.filter((t) => t !== menu.id)),
              },
              {
                  id: 'close-to-right',
                  label: 'Close to the right',
                  disabled: !anyClosable(order.slice(menuIndex + 1)),
              },
              { id: 'close-all', label: 'Close all', disabled: !anyClosable(order) },
          ]
        : [];
    const pickMenu = (action: string) => {
        if (!menu) return;
        const id = menu.id;
        setMenu(null);
        if (action === 'pin') togglePin(id);
        else if (action === 'copy-path') void navigator.clipboard.writeText(fileOfTab(id) || '');
        else if (action === 'close') close(id);
        else if (action === 'close-selected') closeMany(selectedIds);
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
                className={cn(
                    'flex h-[var(--topbar-h)] shrink-0 items-center gap-1 pr-3 pl-2',
                    // The desktop app: drags the window, and keeps clear of the window controls drawn over its corner.
                    isDesktop && 'drag-region',
                    isDesktop && !sheet && 'wco:pr-[var(--workspace-native-controls-inset)]'
                )}
                data-right-panel-tabbar
            >
                <ScrollArea
                    ref={attachTabList}
                    hideScrollbars
                    scrollFade
                    className="min-w-0 flex-1"
                    data-right-panel-tab-list
                    onKeyDown={(e) => {
                        if (!hasSelection || e.key !== 'Escape' || e.defaultPrevented) return;
                        e.preventDefault();
                        e.stopPropagation();
                        clearSelection();
                    }}
                >
                    <div className="flex h-full w-max min-w-full items-center gap-1 in-data-moving-tab-run:overflow-x-clip">
                        <SortableTabList
                            ids={order}
                            selectedIds={selectedIds}
                            onClearSelection={clearSelection}
                            onMove={moveMany}
                        >
                            {tabs.map((t) => (
                                <PanelTabItem
                                    key={t.id}
                                    tab={t}
                                    active={ui.panelTab === t.id}
                                    selected={selectedIds.includes(t.id)}
                                    tabListRef={tabListRef}
                                    onActivate={activate}
                                    onClose={close}
                                    onContextMenu={(e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        setMenu({ at: { x: e.clientX, y: e.clientY }, id: t.id });
                                    }}
                                />
                            ))}
                        </SortableTabList>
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
                </ScrollArea>
                {scroll.hasOverflow && (
                    <div className="flex shrink-0 items-center gap-0.5" role="group" aria-label="Scroll panel tabs">
                        <Tip label="Scroll tabs left">
                            <span className="inline-flex">
                                <Button
                                    aria-label="Scroll tabs left"
                                    disabled={!scroll.canScrollLeft}
                                    onClick={() => scrollTabs(-1)}
                                    size="icon-xs"
                                    variant="ghost"
                                >
                                    <ChevronLeftIcon />
                                </Button>
                            </span>
                        </Tip>
                        <Tip label="Scroll tabs right">
                            <span className="inline-flex">
                                <Button
                                    aria-label="Scroll tabs right"
                                    disabled={!scroll.canScrollRight}
                                    onClick={() => scrollTabs(1)}
                                    size="icon-xs"
                                    variant="ghost"
                                >
                                    <ChevronRightIcon />
                                </Button>
                            </span>
                        </Tip>
                    </div>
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
                    <React.Suspense fallback={<PanelLoading />}>
                        <FilePanel key={ui.panelTab} projectId={projectId} path={fileOfTab(ui.panelTab)} />
                    </React.Suspense>
                ) : ui.panelTab === 'refs' ? (
                    <ReferencesTab projectId={projectId} />
                ) : ui.panelTab === 'compare' ? (
                    <CompareTab projectId={projectId} />
                ) : ui.panelTab === 'plan' ? (
                    <PlanTab projectId={projectId} />
                ) : ui.panelTab === 'files' ? (
                    <React.Suspense fallback={<PanelLoading />}>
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

/**
 * Lets the other selected tabs follow the dragged one: the strip carries the drag's transform in a CSS variable and a
 * data attribute that the selected tabs' classes read.
 * @param strip the tab strip
 * @param transform the dragged tab's CSS transform
 * @returns the cleanup that ends the shared move
 */
function shareRunTransform(strip: HTMLElement, transform: string): () => void {
    strip.dataset.movingTabRun = '';
    strip.style.setProperty('--tab-run-shift', transform);
    return () => {
        delete strip.dataset.movingTabRun;
        strip.style.removeProperty('--tab-run-shift');
    };
}

/**
 * The sorting strategy for a drag (the reference app's tabSortingStrategy): a single tab uses the plain horizontal
 * strategy; dragging one tab of a multi-tab selection moves the whole run, so the tabs it passes shift by the run's
 * full width (its span plus one gap) instead of one tab's.
 * @param selectionStart the first selected tab's index
 * @param selectionLength how many tabs are selected
 */
function tabSortingStrategy(selectionStart: number, selectionLength: number): SortingStrategy {
    if (selectionLength < 2) return horizontalListSortingStrategy;
    const runFirst = selectionStart;
    const runLast = selectionStart + selectionLength - 1;
    const isInRun = (i: number) => i >= runFirst && i <= runLast;
    return (args) => {
        // A drag that starts outside the selection moves just that tab.
        if (!isInRun(args.activeIndex)) return horizontalListSortingStrategy(args);
        const { rects, index, overIndex } = args;
        const head = rects[runFirst];
        const tail = rects[runLast];
        const afterHead = rects[runFirst + 1];
        if (!head || !tail || !afterHead) return null;
        const gap = afterHead.left - head.right;
        const runWidth = tail.right - head.left + gap;
        const passedOnTheRight = index > runLast && index <= overIndex;
        const passedOnTheLeft = index < runFirst && index >= overIndex;
        if (!passedOnTheRight && !passedOnTheLeft) return null;
        return { x: passedOnTheRight ? -runWidth : runWidth, y: 0, scaleX: 1, scaleY: 1 };
    };
}

/**
 * Drag-to-reorder for the strip (the reference app's SortableTabList): a drag starts after 6px of pointer travel (so
 * clicks still click), stays on the horizontal axis inside the strip, and drops the dragged tab, or the whole
 * selection when the dragged tab is part of it, onto the tab under it.
 * @param props.ids the tabs in strip order
 * @param props.selectedIds the Shift+click selection
 * @param props.onClearSelection clears the selection (a drag of an unselected tab drops it)
 * @param props.onMove moves tabs onto a target
 */
function SortableTabList(props: {
    ids: PanelTabId[];
    selectedIds: PanelTabId[];
    onClearSelection: () => void;
    onMove: (ids: PanelTabId[], target: PanelTabId) => void;
    children: React.ReactNode;
}) {
    const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
    const { ids, selectedIds, onMove } = props;
    const strategy = tabSortingStrategy(ids.indexOf(selectedIds[0]!), selectedIds.length);
    const onDragEnd = ({ active, over }: DragEndEvent) => {
        if (!over) return;
        const activeId = String(active.id) as PanelTabId;
        const targetId = String(over.id) as PanelTabId;
        const moving = selectedIds.includes(activeId) ? selectedIds : [activeId];
        if (!moving.includes(targetId)) onMove(moving, targetId);
    };
    return (
        <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={TAB_DRAG_MODIFIERS}
            onDragStart={({ active }) => {
                if (!selectedIds.includes(String(active.id) as PanelTabId)) props.onClearSelection();
            }}
            onDragEnd={onDragEnd}
        >
            <SortableContext items={ids} strategy={strategy}>
                {props.children}
            </SortableContext>
        </DndContext>
    );
}

/**
 * Cancels a middle-button press's default: Chromium on Linux only skips the primary-selection paste when mouseup is
 * cancelled.
 * @param e the mouse event
 */
function preventTabMiddleButtonDefault(e: React.MouseEvent) {
    if (e.button === 1) e.preventDefault();
}

/**
 * One strip tab (the reference app's RightPanelTab): the icon slot turns into a close X while the tab is hovered, a
 * middle click closes it, Shift+click extends the selection, and it drags to reorder. A pinned tab keeps its icon and
 * has no close (unpin it from the context menu first).
 * @param props.tab the tab
 * @param props.active it's the active tab
 * @param props.selected it's in the Shift+click selection
 * @param props.tabListRef the strip's ScrollArea root (a selection drag marks it so the other selected tabs follow)
 * @param props.onActivate activates it (extend: Shift was held)
 * @param props.onClose closes it
 * @param props.onContextMenu opens its context menu
 */
function PanelTabItem({
    tab,
    active,
    selected,
    tabListRef,
    onActivate,
    onClose,
    onContextMenu,
}: {
    tab: StripTab;
    active: boolean;
    selected: boolean;
    tabListRef: React.RefObject<HTMLDivElement | null>;
    onActivate: (id: PanelTabId, extend: boolean) => void;
    onClose: (id: PanelTabId) => void;
    onContextMenu: (e: React.MouseEvent) => void;
}) {
    const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: tab.id });
    const translation = CSS.Translate.toString(transform);
    const groupTranslation = selected && isDragging ? translation : undefined;
    // The dragged tab shares its transform with the other selected tabs (through the strip) before paint, including
    // while dnd-kit autoscrolls the strip.
    React.useLayoutEffect(() => {
        const strip = tabListRef.current;
        if (groupTranslation === undefined || !strip) return;
        return shareRunTransform(strip, groupTranslation);
    }, [groupTranslation, tabListRef]);
    return (
        <div
            data-active-tab={active}
            data-selected-tab={selected || undefined}
            data-pinned-tab={tab.pinned || undefined}
            onClick={(e) => {
                if (e.target === e.currentTarget) onActivate(tab.id, e.shiftKey);
            }}
            onMouseDown={preventTabMiddleButtonDefault}
            onMouseUp={preventTabMiddleButtonDefault}
            onAuxClick={(e) => {
                if (e.button !== 1) return;
                e.preventDefault();
                e.stopPropagation();
                if (!tab.pinned) onClose(tab.id);
            }}
            onContextMenu={onContextMenu}
            {...listeners}
            ref={setNodeRef}
            style={{ transform: translation, transition }}
            title={tab.pinned ? `${tab.title ?? tab.label} (pinned)` : tab.title}
            className={cn(
                'group/tab flex h-6 max-w-36 shrink-0 cursor-pointer items-center gap-0.5 rounded-md pr-2 pl-1.5 text-xs',
                active ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
                selected && 'bg-primary/15 text-foreground ring-1 ring-primary/50 ring-inset hover:bg-primary/20',
                selected &&
                    !isDragging &&
                    'in-data-moving-tab-run:relative in-data-moving-tab-run:z-10 in-data-moving-tab-run:transform-(--tab-run-shift)! in-data-moving-tab-run:transition-none!',
                isDragging && 'relative z-10'
            )}
        >
            {tab.pinned ? (
                <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden>
                    {tab.icon}
                </span>
            ) : (
                <button
                    type="button"
                    aria-label={`Close ${tab.label}`}
                    onClick={() => onClose(tab.id)}
                    className="group/close relative flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm hover:bg-muted"
                >
                    <span className="relative flex size-3 items-center justify-center group-hover/tab:hidden group-focus-visible/close:hidden">
                        {tab.icon}
                        {/* A file with a write still pending shows a dot on its icon. */}
                        {tab.pending && (
                            <span
                                className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-current"
                                aria-hidden
                            />
                        )}
                    </span>
                    <XIcon className="hidden size-3 group-hover/tab:block group-focus-visible/close:block" />
                </button>
            )}
            <button
                type="button"
                aria-pressed={active || selected}
                onClick={(e) => onActivate(tab.id, e.shiftKey)}
                className="flex min-w-0 cursor-pointer items-center"
            >
                <span className="truncate">{tab.label}</span>
            </button>
        </div>
    );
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
