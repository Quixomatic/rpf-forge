import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

/**
 * The timeline minimap's model (the reference app's turn navigator): one item per user message, carrying its text and
 * the turn's final reply for the hover preview, plus the rail's layout math. Pure functions, so `test/minimap.ts`
 * checks them without a browser.
 */

export interface MinimapItem {
    /** The user message's id (also its `data-timeline-message` row). */
    id: string;
    /** The message's index in the chat. */
    rowIndex: number;
    /** The user's text ('' for a message with only attachments). */
    userText: string | null;
    /** The text of the turn's last reply, if any. */
    assistantText: string | null;
}

/** The message shape the builder reads (the AI SDK's UI message, narrowed). */
interface MessageLike {
    id: string;
    role: string;
    parts: ReadonlyArray<{ type: string; text?: string }>;
}

/** A message's text parts joined, or null when it has none. */
function messageText(m: MessageLike): string | null {
    const texts = m.parts.filter((p) => p.type === 'text' && typeof p.text === 'string').map((p) => p.text!);
    return texts.length ? texts.join('\n') : null;
}

/**
 * One item per user message, in order; the reply text is the last assistant text before the next user message.
 * @param messages the chat's messages
 */
export function deriveMinimapItems(messages: ReadonlyArray<MessageLike>): MinimapItem[] {
    const items: MinimapItem[] = [];
    messages.forEach((m, index) => {
        if (m.role !== 'user') return;
        let assistantText: string | null = null;
        for (let j = index + 1; j < messages.length && messages[j]!.role !== 'user'; j++) {
            const text = messageText(messages[j]!);
            if (messages[j]!.role === 'assistant' && text !== null) assistantText = text;
        }
        items.push({ id: m.id, rowIndex: index, userText: messageText(m) ?? '', assistantText });
    });
    return items;
}

/** mdast node types whose children run together (inline content); every other parent separates them with a space. */
const INLINE_PARENTS = new Set([
    'paragraph',
    'heading',
    'tableCell',
    'emphasis',
    'strong',
    'delete',
    'link',
    'linkReference',
]);

/** The rendered text of an mdast node, without markup, link targets or footnotes. */
function nodeText(node: any): string {
    switch (node.type) {
        case 'text':
        case 'inlineCode':
        case 'code':
            return node.value;
        case 'break':
            return ' ';
        case 'image':
        case 'imageReference':
            return String(node.alt || '');
        // Footnote markers and definitions aren't part of the message's prose.
        case 'footnoteReference':
        case 'footnoteDefinition':
        case 'definition':
        case 'html':
            return '';
    }
    if (!Array.isArray(node.children)) return '';
    return node.children.map(nodeText).join(INLINE_PARENTS.has(node.type) ? '' : ' ');
}

/** Markdown as one line of the text it renders. */
export function markdownPlainText(markdown: string): string {
    const tree = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
    return nodeText(tree).replace(/\s+/g, ' ').trim();
}

/** Whether cutting `s` at `at` would split a surrogate pair (an emoji's two halves). */
function splitsSurrogatePair(s: string, at: number): boolean {
    if (at <= 0 || at >= s.length) return false;
    const hi = s.charCodeAt(at - 1);
    const lo = s.charCodeAt(at);
    return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff;
}

/** The preview shows a few lines: only the first 1,500 characters are parsed (long or streaming replies). */
function preview(markdown: string | null): string | null {
    if (markdown === null) return null;
    const text = markdownPlainText(markdown.slice(0, splitsSurrogatePair(markdown, 1500) ? 1499 : 1500));
    return text.length ? text : null;
}

/** The item as the hover card shows it: both texts as plain one-line prose (null when empty). */
export function minimapPreview(item: MinimapItem | null): MinimapItem | null {
    return item && { ...item, userText: preview(item.userText), assistantText: preview(item.assistantText) };
}

/* ---------------- Layout (the reference rail's constants) ---------------- */

