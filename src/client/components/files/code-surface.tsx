import * as React from 'react';
import type {
    File as FileInstance,
    FileContents,
    LineAnnotation,
    PostRenderPhase,
    SelectedLineRange,
} from '@pierre/diffs';
import {
    Editor,
    type EditorChangeEvent,
    type EditorFactory,
    type EditorOptions,
    type Position,
    type TextEdit,
} from '@pierre/diffs/edit';
import { EditProvider, File, Virtualizer } from '@pierre/diffs/react';
import { codeThemeName, PREFERRED_HIGHLIGHTER } from '@/lib/syntax-highlighting';
import { changeFileSave, flushFileSave, openFileSave } from '@/lib/file-saves';
import { lineEdits } from '@/lib/merge3';
import {
    commentRangeLabel,
    nextReviewCommentId,
    putReviewComment,
    removeReviewComment,
    useReviewComments,
} from '@/lib/review-comments';
import { CommentAnnotation } from './comment-annotation';
import { specifierAt } from '@quixomatic/rpf-core/workspace/import-targets.ts';

/**
 * The code view of the File tab, `@pierre/diffs`' file view and editor, as the reference app uses them: highlighted
 * by the shared "highlights" engine, line numbers, wrap or scroll, editable in place (typing autosaves through
 * lib/file-saves.ts), with the editor's own find (Ctrl/Cmd+F), undo and multi-cursor.
 *
 * Comments: hovering the gutter shows a "+" (Pierre's gutter utility); clicking it, or selecting lines by dragging the
 * line numbers, opens a comment draft under the last line. A sent comment goes to the composer as a chip and stays
 * annotated here while it waits there; edits that move its lines move it (and update the chip). Loaded lazily with the
 * File tab, so the editor code downloads only when a file opens.
 *
 * Ctrl/Cmd+click on an import specifier (`components:*`, `utilities:*`, `@portal/runtime`, a relative path) opens
 * its target (onOpenImport); the line underlines while the modifier is held over it.
 */

interface CommentEntry {
    id: string;
    kind: 'draft' | 'comment';
    startLine: number;
    endLine: number;
    text: string;
}
interface CommentGroup {
    entries: CommentEntry[];
}
type CommentLine = LineAnnotation<CommentGroup>;
type FileEditor = Editor<'file', CommentGroup, undefined>;

const createEditor: EditorFactory<CommentGroup, undefined> = (type, options, key) => new Editor(type, options, key);

/** The attribute marking a revealed line (a file opened at a line). */
const REVEAL_ATTR = 'data-file-line-reveal';

/** The attribute marking the import specifier under the pointer while Ctrl/Cmd is held. */
const LINK_ATTR = 'data-import-link';

/**
 * Styles inside the code view's shadow root: the code surface color (a touch off the panel in light, the panel in
 * dark), and the revealed line tinted through `--diffs-line-bg` (the editor paints selections above that layer, so
 * selected text on the line stays visible).
 */
const SURFACE_CSS = `
  diffs-container {
    --diffs-bg: var(--code-surface) !important;
    --diffs-light-bg: var(--code-surface) !important;
    --diffs-dark-bg: var(--code-surface) !important;
    --diffs-font-family: var(--font-mono) !important;
    background-color: var(--code-surface) !important;
    color: var(--foreground) !important;
  }
  [data-file] { transition: none; }
  [${REVEAL_ATTR}][data-line] {
    --diffs-line-bg: color-mix(in lab, var(--diffs-computed-diff-line-bg) 78%, var(--diffs-bg-selection-override, var(--diffs-selection-base))) !important;
  }
  [${LINK_ATTR}] {
    text-decoration: underline !important;
    cursor: pointer !important;
  }
  [${REVEAL_ATTR}][data-column-number] {
    background-color: color-mix(in lab, var(--diffs-computed-diff-line-bg) 68%, var(--diffs-bg-selection-number-override, var(--diffs-selection-base))) !important;
    color: var(--diffs-selection-number-fg) !important;
  }
`;

/** Moves each entry with its annotation's line (an edit above it shifts the anchor; the range keeps its length). */
function remap(lines: readonly CommentLine[]): CommentLine[] {
    return lines.map((a) => ({
        ...a,
        metadata: {
            entries: a.metadata.entries.map((e) => ({
                ...e,
                endLine: a.lineNumber,
                startLine: Math.max(1, a.lineNumber - (e.endLine - e.startLine)),
            })),
        },
    }));
}

/**
 * A short revision of a text for the view's cache key (the reference app's fileContentRevision: length and FNV-1a).
 * The key follows the text, not the disk hash: a merged or pending text shown over a disk version must not reuse
 * that version's cached rendering.
 * @param text the text
 */
