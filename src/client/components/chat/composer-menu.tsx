import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import {
    BarChart3Icon,
    BotIcon,
    ListChecksIcon,
    FolderIcon,
    LibraryBigIcon,
    Minimize2Icon,
    PackageIcon,
    SquarePenIcon,
    TerminalIcon,
    UploadIcon,
    UserRoundIcon,
    type LucideIcon,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { FileTypeIcon } from '@/lib/file-icons';
import { basename, rankItems, scoreCommand, scoreSkill, type Trigger, type TriggerKind } from '@/lib/composer-triggers';
import { Tip } from '#src/client/components/ui/primitives';

/**
 * The composer's suggestion menu (the reference app's composer command menu): one list per trigger, `@` files and
 * folders, `$` skills, `/` commands, in an attached glass drawer that rises from behind the composer.
 */

/** Forge's built-in slash commands (the reference app's set, mapped to what Forge does). */
export type ForgeCommand = 'model' | 'plan' | 'clear' | 'compact' | 'push' | 'usage';

export interface SkillItem {
    name: string;
    description: string;
    source: 'project' | 'personal' | 'rpf';
    installed: boolean;
}

export type MenuItem =
    | { id: string; type: 'path'; path: string; kind: 'file' | 'directory'; label: string; description: string }
    | { id: string; type: 'skill'; skill: SkillItem; label: string; description: string; viaSlash?: boolean }
    | { id: string; type: 'command'; command: ForgeCommand; label: string; description: string }
    | { id: string; type: 'provider-command'; name: string; label: string; description: string }
    /** A design reference (references/<id>): picking it inserts `@ref:<id>`, a context chip. */
    | { id: string; type: 'reference'; refId: string; label: string; description: string };

/** The commands Forge offers, with the reference app's wording where the command is the same. */
const COMMANDS: { command: ForgeCommand; description: string; startOnly?: boolean }[] = [
    { command: 'model', description: 'Switch response model for this chat' },
    // The reference app's Build / Plan interaction mode (.plans/forge-portal-builder.md §6.3), toggled.
    { command: 'plan', description: 'Toggle plan mode: investigate read-only, then propose a plan', startOnly: true },
    { command: 'clear', description: 'Start a new chat; this one stays in the sidebar', startOnly: true },
    { command: 'compact', description: 'Compact the history now; the newest four turns stay', startOnly: true },
    { command: 'push', description: 'Plan a push: dry run, then review', startOnly: true },
    { command: 'usage', description: 'Show usage and spend', startOnly: true },
];

/** Claude Code commands the menu leaves out: Forge does these itself (or they need Claude Code's own terminal UI). */
const HIDDEN_CLAUDE_COMMANDS = new Set([
    'clear',
    'compact',
    'model',
    'plan',
    'login',
    'logout',
    'exit',
    'quit',
    'config',
]);

/** The path search's result cap (the reference app's composer limit). */
const PATH_LIMIT = 80;

/**
 * A value that settles after `ms` without changes (the path search waits for typing to pause).
 * @param value the live value
 * @param ms the delay
 */
function useDebounced<T>(value: T, ms: number): T {
    const [v, setV] = React.useState(value);
    React.useEffect(() => {
        const t = setTimeout(() => setV(value), ms);
        return () => clearTimeout(t);
    }, [value, ms]);
    return v;
}

/**
 * The skills for a project (shared by the `$` menu and the chips, which need the names to know what to draw).
 * @param projectId the open project
 * @param connectionId a Claude chat's connection (its personal skills come from that connection's config folder)
 */
export function useComposerSkills(projectId: string | undefined, connectionId?: string) {
    const trpc = useTRPC();
    return useQuery({ ...trpc.composer.skills.queryOptions({ projectId, connectionId }), staleTime: 30_000 });
}

/**
 * The items for the open trigger, running the searches it needs.
 * @param o.trigger the open trigger (null: no menu)
 * @param o.projectId the project whose files and skills to offer
 * @param o.claude whether the chat runs on Claude Code (its own commands join the `/` list)
 * @param o.canCompact whether /compact applies (a chat with history)
 * @returns the items, whether a search is still running, and the empty-state text
 */
export function useComposerMenuItems(o: {
    trigger: Trigger | null;
    projectId: string | undefined;
    claude: boolean;
    canCompact: boolean;
    canPush: boolean;
    skills: SkillItem[] | undefined;
    skillsLoading: boolean;
}): { items: MenuItem[]; isLoading: boolean; emptyText: string } {
    const trpc = useTRPC();
    const kind = o.trigger?.kind ?? null;
    const pathQuery = kind === 'path' ? o.trigger!.query : '';
    const settled = useDebounced(pathQuery, 120);
    const isPath = kind === 'path' && !!o.projectId;
    // An empty `@` lists the project's top level; a query searches the whole tree (files.search).
    const search = useQuery({
        ...trpc.files.search.queryOptions({ projectId: o.projectId || '', query: settled.trim() }),
        enabled: isPath && !!settled.trim(),
        staleTime: 5_000,
    });
    const top = useQuery({
        ...trpc.files.tree.queryOptions({ projectId: o.projectId || '', path: '' }),
        enabled: isPath && !pathQuery.trim(),
        staleTime: 5_000,
    });
    // References join the `@` menu (above files): `@ref:<id>` sends the reference as a context record.
    const refs = useQuery({
        ...trpc.refs.list.queryOptions({ projectId: o.projectId || '' }),
        enabled: isPath,
        staleTime: 5_000,
    });
    const claudeCommands = useQuery({
        ...trpc.composer.claudeCommands.queryOptions(),
        enabled: o.claude && kind === 'slash-command',
    });

    const items = ((): MenuItem[] => {
        if (!o.trigger) return [];
        if (o.trigger.kind === 'path') {
            const entries: { path: string; kind: 'file' | 'directory' }[] = pathQuery.trim()
                ? settled === pathQuery
                    ? (search.data?.entries || []).slice(0, PATH_LIMIT)
                    : []
                : (top.data || []).map((e) => ({ path: e.path, kind: e.type === 'dir' ? 'directory' : 'file' }));
            const q = pathQuery.trim().toLowerCase().replace(/^ref:/, '');
            const refItems: MenuItem[] = (refs.data?.refs || [])
                .filter((r) => !q || r.id.includes(q) || r.title.toLowerCase().includes(q))
                .slice(0, 5)
                .map((r) => ({
                    id: `ref:${r.id}`,
                    type: 'reference',
                    refId: r.id,
                    label: `ref:${r.id}`,
                    description: `${r.title} · ${r.kind}`,
                }));
            return [
                ...refItems,
                ...entries.map(
                    (e) =>
                        ({
                            id: `path:${e.kind}:${e.path}`,
                            type: 'path',
                            path: e.path,
                            kind: e.kind,
                            label: basename(e.path),
                            description: e.path.slice(0, Math.max(0, e.path.lastIndexOf('/'))),
                        }) as MenuItem
                ),
            ];
        }
        if (o.trigger.kind === 'skill') {
            return rankItems(o.skills || [], o.trigger.query, scoreSkill, (s) => s.name).map((skill) => ({
                id: `skill:${skill.name}`,
                type: 'skill',
                skill,
                label: skill.name,
                description: skill.description,
            }));
        }
        // Slash commands: Forge's, then Claude Code's own (Claude chats), then the skills as /skill:name.
        const atStart = o.trigger.rangeStart === 0;
        const builtIn: MenuItem[] = COMMANDS.filter(
            (c) =>
                (atStart || !c.startOnly) &&
                (c.command !== 'compact' || o.canCompact) &&
                (c.command !== 'push' || o.canPush)
        ).map((c) => ({
            id: `slash:${c.command}`,
            type: 'command',
            command: c.command,
            label: `/${c.command}`,
            description: c.description,
        }));
        const provider: MenuItem[] =
            o.claude && atStart
                ? (claudeCommands.data || [])
                      .filter((n) => !HIDDEN_CLAUDE_COMMANDS.has(n) && !(o.skills || []).some((s) => s.name === n))
                      .map((name) => ({
                          id: `provider-slash-command:${name}`,
                          type: 'provider-command',
                          name,
                          label: `/${name}`,
                          description: 'Claude Code command',
                      }))
                : [];
        const skillItems: MenuItem[] = (o.skills || []).map((skill) => ({
            id: `skill:${skill.name}`,
            type: 'skill',
            skill,
            label: `/skill:${skill.name}`,
            description: skill.description,
            viaSlash: true,
        }));
        const q = o.trigger.query.trim().toLowerCase();
        if (!q) return [...builtIn, ...provider, ...skillItems];
        const scored: { item: MenuItem; score: number; key: string }[] = [];
        for (const item of [...builtIn, ...provider, ...skillItems]) {
            let s: number | null;
            if (item.type === 'skill') {
                // "/skill" alone lists every skill; "/skill:rea" searches them.
                const sq = q.startsWith('skill:') ? q.slice(6) : q;
                s = q === 'skill' ? 0 : sq ? scoreSkill(item.skill, sq) : 0;
                if (s === null && 'skill'.startsWith(q)) s = Number.MAX_SAFE_INTEGER;
            } else
                s = scoreCommand(
                    {
                        name: item.type === 'command' ? item.command : item.label.slice(1),
                        description: item.description,
                    },
                    q
                );
            if (s === null) continue;
            const order = item.type === 'command' ? 0 : item.type === 'provider-command' ? 1 : 2;
            scored.push({ item, score: s, key: `${order}\u0000${item.label}` });
        }
        scored.sort((a, b) => a.score - b.score || a.key.localeCompare(b.key));
        return scored.map((r) => r.item);
    })();

    const isLoading =
        (kind === 'path' && (pathQuery.trim() ? settled !== pathQuery || search.isPending : top.isPending)) ||
        ((kind === 'skill' || kind === 'slash-command') && o.skillsLoading);
    const emptyText =
        kind === 'skill'
            ? 'No skills found. Try / to browse commands.'
            : kind === 'path'
              ? 'No matching files or folders.'
              : 'No matching command.';
    return { items, isLoading, emptyText };
}

const COMMAND_ICONS: Record<ForgeCommand, LucideIcon> = {
    model: BotIcon,
    plan: ListChecksIcon,
    clear: SquarePenIcon,
    compact: Minimize2Icon,
    push: UploadIcon,
    usage: BarChart3Icon,
};

const SOURCE_BADGES: Record<SkillItem['source'], { icon: LucideIcon; label: string; skillLabel: string }> = {
    project: { icon: FolderIcon, label: 'Project', skillLabel: 'Project Skill' },
    personal: { icon: UserRoundIcon, label: 'Personal', skillLabel: 'Personal Skill' },
    rpf: { icon: PackageIcon, label: 'rpf', skillLabel: 'rpf Skill' },
};

const LIST_LABELS: Record<TriggerKind, string> = {
    path: 'Files and folders',
    'slash-command': 'Commands',
    skill: 'Skills',
};

/** The option element id of an item (the field's aria-activedescendant). */
export function optionId(listId: string, itemId: string): string {
    return `${listId}-${encodeURIComponent(itemId)}`;
}

/**
 * The menu drawer: the list with the active row in accent, or the loading / empty line.
 * @param props.listId the listbox id (the field points at it)
 * @param props.items the rows
 * @param props.activeId the highlighted row
 * @param props.onHighlight hover moves the highlight
 * @param props.onSelect click picks a row
 */
export function ComposerMenu(props: {
    listId: string;
    items: MenuItem[];
    triggerKind: TriggerKind | null;
    isLoading: boolean;
    emptyText: string;
    activeId: string | null;
    onHighlight: (id: string) => void;
    onSelect: (item: MenuItem) => void;
}) {
    const list = React.useRef<HTMLDivElement>(null);
    // Keep the highlighted row in view as the arrow keys move it.
    React.useLayoutEffect(() => {
        if (!props.activeId || !list.current) return;
        list.current
            .querySelector<HTMLElement>(`[data-item-id="${CSS.escape(props.activeId)}"]`)
            ?.scrollIntoView({ block: 'nearest' });
    }, [props.activeId]);
    return (
        <div
            className="composer-menu-surface absolute inset-x-[1.375rem] bottom-[calc(100%-1rem-1px)] z-0 flex max-h-[min(22rem,50vh)] flex-col overflow-hidden rounded-t-2xl pb-[calc(1rem+1px)]"
            data-composer-menu=""
        >
            {props.items.length > 0 ? (
                <div
                    ref={list}
                    id={props.listId}
                    role="listbox"
                    aria-label={props.triggerKind ? LIST_LABELS[props.triggerKind] : undefined}
                    className="max-h-72 min-h-0 scroll-py-1 overflow-y-auto p-1"
                >
                    {props.items.map((item) => (
                        <MenuRow
                            key={item.id}
                            id={optionId(props.listId, item.id)}
                            item={item}
                            triggerKind={props.triggerKind}
                            active={props.activeId === item.id}
                            onHighlight={props.onHighlight}
                            onSelect={props.onSelect}
                        />
                    ))}
                </div>
            ) : (
                <div className="px-5 pt-3.5 pb-4">
                    <p className="text-xs text-muted-foreground">
                        {props.isLoading
                            ? props.triggerKind === 'path'
                                ? 'Searching workspace files...'
                                : 'Searching workspace skills...'
                            : props.emptyText}
                    </p>
                </div>
            )}
        </div>
    );
}

/**
 * One row: icon, the label (at most 45% wide), the muted description (tooltip when cut off), and a skill's source
 * badge at the end.
 */
function MenuRow({
    id,
    item,
    triggerKind,
    active,
    onHighlight,
    onSelect,
}: {
    id: string;
    item: MenuItem;
    triggerKind: TriggerKind | null;
    active: boolean;
    onHighlight: (id: string) => void;
    onSelect: (item: MenuItem) => void;
}) {
    const desc = React.useRef<HTMLSpanElement>(null);
    const [cut, setCut] = React.useState(false);
    React.useLayoutEffect(() => {
        const d = desc.current;
        setCut(active && !!d && d.scrollWidth > d.clientWidth);
    }, [active]);
    const Icon =
        item.type === 'command' ? COMMAND_ICONS[item.command] : item.type === 'provider-command' ? TerminalIcon : null;
    const badge = item.type === 'skill' ? SOURCE_BADGES[item.skill.source] : null;
    const description = (
        <span ref={desc} className="min-w-0 flex-1 truncate text-left text-xs text-muted-foreground">
            {item.description}
        </span>
    );
    return (
        <div
            id={id}
            role="option"
            aria-selected={active}
            data-item-id={item.id}
            data-active={active || undefined}
            className={cn(
                'flex min-h-8 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm outline-none select-none sm:min-h-7',
                active && 'bg-accent text-accent-foreground'
            )}
            onMouseMove={() => {
                if (!active) onHighlight(item.id);
            }}
            // Keep focus (and the caret) in the field.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onSelect(item)}
        >
            {item.type === 'path' ? <FileTypeIcon path={item.path} kind={item.kind} /> : null}
            {item.type === 'reference' ? (
                <LibraryBigIcon aria-hidden="true" className="size-4 shrink-0 text-[oklch(0.62_0.16_292)]" />
            ) : null}
            {Icon ? <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" /> : null}
            <span className="flex min-w-0 flex-1 items-center gap-2">
                <span className="max-w-[45%] min-w-0 shrink-0 truncate font-sans text-xs font-medium">
                    {item.type === 'skill' && item.viaSlash ? (
                        <>
                            <span className="text-muted-foreground">/skill:</span>
                            {item.skill.name}
                        </>
                    ) : (
                        item.label
                    )}
                </span>
                {cut ? (
                    <Tip label={<span className="block max-w-80">{item.description}</span>} side="top">
                        {description}
                    </Tip>
                ) : (
                    description
                )}
                {badge ? (
                    <span className="ms-auto inline-flex h-[18px] shrink-0 items-center gap-1 rounded-sm bg-secondary px-1 text-xs font-medium whitespace-nowrap text-secondary-foreground [&_svg]:size-3 [&_svg]:opacity-80">
                        <badge.icon aria-hidden="true" />
                        {triggerKind === 'skill' ? badge.skillLabel : badge.label}
                    </span>
                ) : null}
            </span>
        </div>
    );
}
