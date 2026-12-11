/** A stretch of a message: plain text, or a web address with the text to show for it. */
export type MessagePart = { text: string; href?: string };

/**
 * Splits a message at its web addresses, so they can be shown as links. The shown text drops `https://`, and the
 * punctuation after an address stays text.
 * @param message the message
 * @returns the parts in order
 */
export function messageParts(message: string): MessagePart[] {
    const parts: MessagePart[] = [];
    let at = 0;
    for (const m of message.matchAll(/https:\/\/[^\s<>"]*[^\s<>".,;:!?)]/g)) {
        if (m.index > at) parts.push({ text: message.slice(at, m.index) });
        parts.push({ text: m[0].slice('https://'.length), href: m[0] });
        at = m.index + m[0].length;
    }
    if (at < message.length) parts.push({ text: message.slice(at) });
    return parts;
}
