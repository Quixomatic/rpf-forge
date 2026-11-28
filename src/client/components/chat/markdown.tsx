import * as React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/**
 * Assistant markdown (GFM). Links open in a new tab; raw HTML is not rendered (react-markdown's default), so model
 * output can't inject markup.
 */
export const Markdown = React.memo(function Markdown({ text }: { text: string }) {
    return (
        <div className="prose-forge">
            <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                    a: ({ node: _n, ...p }) => <a {...p} target="_blank" rel="noreferrer noopener" />,
                }}
            >
                {text}
            </ReactMarkdown>
        </div>
    );
});
