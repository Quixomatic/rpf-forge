import * as React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CheckIcon, CopyIcon, WrapTextIcon } from 'lucide-react';
import { Button } from '#src/client/components/ui/button';
import { Tip } from '#src/client/components/ui/primitives';
import { useIsDark } from '@/lib/ui-state';
import { codeThemeName, getSyntaxHighlighter } from '@/lib/syntax-highlighting';

/**
 * Assistant markdown (GFM). Links open in a new tab; raw HTML is not rendered (react-markdown's default), so model
 * output can't inject markup. An image of another site is a link: loading it would tell that site whatever its address
 * carries, and the page's policy doesn't allow it (server/csp.ts). Fenced code gets the reference app's code block frame (CodeBlock).
 */
export const Markdown = React.memo(function Markdown({
    text,
    headingOffset = 0,
}: {
    text: string;
    /** Renders `#` as h(1 + offset) and so on (the plan card's headingLevelOffset of 3, as the reference app's). */
    headingOffset?: number;
}) {
    const headings = React.useMemo(() => shiftedHeadings(headingOffset), [headingOffset]);
    return (
        <div className="prose-forge">
            <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                    a: ({ node: _n, ...p }) => <a {...p} target="_blank" rel="noreferrer noopener" />,
                    img: MarkdownImage,
                    pre: ({ node: _n, children }) => <CodeBlock>{children}</CodeBlock>,
                    ...headings,
                }}
            >
                {text}
            </ReactMarkdown>
        </div>
    );
});

/**
 * An image in Markdown: Forge's own (a path, or data in the address) as an image, another site's as a link to it.
 * @param p.src the address
 * @param p.alt its description
 */
function MarkdownImage({ src, alt }: { src?: string | Blob; alt?: string }) {
    const url = typeof src === 'string' ? src : '';
    if (!/^(?:https?:)?\/\//i.test(url)) return <img src={url} alt={alt} />;
    return (
        <a href={url} target="_blank" rel="noreferrer noopener">
            {alt || url}
        </a>
    );
}

/**
 * Heading renderers that move every level down by `offset` (capped at h6); none for an offset of 0.
 * @param offset levels to add
 */
function shiftedHeadings(offset: number): Record<string, React.FC<any>> {
    if (!offset) return {};
    const out: Record<string, React.FC<any>> = {};
    for (let level = 1; level <= 6; level++) {
        const Tag = `h${Math.min(6, level + offset)}` as 'h6';
        out[`h${level}`] = ({ node: _n, ...p }: any) => <Tag {...p} />;
    }
    return out;
}

/**
 * The language of a fenced block, from its code element's `language-*` class ('' for a plain fence).
 * @param children the `pre` element's children (react-markdown renders one `code` element)
 */
function fenceLanguage(children: React.ReactNode): string {
    const code = React.Children.toArray(children)[0] as React.ReactElement<{ className?: string }> | undefined;
    return /language-([\w+-]+)/.exec(code?.props?.className || '')?.[1] || '';
}

/** The text of a fenced block (for Copy). */
function fenceText(children: React.ReactNode): string {
    const code = React.Children.toArray(children)[0] as React.ReactElement<{ children?: React.ReactNode }> | undefined;
    const inner = code?.props?.children;
    return (Array.isArray(inner) ? inner.join('') : String(inner ?? '')).replace(/\n$/, '');
}

/**
 * A fenced code block in the reference app's frame: rounded border on the secondary surface (borderless in dark), a
 * header with the language in small mono type, and Wrap / Copy as xs icon buttons. Lines wrap by default, as the
 * reference app's word-wrap setting does out of the box.
 */
export function CodeBlock({ children }: { children: React.ReactNode }) {
    const language = fenceLanguage(children) || 'text';
    const [wrapped, setWrapped] = React.useState(true);
    const [copied, setCopied] = React.useState(false);
    const copy = () => {
        void navigator.clipboard.writeText(fenceText(children)).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
        });
    };
    return (
        <div
            dir="ltr"
            className="code-block my-[0.65rem] overflow-hidden rounded-lg border border-border/70 bg-secondary leading-snug dark:border-transparent dark:bg-input/32"
            data-language={language}
            data-wrap={wrapped ? 'true' : 'false'}
        >
            <div className="code-block-header flex items-center justify-between gap-2 pt-1.5 pr-1.5 pb-0 pl-3 select-none">
                <span className="truncate font-mono text-2xs">{language}</span>
                <span className="flex items-center gap-0.5" role="toolbar" aria-label="Code block actions">
                    <Tip label={wrapped ? 'Don’t wrap lines' : 'Wrap lines'}>
                        <Button
                            type="button"
                            variant={wrapped ? 'secondary' : 'ghost-muted'}
                            size="icon-xs"
                            aria-pressed={wrapped}
                            aria-label={wrapped ? 'Don’t wrap lines' : 'Wrap lines'}
                            onClick={() => setWrapped(!wrapped)}
                        >
                            <WrapTextIcon className="size-3" />
                        </Button>
                    </Tip>
                    <Tip label={copied ? 'Copied' : 'Copy'}>
                        <Button type="button" variant="ghost-muted" size="icon-xs" aria-label="Copy" onClick={copy}>
                            {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
                        </Button>
                    </Tip>
                </span>
            </div>
            <HighlightedCode code={fenceText(children)} language={language} fallback={<pre>{children}</pre>} />
        </div>
    );
}

// Finished blocks are highlighted once per theme; a cap keeps a long session's cache small.
const highlightCache = new Map<string, string>();
const HIGHLIGHT_CACHE_MAX = 200;

/**
 * The fenced code highlighted by the shared highlighter (lib/syntax-highlighting: Pierre's "highlights" engine, one
 * per page, in the code theme for the current appearance), as the reference app's markdown code block does. Until
 * the language is loaded, and for plain-text fences, the plain `pre` shows. An unknown language falls back to text.
 * @param props.code the block's text
 * @param props.language the fence language
 * @param props.fallback the plain rendering
 */
function HighlightedCode({ code, language, fallback }: { code: string; language: string; fallback: React.ReactNode }) {
    const dark = useIsDark();
    const theme = codeThemeName(dark);
    const plain = /^(text|txt|plain|plaintext)$/i.test(language);
    const key = `${theme}\u0000${language}\u0000${code}`;
    const [html, setHtml] = React.useState<string | null>(() => highlightCache.get(key) ?? null);
    React.useEffect(() => {
        if (plain) return;
        const hit = highlightCache.get(key);
        if (hit) return setHtml(hit);
        let live = true;
        void getSyntaxHighlighter(language)
            .then((h) => {
                let out: string;
                try {
                    out = h.codeToHtml(code, { lang: language as never, theme });
                } catch {
                    out = h.codeToHtml(code, { lang: 'text' as never, theme });
                }
                if (highlightCache.size >= HIGHLIGHT_CACHE_MAX)
                    highlightCache.delete(highlightCache.keys().next().value!);
                highlightCache.set(key, out);
                if (live) setHtml(out);
            })
            .catch(() => {
                // Highlighting is decoration: the plain block stays.
            });
        return () => {
            live = false;
        };
    }, [key, plain, code, language, theme]);
    if (plain || !html) return <>{fallback}</>;
    return <div className="code-block-highlighted" dangerouslySetInnerHTML={{ __html: html }} />;
}
