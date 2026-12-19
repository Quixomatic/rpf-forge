import * as React from 'react';
import { createPortal } from 'react-dom';
import { FileTypeIcon } from '@/lib/file-icons';
import { LibraryBigIcon, MessageCircleIcon } from 'lucide-react';
import { basename, splitReviewComments, splitSegments, type PromptPart, type Segment } from '@/lib/composer-triggers';
import { splitAnnotations, type AnnotatedPart } from '@quixomatic/rpf-core/annotations/annotation.ts';
import { SentAnnotationChip } from '#src/client/components/preview-annotate';
import { Tip } from '#src/client/components/ui/primitives';

/**
 * The composer's prompt field (the reference app's rich prompt editor, reduced to what Forge needs): plain text with
 * file and skill tokens drawn as atomic chips. The value is always the plain source text (`[Card.tsx](src/Card.tsx)`,
 * `$react-portal`), which is what the agent receives; chips are a view of it.
 *
 * It is a `contenteditable="plaintext-only"` element: typing only ever produces text, and chips are
 * `contenteditable=false` spans, so Backspace next to one deletes it whole. The DOM is rebuilt from the text only when
 * the text changes from outside (a picked item, a reset after send) or when a typed token completes into a chip; the
 * caret is carried across rebuilds as a source offset.
 */

export interface PromptEditorHandle {
    focus(): void;
    /** The caret as a source offset (the end when the field has no selection). */
    caret(): number;
    /** Replaces the text and puts the caret at a source offset. */
    setText(text: string, caret?: number): void;
    element(): HTMLDivElement | null;
}

interface ChipHost {
    el: HTMLSpanElement;
    seg: Exclude<Segment, { type: 'text' }>;
}

/** The SKILL chip glyph: a package outline (the reference app's skill chip icon, drawn with lucide's Package). */
function SkillGlyph() {
    return (
        <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.85"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
            <path d="m3.3 7 8.7 5 8.7-5" />
            <path d="M12 22V12" />
        </svg>
    );
}

/**
 * Folders picked from the `@` menu this session: a file link doesn't say whether it names a folder, so their chips
 * remember it here to draw the folder icon.
 */
const pickedFolders = new Set<string>();

/** Notes that a picked path is a folder (its chip then shows the folder icon). */
export function rememberFolder(path: string): void {
    pickedFolders.add(path);
}

/**
 * A chip's face: the file's type icon and name, or the skill glyph and name, at the text's size (icons 1em), with the
 * full path or the skill's description in a tooltip.
 * @param props.seg the token
 * @param props.skillInfo the skill's description, when known
 */
function ChipFace({ seg, skillInfo }: { seg: ChipHost['seg']; skillInfo?: string }) {
    if (seg.type === 'reference') return <ReferenceChipFace id={seg.id} />;
    const label = seg.type === 'mention' ? basename(seg.path) || seg.path : seg.name;
    const isDir = seg.type === 'mention' && (/[\\/]$/.test(seg.path) || pickedFolders.has(seg.path));
    return (
        <Tip label={seg.type === 'mention' ? seg.path : skillInfo || `Skill ${seg.name}`}>
            <span
                className="inline-flex max-w-full items-center gap-[0.2em] align-baseline leading-[normal] font-medium text-foreground [&_svg]:block [&_svg]:size-[1em] [&_svg]:shrink-0 [&_svg]:self-center"
                aria-label={seg.type === 'mention' ? `File ${seg.path}` : `Skill ${seg.name}`}
            >
                {seg.type === 'mention' ? (
                    <FileTypeIcon path={seg.path} kind={isDir ? 'directory' : 'file'} className="size-[1em]" />
                ) : (
                    <SkillGlyph />
                )}
                <span className="block min-w-0 truncate">{label}</span>
            </span>
        </Tip>
    );
}

/**
 * A reference mention's chip (`@ref:<id>`, the reference app's context chip): the library glyph and the id in the
 * reference violet, the title in its tooltip when the References list knows it.
 * @param props.id the reference id
 */
function ReferenceChipFace({ id }: { id: string }) {
    const title = referenceTitles.get(id);
    return (
        <Tip label={title ? `Reference: ${title}` : `Reference ${id}`}>
            <span
                className="inline-flex max-w-full items-center gap-[0.2em] align-baseline leading-[normal] font-medium text-[oklch(0.58_0.16_292)] dark:text-[oklch(0.74_0.13_292)] [&_svg]:block [&_svg]:size-[1em] [&_svg]:shrink-0 [&_svg]:self-center"
                aria-label={`Reference ${id}`}
            >
                <LibraryBigIcon />
                <span className="block min-w-0 truncate">{id}</span>
            </span>
        </Tip>
    );
}

