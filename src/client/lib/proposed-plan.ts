/**
 * The reference app's proposed-plan text helpers (packages/shared/src/proposedPlanText.ts, apps/web/src/proposedPlan.ts),
 * for the plan card: what the card shows (the plan without its marker comment, title and "Summary" heading), the
 * collapsed preview, the download name. Forge's plans are files, so the text is the file's current content.
 */

/** A heading's text, or null when the line isn't an ATX heading. */
function headingText(line: string): string | null {
    const heading = line.match(/^ {0,3}#{1,6}([ \t].*)?$/);
    if (!heading) return null;
    const text = heading[1] ?? '';
    return text.replace(/[ \t]#+[ \t]*$/, '').trim();
}

/**
 * The plan's title: its first heading outside code fences and HTML comments (proposedPlanTitle).
 * @param planMarkdown the plan
 */
export function proposedPlanTitle(planMarkdown: string): string | null {
    let fence = '';
    let comment = false;
    for (const line of planMarkdown.replace(/^﻿/, '').split(/\r?\n/)) {
        const [, marker = '', info = ''] = line.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/) ?? [];
        if (fence) {
            if (marker[0] === fence[0] && marker.length >= fence.length && /^[ \t]*$/.test(info)) fence = '';
            continue;
        }
        if (comment || /^ {0,3}<!--/.test(line)) {
            comment = !line.includes('-->');
            continue;
        }
        if (marker && (marker[0] !== '`' || !info.includes('`'))) {
            fence = marker;
            continue;
        }
        const heading = headingText(line);
        if (heading) return heading;
    }
    return null;
}

/**
 * The plan as the card renders it: leading HTML comments that are only markers (Forge's `<!-- forge-plan -->`), the
 * title heading and a "Summary" heading removed (stripDisplayedPlanMarkdown).
 * @param planMarkdown the plan
 */
export function stripDisplayedPlanMarkdown(planMarkdown: string): string {
    const lines = planMarkdown.replace(/^﻿/, '').trimEnd().split(/\r?\n/);
    let start = 0;
    let commentStart = -1;
    const preambleBlocks: Array<{ start: number; end: number }> = [];
    for (const line of lines) {
        if (commentStart < 0 && /^ {0,3}<!--/.test(line)) commentStart = start;
        if (commentStart < 0 && line.trim().length > 0 && headingText(line) !== '') break;
        const end = commentStart >= 0 ? line.indexOf('-->') : -1;
        if (end >= 0) {
            if (preambleBlocks.length > 0 || line.slice(end + 3).trim()) {
                preambleBlocks.push({ start: commentStart, end: start + 1 });
            }
            commentStart = -1;
        }
        start += 1;
    }
    const firstPreambleBlock = preambleBlocks[0];
    if (headingText(lines[start] ?? '')) {
        start += 1;
    } else if (firstPreambleBlock) {
        return lines.slice(firstPreambleBlock.start).join('\n');
    }
    while (lines[start]?.trim().length === 0) start += 1;
    if (headingText(lines[start] ?? '')?.toLowerCase() === 'summary') {
        start += 1;
        while (lines[start]?.trim().length === 0) start += 1;
    }
    const body = lines.slice(start).join('\n');
    if (!firstPreambleBlock) return body;
    const preamble = preambleBlocks.map(({ start: s, end }) => lines.slice(s, end).join('\n')).join('\n');
    return body ? `${preamble}\n\n${body}` : preamble;
}

/**
 * The collapsed card's preview: the first `maxLines` visible lines, an open code fence closed, "..." when there is
 * more (buildCollapsedProposedPlanPreviewMarkdown).
 * @param planMarkdown the plan
 * @param maxLines visible lines to keep (the card uses 10)
 */
export function collapsedPlanPreview(planMarkdown: string, maxLines = 8): string {
    const lines = stripDisplayedPlanMarkdown(planMarkdown)
        .trimEnd()
        .split(/\r?\n/)
        .map((line) => line.trimEnd());
    const previewLines: string[] = [];
    let visible = 0;
    let more = false;
    let openFence: { marker: string; indent: string } | null = null;
    for (const line of lines) {
        const isVisible = line.trim().length > 0;
        if (isVisible && visible >= maxLines) {
            more = true;
            break;
        }
        previewLines.push(line);
        if (isVisible) visible += 1;
        const match = /^( {0,3})(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(line);
        const fence = match?.[2] ?? match?.[3];
        if (match === null || fence === undefined) continue;
        if (openFence === null) openFence = { marker: fence, indent: match[1] ?? '' };
        else if (fence[0] === openFence.marker[0] && fence.length >= openFence.marker.length && line.trim() === fence)
            openFence = null;
    }
    while (previewLines.length > 0 && previewLines.at(-1)?.trim().length === 0) previewLines.pop();
    if (previewLines.length === 0) return proposedPlanTitle(planMarkdown) ?? 'Plan preview unavailable.';
    if (openFence !== null) previewLines.push(openFence.indent + openFence.marker);
    if (more) previewLines.push('', '...');
    return previewLines.join('\n');
}

/** Whether the card collapses the plan (the reference app's thresholds: over 900 characters or 20 lines). */
export function canCollapsePlan(planMarkdown: string): boolean {
    return planMarkdown.length > 900 || planMarkdown.split('\n').length > 20;
}

/**
 * Saves the plan as a Markdown download (downloadPlanAsTextFile).
 * @param filename the file name
 * @param contents the plan
 */
export function downloadPlan(filename: string, contents: string): void {
    const blob = new Blob([`${contents.trimEnd()}\n`], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
}
