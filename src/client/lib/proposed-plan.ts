/**
 * Text helpers for the plan card (chat/plan-card.tsx). Forge's plans are Markdown files, so the card works on the
 * file's current text: it shows the plan without the marker comment Forge writes at the top (`<!-- forge-plan -->`),
 * without the title heading (the card has its own header) and without a leading "Summary" heading; collapsed, it shows
 * the first few lines; and it offers the file as a download.
 *
 * The Markdown handling is the small subset of CommonMark these need: ATX headings, fenced code blocks (``` and ~~~)
 * and HTML comments, all allowed up to three spaces of indentation.
 */

/** Plans longer than this many characters (or lines) get the collapsed preview. */
const COLLAPSE_OVER_CHARS = 900;
const COLLAPSE_OVER_LINES = 20;

/**
 * Splits a plan into lines, dropping a byte-order mark.
 * @param markdown the plan
 */
function planLines(markdown: string): string[] {
    const text = markdown.charCodeAt(0) === 0xfeff ? markdown.slice(1) : markdown;
    return text.split(/\r?\n/);
}

/**
 * The text of an ATX heading line (`## Title ##` → `Title`).
 * @param line one line
 * @returns the heading text ('' for an empty heading such as `#`), or null when the line is not a heading
 */
function atxHeading(line: string): string | null {
    const found = /^ {0,3}#{1,6}(?=[ \t]|$)(.*)$/.exec(line);
    if (!found) return null;
    // An optional closing run of #s only counts when a space separates it from the text.
    return (found[1] ?? '').replace(/[ \t]#+[ \t]*$/, '').trim();
}

/** A code fence line: its character, run length, indentation and what follows the run. */
interface FenceLine {
    char: '`' | '~';
    size: number;
    indent: string;
    rest: string;
}

/**
 * Reads a line as a code fence.
 * @param line one line
 * @returns the fence, or null when the line doesn't start with three or more backticks or tildes
 */
function fenceLine(line: string): FenceLine | null {
    const found = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
    if (!found) return null;
    const run = found[2] ?? '';
    return { char: run[0] as '`' | '~', size: run.length, indent: found[1] ?? '', rest: found[3] ?? '' };
}

/**
 * Whether a fence line can open a code block. A backtick fence's info string may not itself contain a backtick
 * (then the line is inline code, not a fence).
 * @param fence the fence line
 */
const opensBlock = (fence: FenceLine) => fence.char === '~' || !fence.rest.includes('`');

/**
 * Whether a fence line closes the block `open` started: same character, at least as long, nothing after it.
 * @param open the opening fence
 * @param fence the candidate line
 */
const closesBlock = (open: FenceLine, fence: FenceLine) =>
    fence.char === open.char && fence.size >= open.size && fence.rest.trim() === '';

/** Whether a line starts an HTML comment. */
const opensComment = (line: string) => /^ {0,3}<!--/.test(line);

/**
 * The plan's title: the first non-empty heading that isn't inside a code block or an HTML comment.
 * @param planMarkdown the plan
 */
export function proposedPlanTitle(planMarkdown: string): string | null {
    let codeBlock: FenceLine | null = null;
    let inComment = false;
    for (const line of planLines(planMarkdown)) {
        const fence = fenceLine(line);
        if (codeBlock) {
            if (fence && closesBlock(codeBlock, fence)) codeBlock = null;
            continue;
        }
        if (inComment || opensComment(line)) {
            inComment = !line.includes('-->');
            continue;
        }
        if (fence && opensBlock(fence)) {
            codeBlock = fence;
            continue;
        }
        const title = atxHeading(line);
        if (title) return title;
    }
    return null;
}

/** Line ranges [from, to) of comment blocks at the top of a plan. */
interface TopComments {
    /** Index of the first line after the comments (and blank or empty-heading lines). */
    contentStart: number;
    /** The comments the card keeps (see readTopComments). */
    kept: Array<[from: number, to: number]>;
}

/**
 * Walks the comments, blank lines and empty headings at the top of a plan. Comments that end alone on their line are
 * markers (Forge's `<!-- forge-plan -->`) and are dropped; once a comment has text after its `-->`, it and every
 * comment after it are kept as part of the plan.
 * @param lines the plan's lines
 */
function readTopComments(lines: string[]): TopComments {
    const kept: Array<[number, number]> = [];
    let openedAt = -1;
    let index = 0;
    for (; index < lines.length; index++) {
        const line = lines[index] ?? '';
        if (openedAt < 0) {
            if (opensComment(line)) openedAt = index;
            else if (line.trim() !== '' && atxHeading(line) !== '') break;
        }
        if (openedAt < 0) continue;
        const close = line.indexOf('-->');
        if (close < 0) continue;
        const trailing = line.slice(close + 3).trim() !== '';
        if (kept.length > 0 || trailing) kept.push([openedAt, index + 1]);
        openedAt = -1;
    }
    return { contentStart: index, kept };
}

/**
 * The plan as the card renders it: the marker comment, the title heading and a leading "Summary" heading removed;
 * other comments at the top are kept, above the body. A plan whose first content isn't a heading is shown from its
 * first kept comment on, untouched.
 * @param planMarkdown the plan
 */
export function stripDisplayedPlanMarkdown(planMarkdown: string): string {
    const lines = planLines(planMarkdown.trimEnd());
    const { contentStart, kept } = readTopComments(lines);
    const firstKept = kept[0];
    let at = contentStart;
    if (atxHeading(lines[at] ?? '')) at++;
    else if (firstKept) return lines.slice(firstKept[0]).join('\n');

    const skipBlank = () => {
        while (at < lines.length && (lines[at] ?? '').trim() === '') at++;
    };
    skipBlank();
    if (atxHeading(lines[at] ?? '')?.toLowerCase() === 'summary') {
        at++;
        skipBlank();
    }

    const body = lines.slice(at).join('\n');
    if (!firstKept) return body;
    const comments = kept.map(([from, to]) => lines.slice(from, to).join('\n')).join('\n');
    return body ? `${comments}\n\n${body}` : comments;
}

/**
 * The collapsed card's preview: the displayed plan up to `maxLines` non-blank lines, with a code block that was cut
 * open closed again (so the rest of the card doesn't render as code) and "..." when something was left out.
 * @param planMarkdown the plan
 * @param maxLines how many non-blank lines to keep
 */
export function collapsedPlanPreview(planMarkdown: string, maxLines = 8): string {
    const source = stripDisplayedPlanMarkdown(planMarkdown).trimEnd().split(/\r?\n/);
    const out: string[] = [];
    let shown = 0;
    let truncated = false;
    let codeBlock: FenceLine | null = null;
    for (const raw of source) {
        const line = raw.trimEnd();
        const blank = line.trim() === '';
        if (!blank && shown === maxLines) {
            truncated = true;
            break;
        }
        out.push(line);
        if (!blank) shown++;
        const fence = fenceLine(line);
        if (!fence || !opensBlock(fence)) continue;
        if (!codeBlock) codeBlock = fence;
        else if (closesBlock(codeBlock, fence)) codeBlock = null;
    }
    while (out.length && (out[out.length - 1] ?? '').trim() === '') out.pop();
    if (!out.length) return proposedPlanTitle(planMarkdown) ?? 'Plan preview unavailable.';
    if (codeBlock) out.push(`${codeBlock.indent}${codeBlock.char.repeat(codeBlock.size)}`);
    if (truncated) out.push('', '...');
    return out.join('\n');
}

/**
 * Whether the card starts collapsed: long plans only.
 * @param planMarkdown the plan
 */
export function canCollapsePlan(planMarkdown: string): boolean {
    if (planMarkdown.length > COLLAPSE_OVER_CHARS) return true;
    return planMarkdown.split('\n').length > COLLAPSE_OVER_LINES;
}

/**
 * Offers the plan as a Markdown file download (ending in exactly one newline).
 * @param filename the file name
 * @param contents the plan
 */
export function downloadPlan(filename: string, contents: string): void {
    const file = new Blob([contents.trimEnd() + '\n'], { type: 'text/markdown;charset=utf-8' });
    const href = URL.createObjectURL(file);
    const link = Object.assign(document.createElement('a'), { href, download: filename });
    link.click();
    // Revoke after the click has been handled, not before.
    setTimeout(() => URL.revokeObjectURL(href), 0);
}
