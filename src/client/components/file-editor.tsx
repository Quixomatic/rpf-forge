import * as React from 'react';
import { EditorState, Compartment } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, defaultHighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { useIsDark } from '@/lib/ui-state';

/**
 * A CodeMirror 6 editor for a file tab: line numbers, history, search, bracket matching, the language by extension,
 * light / dark. Ctrl/⌘+S calls `onSave`. Loaded lazily with the File tab.
 */

/** The language extension for a path. */
function language(path: string) {
    if (/\.(tsx?|jsx?|mjs|cjs)$/.test(path))
        return javascript({ jsx: /x$/.test(path), typescript: /\.tsx?$/.test(path) });
    if (/\.json$/.test(path)) return json();
    if (/\.css$/.test(path)) return css();
    if (/\.html?$/.test(path)) return html();
    return [];
}

const theme = (dark: boolean) =>
    EditorView.theme(
        {
            '&': {
                height: '100%',
                fontSize: '12.5px',
                backgroundColor: 'var(--background)',
                color: 'var(--foreground)',
            },
            '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.6' },
            '.cm-gutters': { backgroundColor: 'var(--background)', color: 'var(--muted-foreground)', border: 'none' },
            '.cm-activeLine': { backgroundColor: 'color-mix(in oklab, var(--foreground) 4%, transparent)' },
            '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--foreground)' },
            '&.cm-focused': { outline: 'none' },
            '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
                backgroundColor: 'color-mix(in oklab, var(--primary) 25%, transparent) !important',
            },
            '.cm-cursor': { borderLeftColor: 'var(--foreground)' },
        },
        { dark }
    );

export default function FileEditor({
    path,
    content,
    readOnly,
    onChange,
    onSave,
}: {
    path: string;
    content: string;
    readOnly?: boolean;
    onChange: (text: string) => void;
    onSave: () => void;
}) {
    const host = React.useRef<HTMLDivElement>(null);
    const view = React.useRef<EditorView | null>(null);
    const themeConf = React.useRef(new Compartment());
    const dark = useIsDark();
    const saveRef = React.useRef(onSave);
    saveRef.current = onSave;
    const changeRef = React.useRef(onChange);
    changeRef.current = onChange;

    React.useEffect(() => {
        if (!host.current) return;
        const v = new EditorView({
            parent: host.current,
            state: EditorState.create({
                doc: content,
                extensions: [
                    lineNumbers(),
                    highlightActiveLineGutter(),
                    highlightActiveLine(),
                    history(),
                    indentOnInput(),
                    bracketMatching(),
                    highlightSelectionMatches(),
                    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
                    language(path),
                    EditorState.readOnly.of(!!readOnly),
                    keymap.of([
                        { key: 'Mod-s', run: () => (saveRef.current(), true), preventDefault: true },
                        indentWithTab,
                        ...defaultKeymap,
                        ...historyKeymap,
                        ...searchKeymap,
                    ]),
                    themeConf.current.of(theme(dark)),
                    EditorView.updateListener.of((u) => {
                        if (u.docChanged) changeRef.current(u.state.doc.toString());
                    }),
                ],
            }),
        });
        view.current = v;
        return () => v.destroy();
        // A new path or a reloaded file remounts the editor (the parent keys it).
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [path]);

    React.useEffect(() => {
        view.current?.dispatch({ effects: themeConf.current.reconfigure(theme(dark)) });
    }, [dark]);

    return <div ref={host} className="h-full overflow-hidden" />;
}
