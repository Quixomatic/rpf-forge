import * as React from 'react';
import { Link } from '@tanstack/react-router';
import {
    BotIcon,
    CircleAlertIcon,
    CircleCheckIcon,
    CircleDashedIcon,
    ListChecksIcon,
    MessageCircleQuestionIcon,
    PinIcon,
    PinOffIcon,
    ShieldQuestionIcon,
} from 'lucide-react';
import { cn, relTime } from '@/lib/utils';
import { ActivityShimmerOverlay } from './ui/activity';

/**
 * The sidebar's chat rows (the reference sidebar's thread row): the card variant (4.875rem: the project's monogram
 * and name with a status or relative-time slot, the title, and a meta line with the chat's model) and the folder
 * variant used inside a project group (the title with the status in the time slot). Statuses: Working, Approval,
 * Input, Failed, Plan Ready (a draft plan the last turn wrote), Done (a finished turn not opened yet). Read rows recede (normal weight, 75% foreground); unread,
 * waiting and active rows stay medium.
 */

/**
 * The reference app's project monogram: the first letter of the first word, then the first digit in that word, else
 * the first letter of the last word, else the word's last letter ("hr-portal" → "HP", "app2" → "A2").
 * @param name the project's display name
 */
export function initials(name: string): string {
    const words =
        name
            .normalize('NFKC')
            .trim()
            .match(/[\p{L}\p{N}]+/gu) || [];
    const first = words[0];
    if (!first) return 'PR';
    const glyphs = Array.from(first);
    const second =
        glyphs.slice(1).find((g) => /\p{N}/u.test(g)) ??
        (words.length > 1 ? Array.from(words.at(-1) || '')[0] : glyphs.at(-1)) ??
        glyphs[0]!;
    return Array.from(`${glyphs[0]}${second}`.toUpperCase()).slice(0, 2).join('');
}

/** The monogram palette: Tailwind's 18 hues at 600 (light) / 400 (dark), picked by a hash of the name. */
const MONOGRAM_COLORS = [
    'text-gray-600 dark:text-gray-400',
    'text-red-600 dark:text-red-400',
    'text-orange-600 dark:text-orange-400',
    'text-amber-600 dark:text-amber-400',
    'text-yellow-600 dark:text-yellow-400',
    'text-lime-600 dark:text-lime-400',
    'text-green-600 dark:text-green-400',
    'text-emerald-600 dark:text-emerald-400',
    'text-teal-600 dark:text-teal-400',
    'text-cyan-600 dark:text-cyan-400',
    'text-sky-600 dark:text-sky-400',
    'text-blue-600 dark:text-blue-400',
    'text-indigo-600 dark:text-indigo-400',
    'text-violet-600 dark:text-violet-400',
    'text-purple-600 dark:text-purple-400',
    'text-fuchsia-600 dark:text-fuchsia-400',
    'text-pink-600 dark:text-pink-400',
    'text-rose-600 dark:text-rose-400',
];

/** A stable palette entry per project name (lowercased, so renaming the case keeps the color). */
function monogramColor(name: string): string {
    let i = 0;
    for (const g of name.normalize('NFKC').trim().toLowerCase() || 'project')
        i = (i * 31 + (g.codePointAt(0) || 0)) % MONOGRAM_COLORS.length;
    return MONOGRAM_COLORS[i]!;
}

/**
 * The project's mark: its favicon when the folder has one (served by Forge), else the monogram tile (letters in the
 * hue on a 14% tint of it, 25% corner radius), as the reference app falls back.
 */
export function ProjectBadge({ name, projectId, className }: { name: string; projectId?: string; className?: string }) {
    const [failed, setFailed] = React.useState(false);
    if (projectId && !failed)
        return (
            <img
                alt=""
                aria-hidden
                src={`/api/projects/${encodeURIComponent(projectId)}/favicon`}
                onError={() => setFailed(true)}
                className={cn('size-4 shrink-0 rounded-[3px] object-contain', className)}
            />
        );
    const text = initials(name);
    return (
        <span aria-hidden className={cn('inline-flex size-4 shrink-0 items-center justify-center', className)}>
            <svg
                viewBox="0 0 16 16"
                className={cn('size-full overflow-hidden rounded-[25%] font-mono select-none', monogramColor(name))}
                style={{ backgroundColor: 'color-mix(in srgb, currentColor 14%, transparent)' }}
            >
                <text
                    x="8"
                    y="10.8"
                    textAnchor="middle"
                    fill="currentColor"
                    fontSize="8.25"
                    fontWeight="700"
                    textLength={Array.from(text).length === 1 ? 6 : 12}
                    lengthAdjust="spacingAndGlyphs"
                >
                    {text}
                </text>
            </svg>
        </span>
    );
}

