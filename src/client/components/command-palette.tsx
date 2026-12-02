import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { Dialog as D } from '@base-ui/react/dialog';
import {
    ChartNoAxesColumnIcon,
    FolderIcon,
    FolderPlusIcon,
    MessageSquareIcon,
    MoonIcon,
    PanelBottomIcon,
    PanelRightIcon,
    SearchIcon,
    SettingsIcon,
    SquarePenIcon,
    StethoscopeIcon,
    SunIcon,
    UploadIcon,
    ArrowDownToLineIcon,
    type LucideIcon,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { setUi, useUi } from '@/lib/ui-state';
import { cn } from '@/lib/utils';
import { useOpenSettings } from '@/lib/settings-nav';
import { KEY_COMMANDS, keyFor, keyLabel, type KeyOverrides } from '@/lib/keybindings';

/**
 * The command palette (Ctrl/⌘+K, design §2), on the reference app's: a centered glass dialog (max-w-xl, 10vh from the
 * top) with the search field, results in groups (Actions, Projects, Chats, Settings), rows of icon + title + muted
 * detail + the shortcut, the highlighted row in foreground/9%, ↑ ↓ to move, Enter to run, Esc to close.
 */

interface Item {
    id: string;
    group: 'Actions' | 'Projects' | 'Chats' | 'Settings';
    title: string;
    detail?: string;
    icon: LucideIcon;
    /** The keybinding command whose key shows on the right. */
    command?: string;
    run: () => void;
}

const SETTINGS: [string, string][] = [
    ['general', 'General'],
    ['appearance', 'Appearance'],
    ['providers', 'Providers and models'],
    ['usage', 'Usage'],
    ['instances', 'Instances'],
    ['projects', 'Projects'],
    ['doctor', 'Doctor'],
    ['skills', 'Skills'],
    ['keybindings', 'Keybindings'],
    ['diffs', 'Diffs'],
    ['about', 'About and updates'],
    ['licenses', 'Open-source licenses'],
];

/** Mounted once in the shell; opens on the `commandPalette.toggle` shortcut (a `forge:command` event). */
export function CommandPalette() {
    const [open, setOpen] = React.useState(false);
    React.useEffect(() => {
        const on = (e: Event) => (e as CustomEvent).detail === 'commandPalette.toggle' && setOpen((v) => !v);
        window.addEventListener('forge:command', on);
        return () => window.removeEventListener('forge:command', on);
    }, []);
    return (
        <D.Root open={open} onOpenChange={setOpen}>
            {open && <Palette onClose={() => setOpen(false)} />}
        </D.Root>
    );
}

/** The palette's body (mounted while open, so each open starts with an empty query). */
function Palette({ onClose }: { onClose: () => void }) {
    const trpc = useTRPC();
    const nav = useNavigate();
    const ui = useUi();
    const openSettings = useOpenSettings();
    const path = useRouterState({ select: (s) => s.location.pathname });
    const projectId = /^\/p\/([^/]+)/.exec(path)?.[1];
    const projects = useQuery(trpc.projects.list.queryOptions());
    const recent = useQuery(trpc.chats.recent.queryOptions({ limit: 60 }));
    const settings = useQuery(trpc.settings.get.queryOptions());
    const overrides = ((settings.data as any)?.keybindings || []) as KeyOverrides;
    const [q, setQ] = React.useState('');
    const [at, setAt] = React.useState(0);
    const listRef = React.useRef<HTMLDivElement>(null);
    /** Runs an item and closes the palette. */
    const go = (fn: () => void) => () => {
        onClose();
        fn();
    };

    const items: Item[] = [
        ...(projectId
            ? [
                  {
                      id: 'chat.new',
                      group: 'Actions' as const,
                      title: 'New chat',
                      icon: SquarePenIcon,
                      command: 'chat.new',
                      run: go(() => nav({ to: '/p/$projectId', params: { projectId } })),
                  },
                  {
                      id: 'push',
                      group: 'Actions' as const,
                      title: 'Plan a push…',
                      detail: 'dry run, then review',
                      icon: UploadIcon,
                      run: go(() => setUi({ pushOpen: true })),
                  },
                  {
                      id: 'pull',
                      group: 'Actions' as const,
                      title: 'Pull latest from the instance…',
                      detail: 'see what changed, then pull',
                      icon: ArrowDownToLineIcon,
                      run: go(() => setUi({ pullOpen: true })),
                  },
              ]
            : []),
        {
            id: 'project.new',
            group: 'Actions',
            title: 'New project…',
            detail: 'new, pull or copy a portal',
            icon: FolderPlusIcon,
            run: go(() => setUi({ newProject: 'choose' })),
        },
        {
            id: 'panel',
            group: 'Actions',
            title: ui.panelOpen ? 'Hide the right panel' : 'Show the right panel',
            icon: PanelRightIcon,
            command: 'rightPanel.toggle',
            run: go(() => setUi({ panelOpen: !ui.panelOpen })),
        },
        {
            id: 'terminal',
            group: 'Actions',
            title: ui.drawerOpen ? 'Hide the terminal' : 'Show the terminal',
            icon: PanelBottomIcon,
            command: 'terminal.toggle',
            run: go(() => setUi({ drawerOpen: !ui.drawerOpen })),
        },
        {
            id: 'theme',
            group: 'Actions',
            title: document.documentElement.classList.contains('dark')
                ? 'Switch to light theme'
                : 'Switch to dark theme',
            icon: document.documentElement.classList.contains('dark') ? SunIcon : MoonIcon,
            run: go(() => setUi({ theme: document.documentElement.classList.contains('dark') ? 'light' : 'dark' })),
        },
        {
            id: 'usage',
            group: 'Actions',
            title: 'Usage',
            icon: ChartNoAxesColumnIcon,
            command: 'usage.open',
            run: go(() => openSettings('usage')),
        },
        {
            id: 'doctor',
            group: 'Actions',
            title: 'Run doctor',
            icon: StethoscopeIcon,
            run: go(() => openSettings('doctor')),
        },
        ...(projects.data || []).map((p) => ({
            id: `p:${p.id}`,
            group: 'Projects' as const,
            title: p.name,
            detail: p.path,
            icon: FolderIcon,
            run: go(() => nav({ to: '/p/$projectId', params: { projectId: p.id } })),
        })),
        ...((recent.data || []) as any[]).slice(0, 30).map((c) => ({
            id: `c:${c.id}`,
            group: 'Chats' as const,
            title: c.title,
            detail: c.projectName,
            icon: MessageSquareIcon,
            run: go(() => nav({ to: '/p/$projectId/c/$chatId', params: { projectId: c.projectId, chatId: c.id } })),
        })),
        ...SETTINGS.map(([id, label]) => ({
            id: `s:${id}`,
            group: 'Settings' as const,
            title: label,
            detail: 'Settings',
            icon: SettingsIcon,
            command: id === 'general' ? 'settings.open' : undefined,
            run: go(() => openSettings(id)),
        })),
    ];
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = items.filter((i) =>
        words.every((w) => `${i.title} ${i.detail || ''} ${i.group}`.toLowerCase().includes(w))
    );
    // Without a query, chats and settings stay out of the way (the reference app shows actions and recents first).
    const visible = q ? shown : shown.filter((i) => i.group !== 'Settings').slice(0, 14);
    const cur = Math.min(at, Math.max(0, visible.length - 1));
    React.useEffect(() => setAt(0), [q]);
    React.useEffect(() => {
        listRef.current?.querySelector('[data-highlighted]')?.scrollIntoView({ block: 'nearest' });
    }, [cur]);
    const onKey = (e: React.KeyboardEvent) => {
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            setAt((cur + 1) % Math.max(1, visible.length));
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setAt((cur - 1 + visible.length) % Math.max(1, visible.length));
        } else if (e.key === 'Enter') {
            e.preventDefault();
            visible[cur]?.run();
        }
    };
    const shortcut = (command?: string) => {
        const c = command && KEY_COMMANDS.find((k) => k.id === command);
        return c ? keyLabel(keyFor(c, overrides)) : '';
    };
    let lastGroup = '';
    return (
        <D.Portal>
            <D.Backdrop className="fixed inset-0 z-50 bg-background/60 backdrop-blur-[4px] transition-opacity duration-200 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
            <div className="pointer-events-none fixed inset-0 z-50 flex flex-col items-center px-4 pt-[max(1rem,4vh)] sm:pt-[10vh]">
                <D.Popup
                    aria-label="Command palette"
                    className="glass pointer-events-auto flex max-h-105 w-full max-w-xl flex-col overflow-hidden rounded-2xl text-foreground shadow-[0_24px_64px_-24px_rgb(0_0_0/65%)] transition-[opacity,scale] duration-150 data-[ending-style]:scale-98 data-[ending-style]:opacity-0 data-[starting-style]:scale-98 data-[starting-style]:opacity-0"
                >
                    <div className="flex items-center gap-2 border-b border-border/60 px-4 py-2.5">
                        <SearchIcon className="size-4 shrink-0 text-icon-muted" />
                        <input
                            autoFocus
                            value={q}
                            onChange={(e) => setQ(e.target.value)}
                            onKeyDown={onKey}
                            placeholder="Search projects, chats, actions and settings"
                            aria-label="Search commands"
                            className="h-7 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                        />
                    </div>
                    <div ref={listRef} role="listbox" className="min-h-0 flex-1 overflow-y-auto p-2">
                        {visible.length === 0 && (
                            <p className="py-10 text-center text-sm text-muted-foreground">No matching commands</p>
                        )}
                        {visible.map((i, n) => {
                            const head = i.group !== lastGroup;
                            lastGroup = i.group;
                            return (
                                <React.Fragment key={i.id}>
                                    {head && (
                                        <div
                                            className={cn(
                                                'px-2 pb-1 text-xs font-medium text-muted-foreground',
                                                n > 0 && 'pt-2.5'
                                            )}
                                        >
                                            {i.group}
                                        </div>
                                    )}
                                    <div
                                        role="option"
                                        aria-selected={n === cur}
                                        data-highlighted={n === cur || undefined}
                                        onMouseMove={() => setAt(n)}
                                        onClick={i.run}
                                        className={cn(
                                            'flex min-h-7 cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm select-none',
                                            n === cur && 'bg-foreground/[0.09]'
                                        )}
                                    >
                                        <i.icon className="size-4 shrink-0 text-icon-muted" />
                                        <span className="truncate">{i.title}</span>
                                        {i.detail && (
                                            <span className="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground/70">
                                                {i.detail}
                                            </span>
                                        )}
                                        {shortcut(i.command) && (
                                            <kbd className="ms-auto font-sans text-xs font-medium tracking-widest text-secondary-label">
                                                {shortcut(i.command)}
                                            </kbd>
                                        )}
                                    </div>
                                </React.Fragment>
                            );
                        })}
                    </div>
                    <div className="flex items-center gap-3 border-t border-border/60 px-4 py-2 text-xs text-muted-foreground">
                        <span>↑↓ move</span>
                        <span>↵ run</span>
                        <span>Esc close</span>
                    </div>
                </D.Popup>
            </div>
        </D.Portal>
    );
}
