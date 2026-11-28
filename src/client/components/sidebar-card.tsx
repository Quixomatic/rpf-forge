import { Link } from '@tanstack/react-router';
import { BotIcon, CircleDashedIcon } from 'lucide-react';
import { cn, relTime } from '@/lib/utils';
import { ActivityShimmerOverlay } from './ui/activity';

/**
 * The sidebar's card row (the reference sidebar's default thread row): 4.875rem tall, a 20px top line (the project's
 * badge and name, then a status or relative-time slot), the title, and a meta line (the chat's model).
 */

/** Two letters for a project badge: initials of its words, else its first two letters ("hr-portal" → "HP"). */
export function initials(name: string): string {
    const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
    const s = words.length > 1 ? words[0]![0]! + words[1]![0]! : (words[0] || name).slice(0, 2);
    return s.toUpperCase();
}

/** A stable hue per project name, for its badge. */
function hue(name: string): number {
    let h = 0;
    for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
    return h;
}

/** The small square project badge (letters on a tinted tile), standing in for a favicon. */
export function ProjectBadge({ name, className }: { name: string; className?: string }) {
    const h = hue(name);
    return (
        <span
            aria-hidden
            className={cn(
                'inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] text-[7.5px] leading-none font-bold tracking-tight',
                className
            )}
            style={{ background: `oklch(0.5 0.12 ${h} / 0.22)`, color: `oklch(0.72 0.14 ${h})` }}
        >
            {initials(name)}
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
}

/**
 * One chat as a card row.
 * @param showProject whether the top line names the project (the Recent view; inside a project group it doesn't)
 */
export function ChatCard({ chat: c, active, showProject }: { chat: CardChat; active: boolean; showProject: boolean }) {
    // The status / relative-time slot: on the top line in the Recent view, at the end of the title line in a group.
    const statusSlot = (
        <span className="ml-auto flex h-5 min-w-8 shrink-0 items-center justify-end text-xs text-secondary-label tabular-nums">
            {c.running ? (
                <span className="inline-flex items-center gap-1 font-medium text-info-foreground">
                    <CircleDashedIcon className="size-4" />
                    Working
                </span>
            ) : (
                relTime(c.updatedAt)
            )}
        </span>
    );
    return (
        <Link
            to="/p/$projectId/c/$chatId"
            params={{ projectId: c.projectId, chatId: c.id }}
            className={cn(
                'block rounded-md px-2.5 py-2 hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset',
                showProject && c.modelName ? 'h-[4.875rem]' : 'h-auto',
                active && 'bg-sidebar-row-active ring-1 ring-sidebar-border/70 ring-inset dark:ring-0'
            )}
        >
            {showProject && (
                <div className="flex h-5 min-w-0 items-center gap-1.5">
                    {c.projectName && <ProjectBadge name={c.projectName} />}
                    <span className="min-w-0 flex-1 truncate text-xs font-normal text-secondary-label">
                        {c.projectName}
                    </span>
                    {statusSlot}
                </div>
            )}
            <div className={cn('flex min-w-0 items-center gap-1.5', showProject && 'mt-1')}>
                <span className="relative min-w-0 flex-1 overflow-hidden">
                    <span
                        className={cn(
                            'block min-w-0 truncate text-sm',
                            active ? 'font-medium text-foreground' : 'text-foreground/90',
                            c.running && 'text-muted-foreground'
                        )}
                    >
                        {c.title}
                    </span>
                    {c.running && (
                        <ActivityShimmerOverlay className="truncate text-sm">{c.title}</ActivityShimmerOverlay>
                    )}
                </span>
                {!showProject && statusSlot}
            </div>
            {c.modelName && (
                <div className="mt-0.5 flex h-5 min-w-0 items-center gap-1.5 text-xs text-secondary-label">
                    <BotIcon className="size-3.5 shrink-0 opacity-80" />
                    <span className="truncate">{c.modelName}</span>
                </div>
            )}
        </Link>
    );
}