/** Fewer turns than this show no minimap. */
export const MINIMAP_MIN_ITEMS = 2;
/** Where a selected turn lands: this far below the top of the timeline. */
export const MINIMAP_TARGET_OFFSET = 24;
/** Natural spacing between strips. */
const ITEM_SPACING = 8;
/** Strips are 2px; centers closer than this merge once layout rounds them. */
const MIN_MARK_SPACING = 5;
/** A gutter this wide keeps the rail visible without hovering. */
const PERSISTENT_GUTTER = 48;
const HIT_STRIP_LEFT = 32;
const HIT_STRIP_MAX_WIDTH = 40;
/** The previous / next buttons need this much collapsed width to be reachable. */
const NAVIGATION_REACH = 14;

/** The rail height: 8px per gap, capped so endpoint previews still fit above and below. */
export function minimapHeightStyle(count: number): string {
    return `min(${Math.max(1, (count - 1) * ITEM_SPACING)}px, max(4rem, calc(100% - 14.75rem)))`;
}

/** An item's position on the rail, 0–100%. */
export function minimapTopPercent(index: number, count: number): number {
    if (count <= 1) return 0;
    return (Math.max(0, Math.min(index, count - 1)) / (count - 1)) * 100;
}

/** How many strips fit the measured rail; past that, neighboring items share a strip. */
export function minimapMarkCount(count: number, railHeight: number): number {
    if (railHeight <= 0) return count;
    return Math.min(count, Math.max(2, Math.floor(railHeight / MIN_MARK_SPACING) + 1));
}

/** The strip nearest an item's own position. */
export function minimapMarkIndex(index: number, count: number, marks: number): number {
    if (marks >= count) return index;
    return Math.round((index / (count - 1)) * (marks - 1));
}

/** The item under the pointer on the rail (nearest by position), or null for an empty rail. */
export function minimapIndexFromPointer(o: { count: number; railTop: number; railHeight: number; y: number }) {
    if (o.count <= 0 || o.railHeight <= 0) return null;
    if (o.count === 1) return 0;
    const progress = Math.max(0, Math.min(1, (o.y - o.railTop) / o.railHeight));
    return Math.max(0, Math.min(o.count - 1, Math.round(progress * (o.count - 1))));
}

/** A turn spans its user message up to the next one, so a long reply keeps its strip lit. */
export function minimapTurnVisible(
    start: number,
    nextStart: number | undefined,
    visibleStart: number | null,
    visibleEnd: number | null
): boolean {
    return (
        visibleStart !== null &&
        visibleEnd !== null &&
        start <= visibleEnd &&
        (nextStart === undefined || nextStart > visibleStart)
    );
}

/** The turn being read: the first visible user message, else the turn before the visible rows. */
export function minimapCurrentIndex(o: {
    visibleStart: number | null;
    visibleEnd: number | null;
    rowIndices: ReadonlyArray<number>;
}): number | null {
    if (o.visibleStart === null || o.visibleEnd === null) return null;
    let preceding: number | null = null;
    for (const [index, row] of o.rowIndices.entries()) {
        if (row >= o.visibleStart) return row <= o.visibleEnd ? index : preceding;
        preceding = index;
    }
    return preceding;
}

/** Whether the gutter beside the lane is wide enough to show the rail at rest. */
export function minimapPersistent(gutter: number): boolean {
    return gutter >= PERSISTENT_GUTTER;
}

/** The rail's hover strip inside the gutter (a thin target at the edge when the gutter is narrow). */
export function minimapHitStrip(measured: number): { left: number; width: number } {
    const gutter = Number.isFinite(measured) ? Math.max(0, Math.floor(measured)) : 0;
    if (gutter < HIT_STRIP_LEFT + NAVIGATION_REACH) return { left: 0, width: Math.min(8, gutter) };
    return { left: HIT_STRIP_LEFT, width: Math.min(HIT_STRIP_MAX_WIDTH, gutter - HIT_STRIP_LEFT) };
}

/** Whether the previous / next buttons can be reached from the collapsed strip. */
export function minimapNavigationInteractive(width: number): boolean {
    return width >= NAVIGATION_REACH;
}