/** Reference titles by id (filled by the References list query; chips read them for tooltips). */
export const referenceTitles = new Map<string, string>();

/**
 * The source text of a DOM subtree: text nodes as they are, chips as their source, line breaks as `\n`.
 * @param node a node or fragment
 */
function sourceOf(node: Node): string {
    let out = '';
    node.childNodes.forEach((c) => {
        if (c.nodeType === Node.TEXT_NODE) out += (c as Text).data;
        else if (c instanceof HTMLElement) {
            if (c.dataset.source !== undefined) out += c.dataset.source;
            else if (c.tagName === 'BR') out += '\n';
            else {
                // A block a browser may wrap a new line in: its text on a line of its own.
                const block = c.tagName === 'DIV' || c.tagName === 'P';
                if (block && out && !out.endsWith('\n')) out += '\n';
                out += sourceOf(c);
            }
        }
    });
    return out;
}

/**
 * The prompt field.
 * @param props.value the source text
 * @param props.onChange every edit, with the new text and the caret
 * @param props.onCaret the caret moved without an edit
 * @param props.onKeyDown keys first go to the composer (menu navigation, send)
 * @param props.skills skills that exist, with descriptions (a `$word` chips only when it names one)
 */
export const PromptEditor = React.forwardRef<
    PromptEditorHandle,
    {
        value: string;
        onChange: (text: string, caret: number) => void;
        onCaret?: (caret: number) => void;
        onKeyDown?: (e: React.KeyboardEvent<HTMLDivElement>) => void;
        onBlur?: () => void;
        onFocus?: () => void;
        placeholder?: string;
        autoFocus?: boolean;
        skills?: ReadonlyMap<string, string>;
        ariaControls?: string;
        ariaActiveDescendant?: string;
        menuOpen?: boolean;
        className?: string;
        /**
         * A paste, before it becomes text (the composer's attachment intake): files and long text are taken as
         * attachments. Returns true when it took the paste.
         */
        onPasteIntake?: (data: DataTransfer, text: string) => boolean;
    }