function contentRevision(text: string): string {
    let h = 2_166_136_261;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 16_777_619);
    }
    return `${text.length}:${(h >>> 0).toString(36)}`;
}

/**
 * The editor position (zero-based line and character) of an offset in a text.
 * @param text the text
 * @param offset the offset
 */
function positionAt(text: string, offset: number): Position {
    const before = text.slice(0, offset);
    let line = 0;
    for (let i = before.indexOf('\n'); i >= 0; i = before.indexOf('\n', i + 1)) line++;
    return { line, character: offset - (before.lastIndexOf('\n') + 1) };
}

/**
 * The editor edits that turn the text it shows into a new one, line by line (lib/merge3.ts lineEdits), so the
 * editor keeps its caret and selections on their lines instead of reloading the whole file.
 * @param from the text the editor shows
 * @param to the new text
 */
function editsBetween(from: string, to: string): TextEdit[] {
    return lineEdits(from, to).map((e) => ({
        range: { start: positionAt(from, e.start), end: positionAt(from, e.end) },
        newText: e.text,
    }));
}

/**
 * The import specifier under a pointer event in the code view, read from the rendered line: the line row
 * (`data-line`) in the event's composed path, and the column under the pointer. The column comes from the caret
 * position at the point (exact, also between the line boxes of a wrapped line); browsers without
 * caretPositionFromPoint use the hit token (the text before it in the row, plus one).
 * @param e the pointer event
 * @returns the specifier and the token element under it, or null when the pointer isn't on one
 */
function importAt(e: MouseEvent): { specifier: string; token: HTMLElement } | null {
    const path = e.composedPath();
    const row = path.find((n): n is HTMLElement => n instanceof HTMLElement && n.hasAttribute('data-line'));
    if (!row) return null;
    const shadow = row.getRootNode();
    const caret = (
        document as Document & {
            caretPositionFromPoint?: (
                x: number,
                y: number,
                o?: { shadowRoots?: ShadowRoot[] }
            ) => { offsetNode: Node; offset: number } | null;
        }
    ).caretPositionFromPoint?.(e.clientX, e.clientY, {
        shadowRoots: shadow instanceof ShadowRoot ? [shadow] : [],
    });
    const hit = caret && row.contains(caret.offsetNode) ? caret.offsetNode : path[0];
    if (!(hit instanceof Node) || !row.contains(hit)) return null;
    let column = 0;
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (n === hit) {
            column += caret && caret.offsetNode === hit ? caret.offset : 1;
            break;
        }
        if (hit.contains(n)) {
            column += 1;
            break;
        }
        column += (n.textContent || '').length;
    }
    const specifier = specifierAt(row.textContent || '', column);
    const el = hit instanceof HTMLElement ? hit : hit.parentElement;
    return specifier && el ? { specifier, token: el } : null;
}

/** The text of lines start..end (1-based, inclusive). */
const linesOf = (text: string, start: number, end: number) =>
    text
        .split('\n')
        .slice(start - 1, end)
        .join('\n');

/**
 * The code view.
 * @param projectId the project (comments and saves are per project)
 * @param path the root-relative path
 * @param contents the text to show: the file on disk, or the unsaved text while edits are pending (a merge with a
 *   change on disk arrives this way); a change replaces the view's text
 * @param hash the version's hash (the save base)
 * @param readOnly engine-owned files: highlighted, not editable, no comments
 * @param dark the appearance
 * @param wrap wrap long lines instead of scrolling
 * @param revealLine a line to scroll to and mark
 * @param revealId changes when the same line is asked for again
 * @param onOpenImport Ctrl/Cmd+click on an import specifier (the file view opens its target)
 */
