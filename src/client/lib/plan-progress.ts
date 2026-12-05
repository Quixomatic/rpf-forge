/**
 * The Build plan tab's progress at a glance (.plans/forge-portal-builder.md §6.4 and §9.4): one segment per phase,
 * colored by its state, and the summary the sticky strip shows (items, parity, reuse). Pure, so the state rules are
 * unit-tested; the tab only draws them.
 */

/** The parts of a plan this reads (the server's PlanView). */
export interface PlanProgressInput {
    status: 'draft' | 'approved' | 'implementing' | 'completed' | 'superseded';
    /** The phase being built (implementing). */
    phase?: string | null;
    /** Why auto-continue stopped (implementing). */
    stopped?: string | null;
    changedSinceApproval?: boolean;
    phases: { id: string; title: string; items: { done: boolean }[]; done: boolean }[];
    parity: { phase: string; status: string }[];
}

/**
 * A phase's state on the chart:
 * - done: every item ticked and none of its parity items failing or waiting;
 * - progress: being built, or some items ticked;
 * - failing: a parity item of the phase failed;
 * - blocked: the items are ticked but its parity items wait for a check, or the build of this phase stopped
 *   (paused, or the plan changed since approval);
 * - todo: not started.
 */
export type PhaseState = 'done' | 'progress' | 'failing' | 'blocked' | 'todo';

/** One phase's segment. */
export interface PhaseSegment {
    id: string;
    title: string;
    state: PhaseState;
    /** Items ticked, and all items. */
    done: number;
    total: number;
    /** The parity items this phase gates, by result. */
    parity: { pass: number; fail: number; open: number };
    /** The phase the build is on. */
    current: boolean;
}

/** Words for each state (legends, hover cards, screen readers). */
export const PHASE_STATE_LABEL: Record<PhaseState, string> = {
    done: 'Done',
    progress: 'In progress',
    failing: 'Failing',
    blocked: 'Blocked',
    todo: 'Not started',
};

/**
 * Counts parity results: pass and n/a pass, fail fails, open and unverified still wait for a check.
 * @param items parity items (their status)
 */
export function parityCounts(items: { status: string }[]): { pass: number; fail: number; open: number } {
    const out = { pass: 0, fail: 0, open: 0 };
    for (const p of items) {
        if (p.status === 'pass' || p.status === 'n/a') out.pass++;
        else if (p.status === 'fail') out.fail++;
        else out.open++;
    }
    return out;
}

/**
 * The plan's phases as chart segments, in plan order.
 * @param plan the plan
 * @returns one segment per phase
 */
export function planSegments(plan: PlanProgressInput): PhaseSegment[] {
    const building = plan.status === 'implementing';
    return plan.phases.map((ph) => {
        const total = ph.items.length;
        const done = ph.items.filter((i) => i.done).length;
        const parity = parityCounts(plan.parity.filter((p) => p.phase && p.phase === ph.id));
        const current = building && plan.phase === ph.id;
        const allTicked = total > 0 && done === total;
        let state: PhaseState;
        if (parity.fail > 0) state = 'failing';
        else if (current && (plan.stopped || plan.changedSinceApproval)) state = 'blocked';
        else if (allTicked && parity.open > 0) state = 'blocked';
        else if (allTicked || (ph.done && total > 0)) state = 'done';
        else if (current || done > 0) state = 'progress';
        else state = 'todo';
        return { id: ph.id, title: ph.title, state, done, total, parity, current };
    });
}

/** What the sticky strip says about the whole plan. */
export interface PlanSummary {
    items: { done: number; total: number };
    phases: { done: number; total: number };
    parity: { pass: number; fail: number; open: number; total: number };
}

/**
 * The plan's totals for the sticky strip.
 * @param plan the plan
 */
export function planSummary(plan: PlanProgressInput): PlanSummary {
    const segs = planSegments(plan);
    const items = plan.phases.flatMap((p) => p.items);
    const parity = parityCounts(plan.parity);
    return {
        items: { done: items.filter((i) => i.done).length, total: items.length },
        phases: { done: segs.filter((s) => s.state === 'done').length, total: segs.length },
        parity: { ...parity, total: plan.parity.length },
    };
}
