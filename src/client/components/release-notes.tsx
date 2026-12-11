import * as React from 'react';
import ReactMarkdown from 'react-markdown';
import { ExternalLinkIcon } from 'lucide-react';
import type { ReleaseNotes } from '@quixomatic/rpf-core/update/release-notes.ts';
import { PopoverContent, PopoverRoot, PopoverTrigger, Tip } from './ui/primitives';

/**
 * What an update brings: the offered version's notes and those of the versions before it. Shown in a card on the
 * sidebar's update button and in Settings › About, by the desktop app's updater and by npm's alike (both keep the same
 * notes in their state, gathered from the packages' CHANGELOGs).
 */

/** The inline Markdown an item may use; anything else shows as its text. */
const INLINE_ELEMENTS = ['p', 'strong', 'em', 'code', 'a'];

/** How an item's Markdown renders (react-markdown passes each element's props). */
const INLINE_COMPONENTS = {
    /** An item is one line: no paragraph around it. */
    p: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    /** Inline code at the surrounding size; long paths and commands wrap. */
    code: ({ children }: { children?: React.ReactNode }) => (
        <code className="rounded bg-muted px-1 py-px font-mono text-[0.92em] wrap-anywhere">{children}</code>
    ),
    /** An item's bold lead. */
    strong: ({ children }: { children?: React.ReactNode }) => (
        <strong className="font-semibold text-foreground">{children}</strong>
    ),
    /** A link opens in the browser (the desktop app hands new windows to it). */
    a: ({ href, children }: { href?: string; children?: React.ReactNode }) => (
        <a
            href={href}
            target="_blank"
            rel="noreferrer noopener"
            className="text-foreground underline underline-offset-2"
        >
            {children}
        </a>
    ),
};

/**
 * A release day for the page ("Dec 9, 2026").
 * @param releasedAt an ISO date or time
 * @returns '' when it can't be read
 */
function releaseDay(releasedAt: string | undefined): string {
    const at = new Date(releasedAt ?? '');
    if (Number.isNaN(at.getTime())) return '';
    // A plain date is midnight UTC: in local time it could be the day before.
    const timeZone = /^\d{4}-\d{2}-\d{2}$/.test(releasedAt!) ? 'UTC' : undefined;
    return at.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone });
}

/**
 * The versions' notes, newest first, each with its parts of the product.
 * @param p.notes the notes
 * @param p.installed the version running now (its notes are marked)
 * @param p.omitted how many older versions were left out
 */
export function ReleaseNotesList(p: { notes: ReleaseNotes[]; installed: string; omitted?: number }) {
    return (
        <div className="space-y-5 text-xs leading-5 text-muted-foreground">
            {p.notes.map((n) => {
                const day = releaseDay(n.releasedAt);
                const more = n.totalItems - n.sections.reduce((sum, s) => sum + s.items.length, 0);
                return (
                    <section key={n.version} aria-label={`Version ${n.version}`}>
                        <h3 className="flex items-baseline gap-2 text-sm leading-5 font-semibold text-foreground">
                            {n.version}
                            {day && <span className="text-xs font-normal text-muted-foreground">{day}</span>}
                            {n.version === p.installed && (
                                <span className="rounded-full bg-muted px-1.5 text-2xs leading-4 font-medium text-muted-foreground">
                                    Installed
                                </span>
                            )}
                        </h3>
                        {n.sections.map((s) => (
                            <React.Fragment key={s.title}>
                                {s.title && <h4 className="mt-2 font-medium text-foreground/80">{s.title}</h4>}
                                <ul className="mt-1 list-disc space-y-1 pl-4 marker:text-muted-foreground/60">
                                    {s.items.map((item, i) => (
                                        <li key={i} className="wrap-break-word">
                                            <ReactMarkdown
                                                allowedElements={INLINE_ELEMENTS}
                                                unwrapDisallowed
                                                components={INLINE_COMPONENTS}
                                            >
                                                {item}
                                            </ReactMarkdown>
                                        </li>
                                    ))}
                                </ul>
                            </React.Fragment>
                        ))}
                        {more > 0 && <p className="mt-1">{more === 1 ? '1 more change' : `${more} more changes`}</p>}
                    </section>
                );
            })}
            {!!p.omitted && <p>{p.omitted === 1 ? '1 older version' : `${p.omitted} older versions`}</p>}
        </div>
    );
}

