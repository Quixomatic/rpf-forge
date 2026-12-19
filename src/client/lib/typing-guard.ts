/**
 * The composer's typing guard (as T3 Code does it): an approval that shows up while the person is typing in
 * the composer is held back, so the Enter that finishes their sentence can't decline a request they never saw. A held
 * approval stays pending and out of the composer's action row until typing pauses, the composer loses focus or the
 * message is sent; then it shows as usual. Pure, so test/typing-guard.ts runs it under bun.
 */

/** How long typing must pause before held approvals show. */
export const TYPING_IDLE_MS = 1500;

/** The guard's state. */
export interface TypingGuardState {
    /** Approval ids the guard has already seen (shown or held). */
    seen: ReadonlySet<string>;
    /** Approval ids held back because they arrived mid-typing. */
    held: ReadonlySet<string>;
    /** Whether the composer has focus. */
    focused: boolean;
    /** When the person last typed (ms), -Infinity when the last typing is over. */
    lastTypedAt: number;
}

/** What happened. */
export type TypingGuardEvent =
    | { type: 'approvals'; ids: readonly string[]; now: number }
    | { type: 'typed'; now: number }
    | { type: 'focus' }
    | { type: 'blur' }
    | { type: 'sent' }
    | { type: 'idle' };

/** A fresh guard: nothing seen, nothing held, composer not focused. */
export function initialTypingGuard(): TypingGuardState {
    return { seen: new Set(), held: new Set(), focused: false, lastTypedAt: -Infinity };
}

/**
 * The next state.
 * @param s the current state
 * @param e the event
 * @returns the new state (the same object when nothing changed, so React skips a render)
 */
export function stepTypingGuard(s: TypingGuardState, e: TypingGuardEvent): TypingGuardState {
    switch (e.type) {
        case 'approvals': {
            const typing = s.focused && e.now - s.lastTypedAt < TYPING_IDLE_MS;
            const seen = new Set(s.seen);
            // Answered approvals leave the held set with the list.
            const held = new Set([...s.held].filter((id) => e.ids.includes(id)));
            for (const id of e.ids) {
                // Only a first sighting can be held: one already shown stays shown.
                if (!seen.has(id) && typing) held.add(id);
                seen.add(id);
            }
            if (seen.size === s.seen.size && sameSet(held, s.held)) return s;
            return { ...s, seen, held };
        }
        case 'typed':
            return { ...s, lastTypedAt: e.now };
        case 'focus':
            return s.focused ? s : { ...s, focused: true };
        case 'blur':
        case 'sent':
        case 'idle':
            if (!s.held.size && s.lastTypedAt === -Infinity && (e.type !== 'blur' || !s.focused)) return s;
            return {
                ...s,
                held: s.held.size ? new Set() : s.held,
                lastTypedAt: -Infinity,
                focused: e.type === 'blur' ? false : s.focused,
            };
    }
}

/**
 * Whether two sets hold the same ids.
 * @param a one set
 * @param b the other
 */
function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
    if (a.size !== b.size) return false;
    for (const x of a) if (!b.has(x)) return false;
    return true;
}
