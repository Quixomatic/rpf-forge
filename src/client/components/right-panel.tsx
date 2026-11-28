import * as React from 'react';
import {
    AppWindowIcon,
    CircleAlertIcon,
    ExternalLinkIcon,
    FileDiffIcon,
    FolderTreeIcon,
    MonitorIcon,
    MousePointerClickIcon,
    RotateCwIcon,
    SquareTerminalIcon,
    UploadIcon,
    type LucideIcon,
} from 'lucide-react';
import { setUi, useUi, type PanelTab } from '@/lib/ui-state';
import { cn } from '@/lib/utils';
import { Empty } from './empty';
import { Tip } from './ui/primitives';

/**
 * The right panel (design §3.4): tabs for Preview, Agent browser, Diff, Files, Terminal, Problems and Push plan,
 * resizable from its left edge. Tabs fill in phase by phase; each shows what it will hold until then.
 */

const TABS: { id: PanelTab; label: string; icon: LucideIcon }[] = [
    { id: 'preview', label: 'Preview', icon: AppWindowIcon },
    { id: 'agent', label: 'Agent', icon: MousePointerClickIcon },
    { id: 'diff', label: 'Diff', icon: FileDiffIcon },
    { id: 'files', label: 'Files', icon: FolderTreeIcon },
    { id: 'terminal', label: 'Terminal', icon: SquareTerminalIcon },
    { id: 'problems', label: 'Problems', icon: CircleAlertIcon },
    { id: 'plan', label: 'Push plan', icon: UploadIcon },
];

/** The Preview tab: the project's dev page in an iframe with a small browser chrome row. */
function Preview({ devUrl }: { devUrl?: string }) {
    const [width, setWidth] = React.useState<number | null>(null);
    const [nonce, setNonce] = React.useState(0);
    const [route, setRoute] = React.useState('/');
    return (
        <div className="flex h-full flex-col">
            <div className="flex h-9 shrink-0 items-center gap-1 border-b px-2">
                <Tip label="Reload">
                    <button
                        disabled={!devUrl}
                        onClick={() => setNonce(nonce + 1)}
                        className="inline-flex size-6 items-center justify-center rounded-md text-icon-muted hover:bg-accent hover:text-foreground disabled:opacity-50"
                    >
                        <RotateCwIcon className="size-3.5" />
                    </button>
                </Tip>
                <input
                    value={route}
                    onChange={(e) => setRoute(e.target.value)}
                    disabled={!devUrl}
                    className="h-6 min-w-0 flex-1 rounded-md bg-accent px-2 font-mono text-xs text-muted-foreground outline-none focus:text-foreground"
                />
                {[390, 768, 1440].map((w) => (
                    <button
                        key={w}
                        onClick={() => setWidth(width === w ? null : w)}
                        className={cn(
                            'h-6 rounded-md px-1.5 text-2xs text-muted-foreground tabular-nums hover:bg-accent',
                            width === w && 'bg-accent text-foreground'
                        )}
                    >
                        {w}
                    </button>
                ))}
                <Tip label="Open in a tab">
                    <a
                        href={devUrl || undefined}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex size-6 items-center justify-center rounded-md text-icon-muted hover:bg-accent hover:text-foreground"
                    >
                        <ExternalLinkIcon className="size-3.5" />
                    </a>
                </Tip>
            </div>
            <div className="min-h-0 flex-1 overflow-auto bg-muted">
                {devUrl ? (
                    <iframe
                        key={nonce}
                        src={devUrl + route}
                        title="Preview"
                        className="mx-auto h-full border-0 bg-white"
                        style={{ width: width ? `${width}px` : '100%' }}
                    />
                ) : (
                    <Empty icon={MonitorIcon} title="No preview yet">
                        The project’s portal appears here, live, once its dev server is running (opening a workspace
                        starts it).
                    </Empty>
                )}
            </div>
            {devUrl && (
                <div className="shrink-0 border-t px-3 py-1 text-2xs text-muted-foreground">
                    ● your session · live data (not read-only)
                </div>
            )}
        </div>
    );
}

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

export function RightPanel({
    devUrl,
    tabBody,
}: {
    devUrl?: string;
    tabBody?: Partial<Record<PanelTab, React.ReactNode>>;
}) {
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
                {tabBody?.[ui.panelTab] ??
                    (ui.panelTab === 'preview' ? (
                        <Preview devUrl={devUrl} />
                    ) : later ? (
                        <Empty icon={later.icon} title={later.title}>
                            {later.text}
                        </Empty>
                    ) : null)}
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