/**
 * The link to everything that changed.
 * @param p.href the release or CHANGELOG on GitHub
 */
export function ReleaseLink({ href }: { href: string }) {
    return (
        <a
            href={href}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex shrink-0 items-center gap-1 rounded-sm text-xs whitespace-nowrap text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
            View on GitHub
            <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
        </a>
    );
}

/** What the update button's card shows. */
export interface UpdateCard {
    /** What the update is waiting for, as the button's tooltip says it. */
    title: string;
    /** A second line (why the last try failed). */
    detail?: string;
    notes: ReleaseNotes[];
    installed: string;
    omitted?: number;
    href: string;
    /** A button at the card's end (restart, once the update is ready). */
    action?: React.ReactNode;
}

/**
 * The update button with its details: a tooltip, or with notes to show a card that opens on hover and keyboard focus
 * and can be pointed at, scrolled and tabbed into. A click stays the button's own.
 * @param p.card the card, null for the tooltip
 * @param p.tip the tooltip
 * @param p.open the card is open (the caller also opens it, when an update becomes ready)
 * @param p.onOpenChange opens or closes it
 * @param p.children the button
 */
export function UpdateDetails(p: {
    card: UpdateCard | null;
    tip: React.ReactNode;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    children: React.ReactElement<Record<string, unknown>>;
}) {
    const { card, onOpenChange } = p;
    const popup = React.useRef<HTMLDivElement>(null);
    return (
        <PopoverRoot
            open={p.open && !!card}
            onOpenChange={(open, details) => {
                // Pressing the button updates; it doesn't toggle the card.
                if (details.reason === 'trigger-press') return details.cancel();
                // Without a card nothing opens, and none may appear later by itself because of this hover.
                if (card) onOpenChange(open);
            }}
        >
            {/* One tree for both: swapping them would remount the button, losing its focus and spin. */}
            <Tip side="top" label={p.tip} disabled={!!card}>
                <PopoverTrigger
                    openOnHover
                    delay={150}
                    closeDelay={150}
                    onFocus={(e) => {
                        if (card && e.currentTarget.matches(':focus-visible')) onOpenChange(true);
                    }}
                    onBlur={(e) => {
                        // Tab leaves through Base UI's focus guard, which passes the focus on into the card.
                        const to = e.relatedTarget;
                        if (to?.hasAttribute('data-base-ui-focus-guard') || popup.current?.contains(to)) return;
                        onOpenChange(false);
                    }}
                    render={p.children}
                />
            </Tip>
            <PopoverContent side="top" align="end" initialFocus={false}>
                {card && (
                    <div
                        ref={popup}
                        data-testid="update-card"
                        className="flex max-h-[min(30rem,var(--available-height))] w-[min(26rem,calc(100vw-2rem))] flex-col"
                    >
                        <div className="shrink-0 border-b border-border/60 px-4 py-3">
                            <div className="text-sm leading-5 font-medium text-pretty">{card.title}</div>
                            {card.detail && (
                                <div className="mt-0.5 text-xs leading-4 text-muted-foreground">{card.detail}</div>
                            )}
                        </div>
                        <div
                            tabIndex={0}
                            role="region"
                            aria-label="What's changed"
                            className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                        >
                            <ReleaseNotesList notes={card.notes} installed={card.installed} omitted={card.omitted} />
                        </div>
                        <div className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-t border-border/60 px-4 py-2">
                            <ReleaseLink href={card.href} />
                            {card.action}
                        </div>
                    </div>
                )}
            </PopoverContent>
        </PopoverRoot>
    );
}