export default function CodeSurface({
    projectId,
    path,
    contents,
    hash,
    readOnly,
    dark,
    wrap,
    revealLine,
    revealId,
    onOpenImport,
}: {
    projectId: string;
    path: string;
    contents: string;
    hash: string;
    readOnly: boolean;
    dark: boolean;
    wrap: boolean;
    revealLine: number | null;
    revealId: number;
    onOpenImport?: (specifier: string) => void;
}) {
    const waiting = useReviewComments(projectId);
    const waitingIds = React.useMemo(() => new Set(waiting.map((c) => c.id)), [waiting]);
    const [annotations, setAnnotations] = React.useState<CommentLine[]>([]);
    const [selected, setSelected] = React.useState<SelectedLineRange | null>(null);
    const editorRef = React.useRef<FileEditor | null>(null);
    const rootRef = React.useRef<HTMLDivElement>(null);

    // The view keeps its own file object while the user types. A change from outside (the disk, or a merge of the
    // user's text with a change on disk) goes into an attached editor as edits (the layout effect below): replacing
    // the file object reloads the editor and drops its caret, so the next keystrokes landed at the end of the file
    // (B9 hr2). Without an editor the file object is replaced.
    const [external, setExternal] = React.useState<FileContents>(() => ({
        name: path,
        contents,
        cacheKey: `editor:${projectId}:${path}:${contentRevision(contents)}`,
    }));
    const [edited, setEdited] = React.useState<string | null>(null);
    const replace = (text: string) => {
        setExternal({ name: path, contents: text, cacheKey: `editor:${projectId}:${path}:${contentRevision(text)}` });
        setEdited(null);
    };
    if (contents !== (edited ?? external.contents) && !editorRef.current) replace(contents);
    const textRef = React.useRef(contents);
    textRef.current = edited ?? external.contents;
    React.useLayoutEffect(() => {
        const from = textRef.current;
        if (contents === from) return;
        const editor = editorRef.current;
        if (editor && !readOnly) {
            // Set first: the editor reports the change synchronously, and it isn't the user's to save.
            textRef.current = contents;
            try {
                if (editor.getText() === from) editor.applyEdits(editsBetween(from, contents), false);
            } catch {
                // Detached meanwhile: replaced below.
            }
            if (editor.getText() === contents) {
                setEdited(contents);
                return;
            }
        }
        replace(contents);
        // eslint-disable-next-line react-hooks/exhaustive-deps -- runs for a new text only
    }, [contents]);

    // The save session lives while the view does; leaving flushes the pending write. Each new version on disk is the
    // session's base (hash and text, the text for merging a refused write) unless edits are pending.
    const contentsRef = React.useRef(contents);
    contentsRef.current = contents;
    React.useEffect(() => {
        if (readOnly) return;
        openFileSave(projectId, path, hash, contentsRef.current);
    }, [projectId, path, hash, readOnly]);
    React.useEffect(() => () => flushFileSave(projectId, path), [projectId, path]);

    const editorOptions: EditorOptions<'file', CommentGroup, undefined> = {
        onAttach: (editor) => {
            editorRef.current = editor;
        },
        onComplete: () => {
            editorRef.current = null;
        },
    };

    const onEditChange = ({ file, lineAnnotations }: EditorChangeEvent<'file', CommentGroup, undefined>) => {
        // A change from outside (applied above) moves comments like typing does, but isn't saved as the user's edit.
        if (file.contents !== textRef.current) {
            setEdited(file.contents);
            changeFileSave(projectId, path, file.contents);
        }
        if (!lineAnnotations) return;
        const moved = remap(lineAnnotations as CommentLine[]);
        // The editor hands back the same array until an edit moves an annotation.
        setAnnotations((cur) => (cur === lineAnnotations ? cur : moved));
        for (const a of moved)
            for (const e of a.metadata.entries)
                if (e.kind === 'comment' && waitingIds.has(e.id))
                    putReviewComment(projectId, {
                        id: e.id,
                        filePath: path,
                        startLine: e.startLine,
                        endLine: e.endLine,
                        text: e.text,
                        lines: linesOf(file.contents, e.startLine, e.endLine),
                    });
    };

    const dropEntry = (id: string) => {
        setSelected(null);
        removeReviewComment(projectId, id);
        setAnnotations((cur) =>
            cur.flatMap((a) => {
                const entries = a.metadata.entries.filter((e) => e.id !== id);
                return entries.length ? [{ ...a, metadata: { entries } }] : [];
            })
        );
    };

    const submit = (id: string, text: string) => {
        setSelected(null);
        const entry = annotations.flatMap((a) => a.metadata.entries).find((e) => e.id === id);
        if (entry)
            putReviewComment(projectId, {
                id,
                filePath: path,
                startLine: entry.startLine,
                endLine: entry.endLine,
                text,
                lines: linesOf(textRef.current, entry.startLine, entry.endLine),
            });
        setAnnotations((cur) =>
            cur.map((a) => ({
                ...a,
                metadata: {
                    entries: a.metadata.entries.map((e) =>
                        e.id === id ? { ...e, kind: 'comment' as const, text } : e
                    ),
                },
            }))
        );
    };

    const beginComment = (range: SelectedLineRange) => {
        editorRef.current?.setSelections([]);
        editorRef.current?.blur();
        const startLine = Math.min(range.start, range.end);
        const endLine = Math.max(range.start, range.end);
        const draft: CommentEntry = { id: nextReviewCommentId(), kind: 'draft', startLine, endLine, text: '' };
        setAnnotations((cur) => {
            // One draft at a time: a new one replaces the open one.
            const rest = cur.flatMap((a) => {
                const entries = a.metadata.entries.filter((e) => e.kind !== 'draft');
                return entries.length ? [{ ...a, metadata: { entries } }] : [];
            });
            const at = rest.findIndex((a) => a.lineNumber === endLine);
            if (at < 0) return [...rest, { lineNumber: endLine, metadata: { entries: [draft] } }];
            return rest.map((a, i) => (i === at ? { ...a, metadata: { entries: [...a.metadata.entries, draft] } } : a));
        });
    };
    const drafting = annotations.some((a) => a.metadata.entries.some((e) => e.kind === 'draft'));

    // Clicking outside the view or pressing Escape in the editor clears the line selection (not while drafting).
    React.useEffect(() => {
        const root = rootRef.current;
        if (!root) return;
        const dismiss = () => {
            setSelected(null);
            editorRef.current?.setSelections([]);
            const active = root.querySelector('diffs-container')?.shadowRoot?.activeElement;
            if (active instanceof HTMLElement) active.blur();
        };
        const onDown = (e: PointerEvent) => {
            if (drafting || e.composedPath().includes(root)) return;
            dismiss();
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== 'Escape' || drafting) return;
            const focused = root.querySelector('diffs-container')?.shadowRoot?.activeElement;
            if (!focused?.hasAttribute('data-content')) return;
            e.stopImmediatePropagation();
            if (e.isComposing) return;
            e.preventDefault();
            dismiss();
        };
        document.addEventListener('pointerdown', onDown, true);
        document.addEventListener('keydown', onKey, true);
        return () => {
            document.removeEventListener('pointerdown', onDown, true);
            document.removeEventListener('keydown', onKey, true);
        };
    }, [drafting]);

    // Ctrl/Cmd+click on an import opens its target. The listeners sit on the view's light-DOM root in the capture
    // phase, so the editor inside the shadow root never sees the click (no caret move, no extra cursor). While the
    // modifier is held, the specifier under the pointer is underlined.
    const openImportRef = React.useRef(onOpenImport);
    openImportRef.current = onOpenImport;
    React.useEffect(() => {
        const root = rootRef.current;
        if (!root) return;
        let marked: HTMLElement | null = null;
        const unmark = () => {
            marked?.removeAttribute(LINK_ATTR);
            marked = null;
        };
        const hit = (e: MouseEvent) => (openImportRef.current && (e.ctrlKey || e.metaKey) ? importAt(e) : null);
        const onMove = (e: MouseEvent) => {
            const h = hit(e);
            if (h?.token === marked) return;
            unmark();
            if (h) {
                marked = h.token;
                marked.setAttribute(LINK_ATTR, '');
            }
        };
        const onDown = (e: MouseEvent) => {
            if (e.button !== 0 || !hit(e)) return;
            e.preventDefault();
            e.stopImmediatePropagation();
        };
        const onClick = (e: MouseEvent) => {
            if (e.button !== 0) return;
            const h = hit(e);
            if (!h) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            unmark();
            openImportRef.current?.(h.specifier);
        };
        const onKeyUp = (e: KeyboardEvent) => {
            if (e.key === 'Control' || e.key === 'Meta') unmark();
        };
        root.addEventListener('mousemove', onMove, true);
        root.addEventListener('pointerdown', onDown, true);
        root.addEventListener('mousedown', onDown, true);
        root.addEventListener('click', onClick, true);
        root.addEventListener('mouseleave', unmark);
        window.addEventListener('keyup', onKeyUp);
        return () => {
            unmark();
            root.removeEventListener('mousemove', onMove, true);
            root.removeEventListener('pointerdown', onDown, true);
            root.removeEventListener('mousedown', onDown, true);
            root.removeEventListener('click', onClick, true);
            root.removeEventListener('mouseleave', unmark);
            window.removeEventListener('keyup', onKeyUp);
        };
    }, []);

    // Revealing a line: scroll it to the middle once its row renders, and mark it.
    const revealed = React.useRef<number>(-1);
    const revealTries = React.useRef<{ id: number; n: number }>({ id: -1, n: 0 });
    const onPostRender = (
        node: HTMLElement,
        instance: FileInstance<CommentGroup, undefined>,
        phase: PostRenderPhase
    ) => {
        if (phase === 'unmount') return;
        const root = node.shadowRoot ?? node;
        for (const el of root.querySelectorAll(`[${REVEAL_ATTR}]`)) el.removeAttribute(REVEAL_ATTR);
        if (revealLine === null) return;
        const total = (instance.file?.contents ?? '').split('\n').length;
        const line = Math.min(Math.max(1, revealLine), total);
        root.querySelector(`[data-line="${line}"]`)?.setAttribute(REVEAL_ATTR, '');
        root.querySelector(`[data-column-number="${line}"]`)?.setAttribute(REVEAL_ATTR, '');
        if (revealed.current === revealId) return;
        const scroller = node.closest<HTMLElement>('.file-preview-virtualizer');
        if (!scroller) return;
        // The line's own row when it is rendered: exact, also with wrapped lines above it, and the reveal is done.
        // Otherwise scroll to an estimate (the height per line of the rows rendered so far); the rows rendered there
        // call this again, which finds the row (at most 8 tries per reveal).
        const target = root.querySelector<HTMLElement>(`[data-line="${line}"]`);
        const tries = revealTries.current.id === revealId ? revealTries.current.n + 1 : 1;
        revealTries.current = { id: revealId, n: tries };
        if (target || tries >= 8) revealed.current = revealId;
        const row = root.querySelector<HTMLElement>('[data-line]');
        const height = row?.getBoundingClientRect().height || 20;
        requestAnimationFrame(() => {
            if (target) {
                const top = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
                scroller.scrollTop = Math.max(0, scroller.scrollTop + top - scroller.clientHeight / 2 + height / 2);
            } else {
                // The height per line so far, from the furthest rendered row (wrapped lines make it more than one
                // row's height), extrapolated to the line.
                const rows = root.querySelectorAll<HTMLElement>('[data-line]');
                const last = rows[rows.length - 1];
                const n = Number(last?.getAttribute('data-line')) || 1;
                const lastTop = last
                    ? scroller.scrollTop + last.getBoundingClientRect().top - scroller.getBoundingClientRect().top
                    : 0;
                const perLine = n > 1 ? Math.max(height, lastTop / (n - 1)) : height;
                scroller.scrollTop = Math.max(0, (line - 1) * perLine - scroller.clientHeight / 2 + height / 2);
            }
        });
        // Sync the line selection the view shows (it doesn't notify back).
        requestAnimationFrame(() => instance.setSelectedLines(selected, { notify: false }));
    };

    return (
        <EditProvider createEditor={createEditor}>
            <div
                ref={rootRef}
                className="flex min-h-0 flex-1"
                style={
                    {
                        '--code-surface': dark
                            ? 'var(--background)'
                            : 'color-mix(in srgb, var(--card) 90%, var(--background))',
                    } as React.CSSProperties
                }
            >
                <Virtualizer
                    className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
                    config={{ overscrollSize: 600, intersectionObserverMargin: 1200 }}
                >
                    <File<CommentGroup>
                        file={external}
                        edit={!readOnly}
                        disableWorkerPool
                        editorOptions={editorOptions}
                        onEditChange={onEditChange}
                        options={{
                            disableFileHeader: true,
                            enableGutterUtility: !readOnly && !drafting,
                            enableLineSelection: !readOnly && !drafting,
                            onGutterUtilityClick: setSelected,
                            onLineSelectionChange: setSelected,
                            onLineSelectionEnd: (range) => {
                                setSelected(range);
                                if (range) beginComment(range);
                            },
                            overflow: wrap ? 'wrap' : 'scroll',
                            theme: codeThemeName(dark),
                            themeType: dark ? 'dark' : 'light',
                            preferredHighlighter: PREFERRED_HIGHLIGHTER,
                            unsafeCSS: SURFACE_CSS,
                            onPostRender,
                        }}
                        selectedLines={selected}
                        lineAnnotations={annotations}
                        renderAnnotation={(a) => {
                            // Drafts, and comments still waiting in the composer (sent or removed ones disappear).
                            const entries = a.metadata.entries.filter(
                                (e) => e.kind === 'draft' || waitingIds.has(e.id)
                            );
                            if (!entries.length) return null;
                            return (
                                <div className="py-1">
                                    {entries.map((e) => (
                                        <CommentAnnotation
                                            key={e.id}
                                            kind={e.kind}
                                            rangeLabel={commentRangeLabel(e.startLine, e.endLine)}
                                            text={e.text}
                                            onCancel={() => dropEntry(e.id)}
                                            onComment={(text) => submit(e.id, text)}
                                            onDelete={() => dropEntry(e.id)}
                                        />
                                    ))}
                                </div>
                            );
                        }}
                        className="min-h-full"
                    />
                </Virtualizer>
            </div>
        </EditProvider>
    );
}