export interface CardChat {
    id: string;
    title: string;
    updatedAt: string;
    running?: boolean;
    projectId: string;
    projectName?: string;
    modelName?: string;
    waiting?: 'approval' | 'input' | 'failed' | null;
    /** A draft plan written by the newest turn, nothing waiting (server store.ts planReady). */
    planReady?: boolean;
    finishedAt?: string | null;
    visitedAt?: string | null;
    pinned?: boolean;
}

type Status = 'working' | 'approval' | 'input' | 'failed' | 'plan' | 'done';

/** Label, icon and tone per status (the reference sidebar's top status). */
const STATUS: Record<Status, { label: string; icon: typeof CircleDashedIcon; tone: string }> = {
    working: { label: 'Working', icon: CircleDashedIcon, tone: 'text-info-foreground' },
    approval: { label: 'Approval', icon: ShieldQuestionIcon, tone: 'text-warning-foreground' },
    input: { label: 'Input', icon: MessageCircleQuestionIcon, tone: 'text-indigo-600 dark:text-indigo-300' },
    failed: { label: 'Failed', icon: CircleAlertIcon, tone: 'text-destructive-foreground' },
    // The reference app's violet "Plan Ready" (Sidebar.logic.ts).
    plan: { label: 'Plan Ready', icon: ListChecksIcon, tone: 'text-violet-600 dark:text-violet-300/90' },
    done: { label: 'Done', icon: CircleCheckIcon, tone: 'text-success-foreground' },
};

/**
 * A chat's status and whether its row recedes, as the reference sidebar decides: a pending request wins, then a live
 * run, then a failure, then a plan ready for review, then a finished turn the user hasn't opened since (never-opened
 * chats aren't "unread").
 * @param c the chat summary
 * @param active whether it is the open chat
 */
export function chatStatus(c: CardChat, active: boolean): { status: Status | null; recede: boolean } {
    const seen = (at: string | null | undefined) => !!c.visitedAt && !!at && at <= c.visitedAt;
    const unread = !!c.finishedAt && !!c.visitedAt && c.finishedAt > c.visitedAt;
    let status: Status | null = null;
    if (c.waiting === 'approval') status = 'approval';
    else if (c.waiting === 'input') status = 'input';
    else if (c.running) status = 'working';
    else if (c.waiting === 'failed' && !seen(c.updatedAt)) status = 'failed';
    else if (c.planReady) status = 'plan';
    else if (unread) status = 'done';
    // Active rows and rows asking for the user never recede; working rows and read rows do.
    const recede =
        !active &&
        status !== 'input' &&
        status !== 'plan' &&
        (status === 'working' || ((status === null || status === 'approval') && !unread));
    return { status, recede };
}

/** The status label (icon + word) in the given icon size. */
function StatusLabel({ status, iconClass }: { status: Status; iconClass: string }) {
    const s = STATUS[status];
    const Icon = s.icon;
    return (
        <span className={cn('inline-flex items-center gap-1 font-medium', s.tone)}>
            <Icon aria-hidden className={iconClass} />
            {s.label}
        </span>
    );
}

/**
 * One chat row.
 * @param showProject the card variant (the Recent view names the project); false = the folder variant in a group
 * @param onPin pins or unpins the chat (the hover action and the pin indicator)
 */