>(function PromptEditor(props, ref) {
    const { value, onChange, onCaret, skills } = props;
    const root = React.useRef<HTMLDivElement>(null);
    const [hosts, setHosts] = React.useState<ChipHost[]>([]);
    // The text the DOM shows right now: an incoming value equal to it needs no rebuild (it came from typing).
    const shown = React.useRef<string | null>(null);
    const skillNames = React.useMemo(() => (skills ? new Set(skills.keys()) : undefined), [skills]);
    // Chip boundaries the DOM shows, to notice when typing completes a token (then a rebuild draws its chip).
    const shownTokens = React.useRef('');

    /** The caret's source offset: the source length of everything from the start to the caret. */
    const caret = React.useCallback((): number => {
        const el = root.current;
        const sel = window.getSelection();
        if (!el || !sel || !sel.rangeCount || !el.contains(sel.anchorNode)) return sourceOf(el || document.body).length;
        const r = document.createRange();
        r.setStart(el, 0);
        r.setEnd(sel.anchorNode!, sel.anchorOffset);
        return sourceOf(r.cloneContents()).length;
    }, []);

    /** Places the caret at a source offset (before a chip when the offset falls inside its source). */
    const placeCaret = React.useCallback((offset: number) => {
        const el = root.current;
        if (!el) return;
        const sel = window.getSelection();
        if (!sel) return;
        const r = document.createRange();
        let acc = 0;
        let placed = false;
        for (const c of Array.from(el.childNodes)) {
            if (c.nodeType === Node.TEXT_NODE) {
                const len = (c as Text).data.length;
                if (offset <= acc + len) {
                    r.setStart(c, offset - acc);
                    placed = true;
                    break;
                }
                acc += len;
            } else if (c instanceof HTMLElement && c.dataset.source !== undefined) {
                if (offset <= acc) {
                    r.setStartBefore(c);
                    placed = true;
                    break;
                }
                acc += c.dataset.source.length;
                if (offset <= acc) {
                    r.setStartAfter(c);
                    placed = true;
                    break;
                }
            }
        }
        if (!placed) (r.selectNodeContents(el), r.collapse(false));
        else r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
    }, []);

    /** Rebuilds the DOM from a text: text nodes and chip hosts (their faces render through portals). */
    const render = React.useCallback(
        (text: string) => {
            const el = root.current;
            if (!el) return;
            const segs = splitSegments(text, skillNames);
            const next: ChipHost[] = [];
            const frag = document.createDocumentFragment();
            for (const s of segs) {
                if (s.type === 'text') frag.appendChild(document.createTextNode(s.text));
                else {
                    const span = document.createElement('span');
                    span.contentEditable = 'false';
                    span.dataset.source = s.source;
                    span.dataset.chip = s.type;
                    span.className = 'inline-block max-w-full align-baseline select-none';
                    frag.appendChild(span);
                    next.push({ el: span, seg: s });
                }
            }
            el.replaceChildren(frag);
            shown.current = text;
            shownTokens.current = next.map((h) => h.seg.source).join('\u0000');
            setHosts(next);
        },
        [skillNames]
    );

    // Outside changes (a pick, a reset, the first value) rebuild the DOM; echoes of typing don't.
    React.useLayoutEffect(() => {
        if (shown.current === value) return;
        const hadFocus = document.activeElement === root.current;
        render(value);
        if (hadFocus) placeCaret(value.length);
    }, [value, render, placeCaret]);

    // Skills arriving later can turn existing `$name` text into chips.
    React.useLayoutEffect(() => {
        if (shown.current === null) return;
        const tokens = splitSegments(shown.current, skillNames)
            .filter((s) => s.type !== 'text')
            .map((s) => (s as ChipHost['seg']).source)
            .join('\u0000');
        if (tokens === shownTokens.current) return;
        const hadFocus = document.activeElement === root.current;
        const at = hadFocus ? caret() : 0;
        render(shown.current);
        if (hadFocus) placeCaret(at);
    }, [skillNames, render, placeCaret, caret]);

    React.useImperativeHandle(
        ref,
        () => ({
            focus: () => {
                root.current?.focus();
                if (shown.current !== null && !root.current?.contains(window.getSelection()?.anchorNode || null))
                    placeCaret(shown.current.length);
            },
            caret,
            setText: (text, at) => {
                render(text);
                root.current?.focus();
                placeCaret(at ?? text.length);
                onChange(text, at ?? text.length);
            },
            element: () => root.current,
        }),
        [caret, placeCaret, render, onChange]
    );

    /** After typing: read the text; when a token just completed (or a chip went away), redraw with chips. */
    const onInput = () => {
        const el = root.current;
        if (!el) return;
        const text = sourceOf(el);
        const at = caret();
        const tokens = splitSegments(text, skillNames)
            .filter((s) => s.type !== 'text')
            .map((s) => (s as ChipHost['seg']).source)
            .join('\u0000');
        const domTokens = Array.from(el.querySelectorAll<HTMLElement>('[data-source]'))
            .map((n) => n.dataset.source)
            .join('\u0000');
        if (tokens !== domTokens) {
            render(text);
            placeCaret(at);
        } else {
            shown.current = text;
            // A browser's stray <br> in an emptied field would keep the placeholder hidden.
            if (!text && el.childNodes.length) el.replaceChildren();
        }
        onChange(text, at);
    };

    React.useEffect(() => {
        if (props.autoFocus) {
            root.current?.focus();
            placeCaret(shown.current?.length ?? 0);
        }
        // only on mount
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // The caret moving by click or arrow keys can close or reopen a menu (the reference app's followCaret).
    React.useEffect(() => {
        const onSel = () => {
            if (document.activeElement === root.current) onCaret?.(caret());
        };
        document.addEventListener('selectionchange', onSel);
        return () => document.removeEventListener('selectionchange', onSel);
    }, [onCaret, caret]);

    return (
        <>
            <div
                ref={root}
                role="combobox"
                aria-multiline="true"
                aria-autocomplete="list"
                aria-expanded={!!props.menuOpen}
                aria-controls={props.menuOpen ? props.ariaControls : undefined}
                aria-activedescendant={props.ariaActiveDescendant}
                aria-label="Message"
                contentEditable="plaintext-only"
                suppressContentEditableWarning
                spellCheck
                data-placeholder={props.placeholder}
                data-empty={value ? undefined : ''}
                onInput={onInput}
                onKeyDown={props.onKeyDown}
                onBlur={props.onBlur}
                onFocus={props.onFocus}
                onPaste={(e) => {
                    // Plain text only, inserted where the caret is (no markup from other apps).
                    e.preventDefault();
                    const t = e.clipboardData.getData('text/plain');
                    if (props.onPasteIntake?.(e.clipboardData, t)) return;
                    document.execCommand('insertText', false, t);
                }}
                onDrop={(e) => e.preventDefault()}
                className={props.className}
            />
            {hosts.map((h, i) =>
                createPortal(
                    <ChipFace seg={h.seg} skillInfo={h.seg.type === 'skill' ? skills?.get(h.seg.name) : undefined} />,
                    h.el,
                    `${i}:${h.seg.source}`
                )
            )}
        </>
    );
});

/**
 * A file comment in a sent prompt: the composer's review-comment chip ("Card.tsx L3 to L5" with the comment icon in
 * the review violet), the path, lines and comment in its tooltip.
 */
function ReviewChip({ part }: { part: Extract<PromptPart, { type: 'review' }> }) {
    const label = `${basename(part.filePath)} ${part.rangeLabel}`.trim();
    return (
        <Tip
            side="top"
            label={
                <span className="block max-w-72 space-y-1.5 py-0.5">
                    <span className="block truncate font-medium text-foreground">{part.filePath}</span>
                    <span className="block text-muted-foreground">{part.rangeLabel}</span>
                    <span className="block whitespace-pre-wrap text-foreground">{part.comment}</span>
                </span>
            }
        >
            <span
                className="inline-flex max-w-full items-center gap-[0.2em] align-baseline leading-[normal] font-medium text-[oklch(0.62_0.16_292)] [&_svg]:size-[1em] [&_svg]:shrink-0"
                aria-label={`Review comment, ${label}`}
            >
                <MessageCircleIcon aria-hidden="true" />
                <span className="truncate">{label}</span>
            </span>
        </Tip>
    );
}

/**
 * Text of a sent prompt with its file and skill tokens drawn as chips.
 * @param props.text a text piece of the prompt
 * @param props.names the skills that exist
 * @param props.skills their descriptions
 */
function TokenText({
    text,
    names,
    skills,
}: {
    text: string;
    names?: ReadonlySet<string>;
    skills?: ReadonlyMap<string, string>;
}) {
    // A sent prompt is finished, so a token at its very end counts too (the field waits for a space while typing):
    // parse with a trailing space, then drop it again.
    const segs = React.useMemo(() => {
        const s = splitSegments(`${text} `, names);
        const last = s[s.length - 1];
        if (last?.type === 'text') {
            if (last.text === ' ') s.pop();
            else s[s.length - 1] = { type: 'text', text: last.text.slice(0, -1) };
        }
        return s;
    }, [text, names]);
    return (
        <>
            {segs.map((s, i) =>
                s.type === 'text' ? (
                    <React.Fragment key={i}>{s.text}</React.Fragment>
                ) : (
                    <span key={i} className="inline-block max-w-full align-baseline">
                        <ChipFace seg={s} skillInfo={s.type === 'skill' ? skills?.get(s.name) : undefined} />
                    </span>
                )
            )}
        </>
    );
}

/**
 * A sent prompt as the user bubble shows it (the reference app's message rendering): file links and `$skill` names
 * as the composer's chips, file comment blocks as review-comment chips in a row instead of their raw markup, and
 * preview annotations as their chips (the context envelope after the message is not shown).
 * @param props.text the prompt as sent
 * @param props.skills skill names with descriptions (only known skills chip)
 */
export function PromptText({ text, skills }: { text: string; skills?: ReadonlyMap<string, string> }) {
    const names = React.useMemo(() => (skills ? new Set(skills.keys()) : undefined), [skills]);
    // Preview annotations first (their envelope is dropped, each marker becomes a chip), then file comments.
    const parts = React.useMemo(
        () =>
            splitAnnotations(text).flatMap<PromptPart | AnnotatedPart>((p) =>
                p.type === 'text' ? splitReviewComments(p.text) : [p]
            ),
        [text]
    );
    return (
        <>
            {parts.map((p, i) =>
                p.type === 'text' ? (
                    <TokenText key={i} text={p.text} names={names} skills={skills} />
                ) : p.type === 'annotation' ? (
                    <span key={i} className="me-3 inline-block max-w-full align-baseline">
                        <SentAnnotationChip label={p.label} payload={p.payload} />
                    </span>
                ) : (
                    <span key={i} className="me-3 inline-block max-w-full align-baseline">
                        <ReviewChip part={p} />
                    </span>
                )
            )}
        </>
    );
}
