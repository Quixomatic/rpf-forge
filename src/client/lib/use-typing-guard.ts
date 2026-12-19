import React from 'react';
import { initialTypingGuard, stepTypingGuard, TYPING_IDLE_MS, type TypingGuardEvent } from './typing-guard.ts';

/**
 * The composer's typing guard for one chat (lib/typing-guard.ts): feed it the pending approval ids and the composer's
 * typing, focus, blur and sends; it says which approvals are held back for now.
 * @param scope the chat id (a new chat starts a fresh guard)
 * @param ids the ids of the approvals waiting now
 * @returns the held ids and the composer's event handlers
 */
export function useTypingGuard(scope: string, ids: readonly string[]) {
    const [state, setState] = React.useState(() => ({ scope, guard: initialTypingGuard() }));
    const key = ids.join('\n');
    // A new chat starts fresh (focus carries over: the composer is the same element).
    if (state.scope !== scope) {
        setState({ scope, guard: { ...initialTypingGuard(), focused: state.guard.focused } });
    }
    const dispatch = React.useCallback((e: TypingGuardEvent) => {
        setState((cur) => {
            const next = stepTypingGuard(cur.guard, e);
            return next === cur.guard ? cur : { ...cur, guard: next };
        });
    }, []);
    // The approval list is reported on every change of it (an approval arriving is the moment the guard decides).
    React.useEffect(() => {
        dispatch({ type: 'approvals', ids: key ? key.split('\n') : [], now: Date.now() });
    }, [key, dispatch]);
    // Held approvals show once typing has paused long enough.
    const { held, lastTypedAt } = state.guard;
    React.useEffect(() => {
        if (!held.size) return;
        const t = window.setTimeout(
            () => dispatch({ type: 'idle' }),
            Math.max(0, lastTypedAt + TYPING_IDLE_MS - Date.now())
        );
        return () => window.clearTimeout(t);
    }, [held, lastTypedAt, dispatch]);
    // Between an approval's arrival and the approvals effect, it is unseen: hold it already when typing is under way, so
    // it never flashes into the composer for one render.
    const { seen, focused } = state.guard;
    const typingNow = focused && Date.now() - lastTypedAt < TYPING_IDLE_MS;
    const unseen = typingNow ? ids.filter((id) => !seen.has(id)) : [];
    const shownHeld = unseen.length ? new Set([...held, ...unseen]) : held;
    return {
        held: shownHeld as ReadonlySet<string>,
        onTyped: React.useCallback(() => dispatch({ type: 'typed', now: Date.now() }), [dispatch]),
        onFocus: React.useCallback(() => dispatch({ type: 'focus' }), [dispatch]),
        onBlur: React.useCallback(() => dispatch({ type: 'blur' }), [dispatch]),
        onSent: React.useCallback(() => dispatch({ type: 'sent' }), [dispatch]),
    };
}