export function ChatCard({
    chat: c,
    active,
    showProject,
    onPin,
}: {
    chat: CardChat;
    active: boolean;
    showProject: boolean;
    onPin?: (pinned: boolean) => void;
}) {
    const { status, recede } = chatStatus(c, active);
    const pin = (e: React.MouseEvent, pinned: boolean) => {
        // The row is a link: the buttons inside must not navigate.
        e.preventDefault();
        e.stopPropagation();
        onPin?.(pinned);
    };
    // Pinned rows show the pin; hovering it offers Unpin (PinOff), as the reference row does.
    const pinIndicator = c.pinned ? (
        <button
            type="button"
            aria-label="Unpin chat"
            title="Unpin chat"
            onClick={(e) => pin(e, false)}
            className="group/unpin inline-flex shrink-0 cursor-pointer items-center rounded-sm text-muted-foreground/65 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
            <PinIcon aria-hidden className="size-3 group-hover/unpin:hidden" />
            <PinOffIcon aria-hidden className="hidden size-3 group-hover/unpin:block" />
        </button>
    ) : null;
    // The status / time slot. On row hover the label fades and the row action (Pin) takes its place.
    const slot = (
        <span className="relative ml-auto flex h-5 min-w-8 shrink-0 items-stretch justify-end text-xs">
            <span className="pointer-events-none flex items-center self-center text-secondary-label tabular-nums group-hover/sidebar-row:absolute group-hover/sidebar-row:right-0 group-hover/sidebar-row:opacity-0 group-has-[:focus-visible]/sidebar-row:absolute group-has-[:focus-visible]/sidebar-row:opacity-0">
                {status ? (
                    <StatusLabel status={status} iconClass={showProject ? 'size-4' : 'size-3'} />
                ) : (
                    relTime(c.updatedAt)
                )}
            </span>
            {onPin && !c.pinned && (
                <span className="pointer-events-none absolute inset-y-0 right-0 flex items-stretch opacity-0 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:static group-hover/sidebar-row:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:static has-[:focus-visible]:opacity-100">
                    <button
                        type="button"
                        aria-label="Pin chat"
                        title="Pin chat"
                        onClick={(e) => pin(e, true)}
                        className="-mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    >
                        <PinIcon className="size-3.5" />
                        Pin
                    </button>
                </span>
            )}
        </span>
    );
    const title = (
        <span className="relative min-w-0 flex-1 overflow-hidden">
            <span
                className={cn(
                    'block min-w-0 truncate text-sm transition-opacity motion-reduce:transition-none',
                    recede
                        ? 'font-normal text-foreground/75 group-hover/sidebar-row:text-foreground'
                        : 'font-medium text-foreground',
                    c.running && 'text-muted-foreground'
                )}
            >
                {c.title}
            </span>
            {c.running && <ActivityShimmerOverlay className="truncate text-sm">{c.title}</ActivityShimmerOverlay>}
        </span>
    );
    return (
        <Link
            to="/p/$projectId/c/$chatId"
            params={{ projectId: c.projectId, chatId: c.id }}
            aria-label={status ? `${c.title}, ${STATUS[status].label}` : c.title}
            aria-current={active ? 'page' : undefined}
            className={cn(
                'group/sidebar-row relative block overflow-hidden rounded-md px-2.5 outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
                showProject ? 'py-2' : 'flex h-9 items-center gap-2.5',
                showProject && c.modelName ? 'h-[4.875rem]' : !showProject ? '' : 'h-auto',
                active
                    ? 'bg-sidebar-row-active text-sidebar-foreground ring-1 ring-sidebar-border/70 ring-inset dark:ring-0'
                    : recede
                      ? 'text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground'
                      : 'text-sidebar-foreground hover:bg-sidebar-row-hover',
                recede &&
                    status === 'working' &&
                    'opacity-70 transition-opacity hover:opacity-100 focus-within:opacity-100 motion-reduce:transition-none'
            )}
        >
            {showProject ? (
                <>
                    <div className="flex h-5 min-w-0 items-center gap-1.5">
                        {c.projectName && <ProjectBadge name={c.projectName} projectId={c.projectId} />}
                        {pinIndicator}
                        <span className="min-w-0 flex-1 truncate text-xs font-normal text-secondary-label">
                            {c.projectName}
                        </span>
                        {slot}
                    </div>
                    <div className="mt-1 flex min-w-0 items-center gap-1.5">{title}</div>
                    {c.modelName && (
                        <div className="mt-0.5 flex h-5 min-w-0 items-center gap-1.5 text-xs text-secondary-label">
                            <BotIcon className="size-3.5 shrink-0 text-icon-muted" />
                            <span className="truncate">{c.modelName}</span>
                        </div>
                    )}
                </>
            ) : (
                <>
                    {title}
                    {pinIndicator}
                    {slot}
                </>
            )}
        </Link>
    );
}
