import { createHash } from 'node:crypto';

/**
 * The Content-Security-Policy of Forge's own page. The page can open a terminal and answer approvals, so script that
 * got into it would have the person's whole account; with the policy only Forge's own files run, whatever ends up in
 * the markup. Everything the page loads comes from its own server: scripts, styles, fonts, images, the event stream and
 * the sockets. It applies in the desktop app and in a browser alike, since the server sends it.
 *
 * The exceptions, each for something Forge shows:
 * - `'wasm-unsafe-eval'`: code highlighting compiles its regular expression engine from WebAssembly. It doesn't allow
 *   eval or new Function.
 * - `style-src 'unsafe-inline'`: the terminal, the diff view, charts and menus write style elements and attributes of
 *   their own as they draw. Styles can't run script.
 * - `data:` and `blob:` images: the agent browser's live picture, and an attachment before it is sent.
 * - frames from any port of this computer: the Preview shows the project's dev server, whose port differs per project.
 *
 * Images of other sites aren't loaded: an address in a chat answer could carry what the model read to that site. The
 * chat shows them as links (components/chat/markdown.tsx).
 */

/** The hashes of a page's inline scripts (the theme script of index.html), as script-src takes them. */
export function inlineScriptHashes(html: string): string[] {
    return [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(
        (m) => `'sha256-${createHash('sha256').update(m[1]!).digest('base64')}'`
    );
}

/**
 * The policy for a page of Forge's.
 * @param html the page
 * @param host the Host the request came to (127.0.0.1 or localhost with Forge's port; the guard checked it)
 */
export function contentSecurityPolicy(html: string, host: string): string {
    return [
        "default-src 'none'",
        `script-src 'self' 'wasm-unsafe-eval' ${inlineScriptHashes(html).join(' ')}`.trimEnd(),
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self'",
        // Not every browser counts the page's own WebSocket address as 'self'.
        `connect-src 'self' ws://${host}`,
        "worker-src 'self'",
        'frame-src http://127.0.0.1:* http://localhost:*',
        "manifest-src 'self'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
    ].join('; ');
}
