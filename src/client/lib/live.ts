import { useQueryClient } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { useTRPC } from './trpc';

/**
 * Subscribes to the server's event channel once (in the app root) and turns events into query invalidations, so
 * every list in the UI stays live without polling.
 */
export function useLiveEvents(): void {
    const trpc = useTRPC();
    const qc = useQueryClient();
    useSubscription(
        trpc.events.subscriptionOptions(undefined, {
            onData: ({ data }) => {
                const e = data.event;
                switch (e.type) {
                    case 'projects':
                        qc.invalidateQueries({ queryKey: trpc.projects.list.queryKey() });
                        qc.invalidateQueries({ queryKey: trpc.projects.get.pathKey() });
                        break;
                    case 'chats':
                    case 'run':
                        qc.invalidateQueries({ queryKey: trpc.chats.list.queryKey({ projectId: e.projectId }) });
                        qc.invalidateQueries({ queryKey: trpc.projects.list.queryKey() });
                        // The open chat's title (set from its first message) and running flag.
                        qc.invalidateQueries({ queryKey: trpc.chats.get.pathKey() });
                        qc.invalidateQueries({ queryKey: trpc.chats.recent.pathKey() });
                        // Costs, the Usage view and same-file warnings change with every run.
                        qc.invalidateQueries({ queryKey: trpc.chats.usage.pathKey() });
                        qc.invalidateQueries({ queryKey: trpc.chats.overlaps.pathKey() });
                        qc.invalidateQueries({ queryKey: trpc.usage.report.pathKey() });
                        // Plan records (status, turns, the build's stop reason) live on the chat.
                        qc.invalidateQueries({ queryKey: trpc.plans.list.pathKey() });
                        qc.invalidateQueries({ queryKey: trpc.chats.childApprovals.pathKey() });
                        break;
                    case 'dev':
                        qc.invalidateQueries({ queryKey: trpc.dev.status.queryKey({ projectId: e.projectId }) });
                        qc.invalidateQueries({ queryKey: trpc.projects.info.queryKey({ id: e.projectId }) });
                        qc.invalidateQueries({ queryKey: trpc.projects.list.queryKey() });
                        break;
                    case 'subagent':
                        // A sub-agent's record changed: the parent's rows, its children's approvals, the side pane.
                        qc.invalidateQueries({ queryKey: trpc.chats.get.pathKey() });
                        qc.invalidateQueries({ queryKey: trpc.chats.childApprovals.pathKey() });
                        qc.invalidateQueries({ queryKey: trpc.chats.list.queryKey({ projectId: e.projectId }) });
                        qc.invalidateQueries({ queryKey: trpc.chats.usage.pathKey() });
                        qc.invalidateQueries({ queryKey: trpc.plans.list.pathKey() });
                        break;
                    case 'browserWrite':
                        qc.invalidateQueries({ queryKey: trpc.agent.writes.queryKey({ chatId: e.chatId }) });
                        break;
                    case 'terminals':
                        qc.invalidateQueries({ queryKey: trpc.terminals.list.queryKey({ projectId: e.projectId }) });
                        break;
                    case 'files':
                        qc.invalidateQueries({ queryKey: trpc.chats.overlaps.pathKey() });
                        qc.invalidateQueries({ queryKey: trpc.diffs.files.pathKey() });
                        qc.invalidateQueries({ queryKey: trpc.diffs.file.pathKey() });
                        qc.invalidateQueries({ queryKey: trpc.files.tree.pathKey() });
                        // references/ is a project folder too (the agent's ref_add / ref_capture, hand edits).
                        qc.invalidateQueries({ queryKey: trpc.refs.list.pathKey() });
                        qc.invalidateQueries({ queryKey: trpc.edits.undone.queryKey({ projectId: e.projectId }) });
                        qc.invalidateQueries({ queryKey: trpc.projects.info.queryKey({ id: e.projectId }) });
                        // A plan card renders its file's current content (and its checks): any edit refreshes it.
                        qc.invalidateQueries({ queryKey: trpc.plans.list.pathKey() });
                        // The reuse report reads the workspace's component files and portal.mjs.
                        qc.invalidateQueries({ queryKey: trpc.compare.reuse.pathKey() });
                        break;
                    case 'refs':
                        qc.invalidateQueries({ queryKey: trpc.refs.list.queryKey({ projectId: e.projectId }) });
                        // Comparisons are saved with the references' events (ref_compare, the Compare tab).
                        qc.invalidateQueries({ queryKey: trpc.compare.list.pathKey() });
                        break;
                    case 'push':
                        qc.invalidateQueries({ queryKey: trpc.push.state.queryKey({ projectId: e.projectId }) });
                        break;
                    case 'agent':
                        qc.invalidateQueries({ queryKey: trpc.agent.info.queryKey({ projectId: e.projectId }) });
                        break;
                    case 'settings':
                        qc.invalidateQueries({ queryKey: trpc.settings.get.queryKey() });
                        qc.invalidateQueries({ queryKey: trpc.settings.prices.queryKey() });
                        qc.invalidateQueries({ queryKey: trpc.models.queryKey() });
                        qc.invalidateQueries({ queryKey: trpc.meta.queryKey() });
                        break;
                    case 'create':
                        qc.invalidateQueries({ queryKey: trpc.wizard.job.queryKey({ id: e.id }) });
                        break;
                    case 'update':
                        // The updater pushes its whole state on every change; older events only say "changed".
                        if (e.state) qc.setQueryData(trpc.about.update.queryKey(), e.state);
                        else if (!e.line) qc.invalidateQueries({ queryKey: trpc.about.update.queryKey() });
                        // The updater's output goes to Settings > Updates (it listens for this DOM event).
                        if (e.line !== undefined || e.done)
                            window.dispatchEvent(new CustomEvent('forge:update', { detail: e }));
                        break;
                    case 'profiles':
                        qc.invalidateQueries({ queryKey: trpc.profiles.list.queryKey() });
                        qc.invalidateQueries({ queryKey: trpc.projects.info.pathKey() });
                        // A sign-in's outcome goes to whichever card started it (it listens for this DOM event).
                        if (e.login) window.dispatchEvent(new CustomEvent('forge:login', { detail: e.login }));
                        break;
                    case 'claude':
                        qc.invalidateQueries({ queryKey: trpc.claude.status.queryKey() });
                        qc.invalidateQueries({ queryKey: trpc.models.queryKey() });
                        break;
                }
            },
        })
    );
}
