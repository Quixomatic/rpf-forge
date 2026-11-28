import * as React from 'react';
import {
    AppWindowIcon,
    CircleAlertIcon,
    FileDiffIcon,
    FileCodeIcon,
    FolderTreeIcon,
    MousePointerClickIcon,
    SquareTerminalIcon,
    UploadIcon,
    type LucideIcon,
} from 'lucide-react';
import { setUi, useUi, type PanelTab } from '@/lib/ui-state';
import { cn } from '@/lib/utils';
import { Empty } from './empty';
import { FilesTab } from './files-tab';
import { AgentTab } from './agent-tab';
import { TerminalPanel } from './terminal-panel';
import { DiffTab } from './diff-tab';
import { FileTab } from './file-tab';
import { PlanTab } from './plan-tab';
import { Preview, type DevInfo } from './preview';

/**
 * The right panel (design §3.4): tabs for Preview, Agent browser, Diff, Files, Terminal, Problems and Push plan,
 * resizable from its left edge. Tabs fill in phase by phase; each shows what it will hold until then.
 */

const TABS: { id: PanelTab; label: string; icon: LucideIcon }[] = [
    { id: 'preview', label: 'Preview', icon: AppWindowIcon },
    { id: 'agent', label: 'Agent', icon: MousePointerClickIcon },
    { id: 'diff', label: 'Diff', icon: FileDiffIcon },
    { id: 'files', label: 'Files', icon: FolderTreeIcon },
    { id: 'file', label: 'File', icon: FileCodeIcon },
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

export function RightPanel({ projectId, dev, onRestart }: { projectId: string; dev?: DevInfo; onRestart: () => void }) {
    const ui = useUi();
    const later = LATER[ui.panelTab];
    return (
        <section
            className="relative flex h-full shrink-0 flex-col border-l bg-background"
            style={{ width: ui.panelWidth }}
        >
            <div className="flex h-[var(--topbar-h)] shrink-0 items-center gap-1 overflow-x-auto pl-2 [scrollbar-width:none]">
                {TABS.map((t) => (
                    <button
                        key={t.id}
                        onClick={() => setUi({ panelTab: t.id })}
                        className={cn(
                            'inline-flex h-6 max-w-36 shrink-0 items-center gap-1.5 rounded-md pr-2 pl-1.5 text-xs',
                            ui.panelTab === t.id
                                ? 'bg-accent text-foreground'
                                : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                        )}
                    >
                        <t.icon className="size-3" />
                        {t.label}
                    </button>
                ))}
            </div>
            <div className="min-h-0 flex-1 border-t">
                {ui.panelTab === 'preview' ? (
                    <Preview projectId={projectId} dev={dev} onRestart={onRestart} />
                ) : ui.panelTab === 'agent' ? (
                    <AgentTab projectId={projectId} />
                ) : ui.panelTab === 'terminal' ? (
                    <TerminalPanel projectId={projectId} />
                ) : ui.panelTab === 'diff' ? (
                    <DiffTab projectId={projectId} />
                ) : ui.panelTab === 'file' ? (
                    <FileTab projectId={projectId} />
                ) : ui.panelTab === 'plan' ? (
                    <PlanTab projectId={projectId} />
                ) : ui.panelTab === 'files' ? (
                    <FilesTab projectId={projectId} />
                ) : later ? (
                    <Empty icon={later.icon} title={later.title}>
                        {later.text}
                    </Empty>
                ) : null}
            </div>
            <PanelResize />
        </section>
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
