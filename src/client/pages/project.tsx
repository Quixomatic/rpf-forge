import * as React from 'react';
import { WelcomeHint } from './welcome';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';
import { useUi } from '@/lib/ui-state';
import { ChatHeader, ChatView, useStartChat } from '@/components/chat/chat-view';
import { Composer, type ModelChoice } from '@/components/chat/composer';
import { RightPanel } from '@/components/right-panel';
import { useDevServer } from '@/components/workspace-bar';
import { TerminalDrawer } from '@/components/terminal-panel';
import { PushDialog } from '@/components/push-dialog';
import { PullDialog, useSyncCheck } from '@/components/sync';

/**
 * A project's workspace screen: the chat (or the new-chat draft hero) and the right panel.
 */
export function ProjectPage({ projectId, chatId }: { projectId: string; chatId?: string }) {
    const ui = useUi();
    const trpc = useTRPC();
    const project = useQuery(trpc.projects.get.queryOptions({ id: projectId }));
    // Opening a project starts (or attaches to) its dev server; the heartbeat keeps it alive while on screen.
    const dev = useDevServer(projectId);
    // Behind the instance: checked on open, while on screen, and when the window comes back (sync.tsx).
    useSyncCheck(projectId);
    React.useEffect(() => {
        if (project.data) document.title = `rpf forge · ${project.data.name}`;
    }, [project.data]);
    return (
        <div className="flex min-w-0 flex-1">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                {chatId ? (
                    <ChatView projectId={projectId} chatId={chatId} />
                ) : (
                    <DraftHero projectId={projectId} name={project.data?.name || ''} />
                )}
                <TerminalDrawer projectId={projectId} />
            </div>
            {ui.panelOpen && <RightPanel projectId={projectId} dev={dev.status} onRestart={dev.restart} />}
            <PushDialog projectId={projectId} />
            <PullDialog projectId={projectId} />
        </div>
    );
}

/** The new-chat screen: a headline above a vertically centered composer. */
function DraftHero({ projectId, name }: { projectId: string; name: string }) {
    const trpc = useTRPC();
    const settings = useQuery(trpc.settings.get.queryOptions());
    const start = useStartChat(projectId);
    const [model, setModel] = React.useState<ModelChoice | null>(null);
    const def = settings.data?.projects[projectId]?.chat || settings.data?.defaults.chat || null;
    const current = model || def;
    return (
        <div className="@container/chat flex min-h-0 min-w-0 flex-1 flex-col">
            <ChatHeader title="New chat" projectName={name} projectId={projectId} />
            <div className="flex min-h-0 flex-1 flex-col px-3 @min-[34rem]/chat:px-12">
                <div className="shrink-0" style={{ flexBasis: 'max(0px, calc(50% - 5rem))' }} />
                <div className="mx-auto flex w-full max-w-5xl flex-col items-center pb-4">
                    <WelcomeHint />
                    <h1 className="text-center text-2xl font-normal tracking-tight text-foreground sm:text-3xl">
                        What should we build in <span className="font-medium">{name || '…'}</span>?
                    </h1>
                </div>
                <Composer
                    autoFocus
                    model={current}
                    onModel={setModel}
                    onSend={(text, files) => start(text, current, files)}
                    placeholder="Describe a change, ask about the portal, or paste an error"
                />
            </div>
        </div>
    );
}
