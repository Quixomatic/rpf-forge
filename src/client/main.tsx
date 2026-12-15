import './lib/zod-jitless';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import {
    Outlet,
    RouterProvider,
    createRootRoute,
    createRoute,
    createRouter,
    redirect,
    useNavigate,
    useParams,
    useRouter,
    useRouterState,
    useSearch,
} from '@tanstack/react-router';
import '@fontsource-variable/inter';
import './styles.css';
import { handleChunkLoadErrors } from './lib/chunk-reload';
import { TRPCProvider, trpcClient, useTRPC } from './lib/trpc';
import { KEY_COMMANDS, keyFor, keyFromEvent, type KeyOverrides } from './lib/keybindings';
import { useLiveEvents } from './lib/live';
import { applyTheme, setUi, useIsDark, useUi } from './lib/ui-state';
import { Sidebar } from './components/sidebar';
import { TooltipProvider } from './components/ui/primitives';
import { Toaster } from 'sonner';
import { HomePage } from './pages/home';
import { ProjectPage } from './pages/project';
import { SettingsModal } from './pages/settings';
import { UsageModal } from './pages/usage';
import { useOpenSettings } from './lib/settings-nav';
import { GlobalVoiceIndicator, useVoiceOn } from './lib/voice';
import { startDesktopChrome, useDesktopMenuActions, useDesktopShellStyle, isDesktop } from './lib/desktop';
import { NewProjectDialog } from './components/new-project';
import { CommandPalette } from './components/command-palette';
import { WelcomePage } from './pages/welcome';

/**
 * The Forge client: routes `/`, `/p/<project>`, `/p/<project>/c/<chat>`, `/settings/<section>` (design §2 deep
 * links), the sidebar shell, live events, and the keyboard shortcuts of Settings › Keybindings (lib/keybindings.ts).
 */

const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 5_000, refetchOnWindowFocus: false } } });

/**
 * Runs the shortcut commands. The listener reads the newest state through a ref, so it's added once; a field that
 * records a shortcut (Settings › Keybindings) marks itself with `data-keybinding-capture` and is left alone.
 */
