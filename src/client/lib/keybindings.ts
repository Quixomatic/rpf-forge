import { isMac } from './utils';

/**
 * Forge's keyboard shortcuts (Settings › Keybindings), on the reference app's model: a catalog of commands with
 * default keys, the user's changes from forge.json on top (one per command; '' = unassigned), and one keydown
 * listener in the shell that runs the matching command. Keys are written as `mod+shift+o` (`mod` = ⌘ on macOS,
 * Ctrl elsewhere).
 */

/** A command a shortcut can run. */
export interface KeyCommand {
    id: string;
    label: string;
    group: 'General' | 'Panels' | 'Chat';
    /** The default key ('' = none by default). */
    key: string;
    /** Also runs while typing in a field (layout toggles do; everything else waits for the field to lose focus). */
    inFields?: boolean;
}

/** The catalog: Forge's existing shortcuts (design §2, §3.4) plus the reference app's that have a Forge counterpart. */
export const KEY_COMMANDS: KeyCommand[] = [
    { id: 'commandPalette.toggle', label: 'Command palette', group: 'General', key: 'mod+k', inFields: true },
    { id: 'settings.open', label: 'Open settings', group: 'General', key: 'mod+,', inFields: true },
    { id: 'usage.open', label: 'Open usage', group: 'General', key: 'mod+u' },
    { id: 'navigation.back', label: 'Go back', group: 'General', key: 'mod+[' },
    { id: 'navigation.forward', label: 'Go forward', group: 'General', key: 'mod+]' },
    { id: 'sidebar.toggle', label: 'Toggle sidebar', group: 'Panels', key: 'mod+b', inFields: true },
    { id: 'rightPanel.toggle', label: 'Toggle right panel', group: 'Panels', key: 'mod+j', inFields: true },
    { id: 'terminal.toggle', label: 'Toggle terminal', group: 'Panels', key: 'mod+`', inFields: true },
    { id: 'preview.toggle', label: 'Show preview', group: 'Panels', key: 'mod+shift+j', inFields: true },
    { id: 'diff.toggle', label: 'Show diff', group: 'Panels', key: 'mod+d' },
    { id: 'chat.new', label: 'New chat', group: 'Chat', key: 'mod+shift+o', inFields: true },
    // The composer's voice input handles it, only while voice input is on (speech/shortcut.ts).
    { id: 'composer.dictation', label: 'Dictate (voice input)', group: 'Chat', key: 'mod+shift+d', inFields: true },
];

/** The keys the user changed: command id → key. */
export type KeyOverrides = { command: string; key: string }[];

/** A command's effective key with the user's change applied. */
export function keyFor(cmd: KeyCommand, overrides: KeyOverrides): string {
    const o = overrides.find((x) => x.command === cmd.id);
    return o ? o.key : cmd.key;
}

/** Event codes that name a key whatever the layout or Shift does to `event.key`. */
const CODE_KEYS: Record<string, string> = {
    Backquote: '`',
    Comma: ',',
    Period: '.',
    Slash: '/',
    BracketLeft: '[',
    BracketRight: ']',
    Minus: '-',
    Equal: '=',
    Semicolon: ';',
    Quote: "'",
    Backslash: '\\',
};

/**
 * The shortcut string a keydown would record ('' for a bare modifier press).
 * @param e the keyboard event
 */
export function keyFromEvent(e: KeyboardEvent): string {
    if (['Control', 'Meta', 'Shift', 'Alt'].includes(e.key)) return '';
    const parts: string[] = [];
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (mod) parts.push('mod');
    if (isMac && e.ctrlKey) parts.push('ctrl');
    if (!isMac && e.metaKey) parts.push('meta');
    if (e.altKey) parts.push('alt');
    if (e.shiftKey) parts.push('shift');
    let key = '';
    if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3).toLowerCase();
    else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
    else if (CODE_KEYS[e.code]) key = CODE_KEYS[e.code]!;
    else key = e.key.length === 1 ? e.key.toLowerCase() : e.key.toLowerCase();
    if (key === ' ') key = 'space';
    parts.push(key);
    return parts.join('+');
}

/** Labels of a shortcut's parts for <Kbd> pills (⌘ ⇧ on macOS, Ctrl Shift elsewhere). */
export function keyParts(key: string): string[] {
    if (!key) return [];
    const names: Record<string, string> = isMac
        ? { mod: '⌘', ctrl: '⌃', alt: '⌥', shift: '⇧', meta: '⌘' }
        : { mod: 'Ctrl', ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', meta: 'Win' };
    return key.split('+').map((p, i, all) => {
        if (i < all.length - 1) return names[p] || p;
        if (p === 'space') return 'Space';
        if (p.startsWith('arrow')) return { arrowup: '↑', arrowdown: '↓', arrowleft: '←', arrowright: '→' }[p] || p;
        return p.length === 1 ? p.toUpperCase() : p[0]!.toUpperCase() + p.slice(1);
    });
}

/** A shortcut as one string ("Ctrl+Shift+O", "⌘⇧O"). */
export function keyLabel(key: string): string {
    return keyParts(key).join(isMac ? '' : '+');
}

/**
 * The commands that share a key with another command (conflicts), for the warning icon.
 * @param overrides the user's changes
 * @returns key → command ids, only for keys bound more than once
 */
export function conflicts(overrides: KeyOverrides): Map<string, string[]> {
    const by = new Map<string, string[]>();
    for (const c of KEY_COMMANDS) {
        const k = keyFor(c, overrides);
        if (!k) continue;
        by.set(k, [...(by.get(k) || []), c.id]);
    }
    for (const [k, ids] of by) if (ids.length < 2) by.delete(k);
    return by;
}
