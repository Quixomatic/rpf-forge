import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Outlet, RouterProvider, createRootRoute, createRoute, createRouter, useParams } from '@tanstack/react-router';
import '@fontsource-variable/inter';
import './styles.css';
import { TRPCProvider, trpcClient } from './lib/trpc';
import { useLiveEvents } from './lib/live';
import { applyTheme, setUi, useUi } from './lib/ui-state';
import { Sidebar } from './components/sidebar';
import { TooltipProvider } from './components/ui/primitives';
import { HomePage } from './pages/home';
import { ProjectPage } from './pages/project';
import { SettingsPage } from './pages/settings';

/**
 * The Forge client: routes `/`, `/p/<project>`, `/p/<project>/c/<chat>`, `/settings/<section>` (design §2 deep
 * links), the sidebar shell, live events, and the global shortcuts (Ctrl/⌘+B sidebar, Ctrl/⌘+J right panel).
 */

const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 5_000, refetchOnWindowFocus: false } } });

/** The shell: sidebar + the routed page. */
function Shell() {
    const ui = useUi();
    useLiveEvents();
    React.useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            const mod = e.metaKey || e.ctrlKey;
            if (!mod) return;
            if (e.key === 'b') {
                e.preventDefault();
                setUi({ sidebarOpen: !ui.sidebarOpen });
            } else if (e.key === 'j') {
                e.preventDefault();
                setUi({ panelOpen: !ui.panelOpen });
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [ui.sidebarOpen, ui.panelOpen]);
    return (
        <div className="flex h-full overflow-hidden">
            {ui.sidebarOpen && <Sidebar />}
            <main className="flex min-w-0 flex-1 bg-background">
                <Outlet />
            </main>
        </div>
    );
}

const root = createRootRoute({ component: Shell });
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
const settings = createRoute({
    getParentRoute: () => root,
    path: '/settings/$section',
    component: function S() {
        const { section } = useParams({ from: '/settings/$section' });
        return <SettingsPage section={section} />;
    },
});

const router = createRouter({ routeTree: root.addChildren([index, project, chat, settings]) });

declare module '@tanstack/react-router' {
    interface Register {
        router: typeof router;
    }
}

applyTheme((localStorage.getItem('forge.theme') as any) || 'system');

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