function useShortcuts(overrides: KeyOverrides) {
    const ui = useUi();
    const nav = useNavigate();
    const router = useRouter();
    const openSettings = useOpenSettings();
    const path = useRouterState({ select: (s) => s.location.pathname });
    const live = React.useRef({ ui, overrides, path });
    live.current = { ui, overrides, path };
    React.useEffect(() => {
        const run = (id: string) => {
            const { ui: u, path: p } = live.current;
            const projectId = /^\/p\/([^/]+)/.exec(p)?.[1];
            switch (id) {
                case 'sidebar.toggle':
                    return setUi({ sidebarOpen: !u.sidebarOpen });
                case 'rightPanel.toggle':
                    return setUi({ panelOpen: !u.panelOpen });
                case 'terminal.toggle':
                    return setUi({ drawerOpen: !u.drawerOpen });
                case 'preview.toggle':
                    return setUi(
                        u.panelOpen && u.panelTab === 'preview'
                            ? { panelOpen: false }
                            : { panelOpen: true, panelTab: 'preview' }
                    );
                case 'diff.toggle':
                    return setUi(
                        u.panelOpen && u.panelTab === 'diff'
                            ? { panelOpen: false }
                            : { panelOpen: true, panelTab: 'diff' }
                    );
                case 'settings.open':
                    return openSettings('general');
                case 'usage.open':
                    return openSettings('usage');
                case 'navigation.back':
                    return router.history.back();
                case 'navigation.forward':
                    return router.history.forward();
                case 'chat.new':
                    if (projectId) nav({ to: '/p/$projectId', params: { projectId } });
                    return;
                default:
                    // Commands other parts of the app own (the command palette) listen for this.
                    window.dispatchEvent(new CustomEvent('forge:command', { detail: id }));
            }
        };
        const onKey = (e: KeyboardEvent) => {
            const t = e.target as HTMLElement | null;
            if (t?.closest?.('[data-keybinding-capture]')) return;
            const key = keyFromEvent(e);
            if (!key) return;
            const typing = !!t && (/INPUT|TEXTAREA|SELECT/.test(t.tagName) || t.isContentEditable);
            const cmd = KEY_COMMANDS.find((c) => keyFor(c, live.current.overrides) === key);
            if (!cmd || (typing && !cmd.inFields)) return;
            e.preventDefault();
            run(cmd.id);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [nav, router, openSettings]);
}

/**
 * The first-run gate (the reference app's FirstRunGate, design §17): with no finished onboarding, no connection and
 * no project, the first visit goes to /welcome once. The page itself stamps forge.json when it finishes or is skipped.
 */
function useFirstRunGate() {
    const trpc = useTRPC();
    const nav = useNavigate();
    const path = useRouterState({ select: (s) => s.location.pathname });
    const ctxQ = useQuery(trpc.wizard.context.queryOptions()) as unknown as { data?: { firstRun: boolean } };
    const sent = React.useRef(false);
    React.useEffect(() => {
        if (sent.current || !ctxQ.data?.firstRun || path === '/welcome') return;
        sent.current = true;
        nav({ to: '/welcome' });
    }, [ctxQ.data?.firstRun, path, nav]);
}

/** The shell: sidebar + the routed page. */
function Shell() {
    const ui = useUi();
    useLiveEvents();
    const trpc = useTRPC();
    const settings = useQuery(trpc.settings.get.queryOptions());
    const search = useSearch({ strict: false }) as { settings?: string; from?: string };
    const openSettings = useOpenSettings();
    const onWelcome = useRouterState({ select: (st) => st.location.pathname }) === '/welcome';
    useShortcuts(((settings.data as any)?.keybindings || []) as KeyOverrides);
    useFirstRunGate();
    useDesktopMenuActions(openSettings);
    const voiceOn = useVoiceOn();
    const desktopStyle = useDesktopShellStyle();
    // Settings › Diffs colors: one attribute on <html> switches the diff tokens (styles.css).
    const diffColors = (settings.data as any)?.diffs?.colors || 'red-green';
    React.useEffect(() => {
        document.documentElement.dataset.diffColors = diffColors;
    }, [diffColors]);
    return (
        <div className="flex h-full overflow-hidden" style={desktopStyle}>
            {/* The welcome page has no top bar: in the desktop app a strip at the top still drags the window. */}
            {isDesktop && onWelcome && (
                <div className="drag-region fixed inset-x-0 top-0 z-0 h-[var(--topbar-h)]" aria-hidden />
            )}
            {ui.sidebarOpen && !onWelcome && <Sidebar />}
            <main className="flex min-w-0 flex-1 bg-background">
                <Outlet />
            </main>
            <NewProjectDialog />
            <CommandPalette />
            <ForgeToaster />
            {voiceOn && (
                <React.Suspense fallback={null}>
                    <GlobalVoiceIndicator />
                </React.Suspense>
            )}
            {search.settings === 'usage' ? (
                <UsageModal
                    onClose={() => openSettings(null)}
                    parent={search.from ? { label: 'Settings', open: () => openSettings(search.from!) } : undefined}
                />
            ) : (
                search.settings && (
                    <SettingsModal
                        section={search.settings}
                        // Usage opens as its own view: from Settings it keeps the way back to this section.
                        onSection={(s) => openSettings(s, s === 'usage' ? { from: search.settings } : undefined)}
                        onClose={() => openSettings(null)}
                    />
                )
            )}
        </div>
    );
}

/** The toasts (update results, copy failures), following the theme. */
function ForgeToaster() {
    const dark = useIsDark();
    return <Toaster theme={dark ? 'dark' : 'light'} position="bottom-right" closeButton />;
}

const root = createRootRoute({
    component: Shell,
    // `?settings=<section>`: the Settings modal over any page; `from=<section>`: a view opened from Settings (Usage),
    // whose breadcrumb leads back to that section.
    validateSearch: (s: Record<string, unknown>): { settings?: string; from?: string } => ({
        ...(typeof s.settings === 'string' ? { settings: s.settings } : {}),
        ...(typeof s.from === 'string' && typeof s.settings === 'string' ? { from: s.from } : {}),
    }),
});
const index = createRoute({ getParentRoute: () => root, path: '/', component: HomePage });
const project = createRoute({
    getParentRoute: () => root,
    path: '/p/$projectId',
    component: function P() {
        const { projectId } = useParams({ from: '/p/$projectId' });
        return <ProjectPage projectId={projectId} />;
    },
});
const chat = createRoute({
    getParentRoute: () => root,
    path: '/p/$projectId/c/$chatId',
    component: function C() {
        const { projectId, chatId } = useParams({ from: '/p/$projectId/c/$chatId' });
        return <ProjectPage projectId={projectId} chatId={chatId} />;
    },
});
// Deep link: /settings/<section> opens the Settings modal over the projects home.
const welcome = createRoute({ getParentRoute: () => root, path: '/welcome', component: WelcomePage });
const settings = createRoute({
    getParentRoute: () => root,
    path: '/settings/$section',
    beforeLoad: ({ params }) => {
        throw redirect({ to: '/', search: { settings: params.section } as any });
    },
});

const router = createRouter({ routeTree: root.addChildren([index, welcome, project, chat, settings]) });

declare module '@tanstack/react-router' {
    interface Register {
        router: typeof router;
    }
}

// The desktop app's window chrome classes (lib/desktop.ts), before the first paint of the shell.
startDesktopChrome();
applyTheme((localStorage.getItem('forge.theme') as any) || 'system');

// Before rendering: a lazy chunk from an older build reloads the page once (lib/chunk-reload.ts).
handleChunkLoadErrors();

createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
        <QueryClientProvider client={queryClient}>
            <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
                <TooltipProvider delay={400}>
                    <RouterProvider router={router} />
                </TooltipProvider>
            </TRPCProvider>
        </QueryClientProvider>
    </React.StrictMode>
);
