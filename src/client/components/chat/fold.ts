/**
 * The turn-fold rule, kept free of the DOM (the timeline imports browser state; tests import this alone).
 */

/** The block shapes the rule looks at (a subset of the timeline's blocks). */
export type FoldBlock =
    | { kind: 'text' | 'reasoning' | 'restart' }
    | { kind: 'tool'; part: { type: string; state?: string; output?: any } }
    | { kind: 'group' | 'subagents'; parts: { type: string; state?: string; output?: any }[] };

const name = (p: { type: string }) => p.type.replace(/^tool-/, '');
/** The same failure test as the work rows' (an error, an error result, a non-zero exit). */
const failed = (p: { type: string; state?: string; output?: any }) =>
    p.state === 'output-error' ||
    !!p.output?.error ||
    (name(p) === 'shell' && typeof p.output?.exitCode === 'number' && p.output.exitCode !== 0);

/**
 * Which blocks of an assistant message fold under "Worked for …", by the reference app's turn-fold rules: every
 * finished turn folds, the newest included, approvals and all; a turn still streaming, waiting on the user, stopped
 * (no finish time) or without a final text doesn't. What stays visible under the fold: the final text, answered
 * questions, and failed rows after the final text.
 * @param list the message's blocks
 * @param o streaming, and whether the run finished (has a finish time)
 * @returns null when the turn doesn't fold, else the indices of the blocks hidden while it's folded
 */
export function foldPlan(list: FoldBlock[], o: { streaming: boolean; finished: boolean }): Set<number> | null {
    let lastText = -1;
    list.forEach((b, i) => {
        if (b.kind === 'text') lastText = i;
    });
    const pending = list.some(
        (b) =>
            b.kind === 'tool' &&
            (b.part.state === 'approval-requested' || (name(b.part) === 'ask' && b.part.state === 'input-available'))
    );
    if (o.streaming || pending || !o.finished || lastText < 0) return null;
    const hidden = new Set<number>();
    list.forEach((b, i) => {
        if (i === lastText) return;
        if (b.kind === 'tool' && name(b.part) === 'ask') return; // answered questions stay in view
        if (b.kind === 'restart') return; // a session restart (tools changed) stays in view
        if (i > lastText && b.kind === 'tool' && failed(b.part)) return; // trailing failures stay in view
        if (i > lastText && b.kind === 'group' && b.parts.some(failed)) return;
        hidden.add(i);
    });
    return hidden.size ? hidden : null;
}
