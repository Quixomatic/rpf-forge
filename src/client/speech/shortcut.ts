import * as React from 'react';
import { keyFromEvent } from '@/lib/keybindings';
import type { VoiceInput } from './use-voice-input';

/**
 * The dictation shortcut: the Settings › Keybindings
 * key of "Dictate" (default Ctrl/⌘+Shift+D) starts and finishes a dictation, Escape cancels one. The mode comes from
 * Settings › Voice: `toggle` (press to start, press again to finish), `hold` (records while held), or `auto` (a tap
 * toggles; holding past 300 ms records while held).
 */

/** Holding the key longer than this makes `auto` a hold. */
export const HOLD_THRESHOLD_MS = 300;

/** The shortcut modes. */
export type DictationShortcutMode = 'auto' | 'hold' | 'toggle';

/**
 * Whether releasing the key finishes the dictation.
 * @param mode the mode
 * @param heldMs how long the key was held
 */
export function finishesOnRelease(mode: DictationShortcutMode, heldMs: number): boolean {
    return mode === 'hold' || (mode === 'auto' && heldMs >= HOLD_THRESHOLD_MS);
}

/**
 * Whether a key event comes from inside a dialog (Settings, a confirmation): Escape there closes the dialog first.
 * @param e the event
 */
function inDialog(e: KeyboardEvent): boolean {
    const t = e.target;
    return t instanceof Element && !!t.closest('[role="dialog"], [role="alertdialog"]');
}

/**
 * Binds the dictation shortcut to an editor's voice input while mounted.
 * @param o.voice the editor's voice input
 * @param o.key the shortcut (`mod+shift+d`; '' = unassigned)
 * @param o.mode the shortcut mode
 * @param o.disabled no starting (the editor can't take text now)
 */
export function useDictationShortcut(o: {
    voice: VoiceInput;
    key: string;
    mode: DictationShortcutMode;
    disabled?: boolean;
}): void {
    const latest = React.useRef(o);
    React.useLayoutEffect(() => {
        latest.current = o;
    });
    React.useEffect(() => {
        let pressed: {
            code: string;
            modifiers: string[];
            at: number;
            mode: DictationShortcutMode;
            starting: Promise<void>;
        } | null = null;
        let generation = 0;
        /**
         * A key went up (or the window lost focus): a hold ends the dictation.
         * @param e the event (null: blur)
         */
        const release = (e: KeyboardEvent | null) => {
            const press = pressed;
            if (!press) return;
            // macOS can skip the letter's keyup while ⌘ is held: releasing one of the chord's modifiers ends it too.
            if (e && (e.code || e.key) !== press.code && !press.modifiers.includes(e.key)) return;
            pressed = null;
            if (!finishesOnRelease(press.mode, performance.now() - press.at)) return;
            const mine = generation;
            void press.starting.then(() => {
                if (mine === generation) return latest.current.voice.stop();
            });
        };
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.isComposing || e.defaultPrevented) return;
            const { voice, key, mode, disabled } = latest.current;
            const phase = voice.state.phase;
            const active = phase !== 'idle' && phase !== 'error';
            if (e.key === 'Escape' && (pressed || active) && !inDialog(e)) {
                e.preventDefault();
                e.stopImmediatePropagation();
                pressed = null;
                generation += 1;
                voice.cancel();
                return;
            }
            if (!key || keyFromEvent(e) !== key) return;
            const canStart = !active;
            if (canStart && (!voice.available || disabled)) return;
            // Ours: the app's shortcut listener (main.tsx) must not also see it.
            e.preventDefault();
            e.stopImmediatePropagation();
            if (e.repeat || (!canStart && phase !== 'recording')) return;
            pressed = null;
            generation += 1;
            if (phase === 'recording') return void voice.stop();
            pressed = {
                code: e.code || e.key,
                modifiers: ['Alt', 'Control', 'Meta', 'Shift'].filter((m) => e.getModifierState(m)),
                at: performance.now(),
                mode,
                starting: voice.start(),
            };
        };
        const onKeyUp = (e: KeyboardEvent) => release(e);
        const onBlur = () => release(null);
        window.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('keyup', onKeyUp, true);
        window.addEventListener('blur', onBlur);
        return () => {
            window.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('keyup', onKeyUp, true);
            window.removeEventListener('blur', onBlur);
        };
    }, []);
}
