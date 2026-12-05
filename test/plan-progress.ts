/**
 * The Build plan tab's progress at a glance (client/lib/plan-progress.ts and the bar): each phase's state (done, in
 * progress, failing, blocked, not started) from its items, the parity items it gates and the build's state, the
 * summary totals, and the bar and chips as rendered (segments sized by items, a filled share, accessible names).
 *
 *   bun run test/plan-progress.ts
 */
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parityCounts, planSegments, planSummary, type PlanProgressInput } from '#src/client/lib/plan-progress.ts';
import { PlanProgressBar, PlanSummaryChips } from '#src/client/components/build-plan-progress.tsx';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(
        `${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra).slice(0, 400)})` : ''}`
    );
};

const items = (done: number, total: number) => Array.from({ length: total }, (_, i) => ({ done: i < done }));
const plan: PlanProgressInput = {
    status: 'implementing',
    phase: '3',
    stopped: null,
    changedSinceApproval: false,
    phases: [
        { id: '1', title: 'Shell', items: items(3, 3), done: true },
        { id: '2', title: 'Records', items: items(4, 4), done: true },
        { id: '3', title: 'Search', items: items(1, 5), done: false },
        { id: '4', title: 'Reports', items: items(0, 2), done: false },
        { id: '5', title: 'Polish', items: items(2, 2), done: true },
    ],
    parity: [
        { phase: '1', status: 'pass' },
        { phase: '1', status: 'n/a' },
        { phase: '2', status: 'fail' },
        { phase: '2', status: 'pass' },
        { phase: '5', status: 'open' },
        { phase: '5', status: 'unverified' },
        { phase: '', status: 'open' },
    ],
};
const segs = planSegments(plan);
const state = (id: string) => segs.find((s) => s.id === id)!.state;
ok('done: every item ticked, its parity passed', state('1') === 'done');
ok('failing: a parity item of the phase failed (even when ticked)', state('2') === 'failing');
ok('in progress: the phase being built', state('3') === 'progress' && segs[2]!.current);
ok('not started: nothing ticked', state('4') === 'todo');
ok('blocked: ticked, but parity items still wait for a check', state('5') === 'blocked');
ok(
    'blocked: the current phase when the build stopped',
    planSegments({ ...plan, stopped: 'Paused after phase 2' })[2]!.state === 'blocked'
);
ok(
    'blocked: the current phase when the plan changed since approval',
    planSegments({ ...plan, changedSinceApproval: true })[2]!.state === 'blocked'
);
ok(
    'in progress: some items ticked while not building',
    planSegments({ ...plan, status: 'approved', phase: null })[2]!.state === 'progress'
);
ok('per-phase parity counts', JSON.stringify(segs[1]!.parity) === '{"pass":1,"fail":1,"open":0}', segs[1]!.parity);
ok(
    'parity counts: n/a passes, unverified waits',
    JSON.stringify(parityCounts(plan.parity)) === '{"pass":3,"fail":1,"open":3}'
);
const sum = planSummary(plan);
ok(
    'summary totals',
    sum.items.done === 10 &&
        sum.items.total === 16 &&
        sum.phases.done === 1 &&
        sum.phases.total === 5 &&
        sum.parity.total === 7,
    sum
);

const bar = renderToStaticMarkup(React.createElement(PlanProgressBar, { segments: segs, onSelect: () => {} }));
ok(
    'bar: one button per phase with its state and items',
    (bar.match(/<button/g) || []).length === 5 && bar.includes('Phase 3: Search, In progress, 1 of 5 items'),
    bar.slice(0, 600)
);
ok('bar: segments sized by their item count', bar.includes('flex:5 1 0') && bar.includes('flex:2 1 0'));
ok('bar: a phase in progress is filled by its ticked items', bar.includes('width:20%'));
ok(
    'bar: the legend names the states present with their counts',
    bar.includes('Failing') && bar.includes('Blocked') && bar.includes('Not started')
);
ok(
    'bar: nothing without phases',
    renderToStaticMarkup(React.createElement(PlanProgressBar, { segments: [], onSelect: () => {} })) === ''
);
const chips = renderToStaticMarkup(React.createElement(PlanSummaryChips, { summary: sum, reusePercent: 72 }));
ok(
    'chips: items, parity and reuse',
    chips.includes('10/16') &&
        chips.includes('Parity checklist: 3 passed, 1 failing, 3 to check') &&
        chips.includes('72%'),
    chips
);
ok(
    'chips: no reuse chip before a reuse report exists',
    !renderToStaticMarkup(React.createElement(PlanSummaryChips, { summary: sum, reusePercent: null })).includes('reuse')
);

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
