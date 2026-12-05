/**
 * The Usage chart (ported from React Portal's chart-gallery "Cloud spend"): the wedge math (shares as spans clockwise
 * from 12 o'clock with the gap, "Other" past eight slices), the rotation that turns a picked wedge to face the panel
 * the short way round, a slice's trend, the formatting, and the server's aggregation (usage.slices: groupings, parts
 * with "Other", zero-filled days, sub-agent rows counted once, the range's days).
 *
 *   bun run test/usage-spend.ts
 */
import {
    changeText,
    vsPrevious,
    faceRotation,
    formatSpend,
    sliceTrend,
    spendSlices,
    spendValue,
    WEDGE_PAD,
    type SpendSliceInput,
} from '#src/client/lib/usage-spend.ts';
import { rangeDays, usageSlices, type UsageRow } from '#src/server/usage.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(
        `${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra).slice(0, 400)})` : ''}`
    );
};
const close = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;

const fig = (cost: number, input = 0, output = 0, apiEquivalent = 0) => ({
    cost,
    apiEquivalent,
    input,
    cachedInput: 0,
    output,
    calls: 1,
});
const slice = (key: string, cost: number, extra: Partial<SpendSliceInput> = {}): SpendSliceInput => ({
    key,
    label: key,
    ...fig(cost, cost * 1000, cost * 100),
    parts: [],
    days: [],
    ...extra,
});

/* ---------- wedges ---------- */
{
    const { wedges, total } = spendSlices([slice('b', 1), slice('a', 3), slice('zero', 0)], 'cost');
    ok('slices with no value are left out, largest first', wedges.map((w) => w.key).join() === 'a,b');
    ok('total and shares', total === 4 && close(wedges[0]!.share, 0.75) && close(wedges[1]!.share, 0.25));
    ok(
        "spans follow the shares clockwise from 12 o'clock, with the gap at each side",
        close(wedges[0]!.a0, WEDGE_PAD) &&
            close(wedges[0]!.a1, 270 - WEDGE_PAD) &&
            close(wedges[1]!.a0, 270 + WEDGE_PAD) &&
            close(wedges[1]!.a1, 360 - WEDGE_PAD),
        wedges.map((w) => [w.a0, w.a1])
    );
    ok('the middle angle', close(wedges[0]!.mid, 135) && close(wedges[1]!.mid, 315));
    ok('series ids and colors in order', wedges[0]!.id === 's0' && wedges[0]!.color === 'indigo-500');
    const tokens = spendSlices([slice('a', 3), slice('b', 1)], 'tokens');
    ok('tokens: in plus out', tokens.total === 3300 + 1100);
    ok(
        'cost includes the API-equivalent estimate',
        spendValue(fig(1, 0, 0, 2), 'cost') === 3 && spendValue(fig(1, 10, 5, 2), 'tokens') === 15
    );
    const many = spendSlices(
        Array.from({ length: 11 }, (_, i) => slice(`k${i}`, 11 - i, { days: [{ key: 'd', ...fig(11 - i) }] })),
        'cost'
    );
    const other = many.wedges.at(-1)!;
    ok(
        'past eight slices the rest are summed as Other',
        many.wedges.length === 8 && other.label === 'Other (4)' && other.cost === 4 + 3 + 2 + 1,
        many.wedges.map((w) => w.label)
    );
    ok('Other lists its slices and sums their days', other.parts.length === 4 && other.days[0]!.cost === 10);
    const one = spendSlices([slice('only', 5)], 'cost');
    ok('a single slice spans the circle', close(one.wedges[0]!.a1 - one.wedges[0]!.a0, 360 - 2 * WEDGE_PAD));
}

/* ---------- against the previous period (the dashed ring) ---------- */
ok('ratio: this period over the previous one', vsPrevious(3, 2) === 1.5 && vsPrevious(1, 4) === 0.25);
ok('ratio: nothing before is new, never a division by zero', vsPrevious(5, 0) === null && vsPrevious(0, 0) === null);
ok(
    'change in words',
    changeText(1.32) === '+32%' &&
        changeText(0.92) === '\u22128%' &&
        changeText(1) === '±0%' &&
        changeText(null) === 'new'
);
{
    const { wedges } = spendSlices(
        [
            slice('up', 3, { prev: fig(2) }),
            slice('down', 1, { prev: fig(4) }),
            slice('fresh', 2),
            slice('zeroed', 1, { prev: fig(0) }),
        ],
        'cost'
    );
    const by = (k: string) => wedges.find((w) => w.key === k)!;
    ok(
        'a slice above its previous period',
        by('up').status === 'above' && by('up').use === 1.5 && by('up').prevValue === 2
    );
    ok('a slice below it', by('down').status === 'below' && by('down').use === 0.25);
    ok('no previous figures: new', by('fresh').status === 'new' && by('fresh').use === null);
    ok('a previous value of zero: new', by('zeroed').status === 'new' && by('zeroed').use === null);
    const tokens = spendSlices([slice('t', 1, { prev: { ...fig(0), input: 500, output: 50 } })], 'tokens');
    ok('tokens compare tokens', close(tokens.wedges[0]!.use!, 1100 / 550));
    const many = spendSlices(
        Array.from({ length: 10 }, (_, i) => slice(`k${i}`, 10 - i, { prev: fig(1) })),
        'cost'
    );
    ok("Other sums its slices' previous period", many.wedges.at(-1)!.prevValue === 3);
}

/* ---------- rotation ---------- */
ok("a wedge at 3 o'clock needs no turn", faceRotation(90) === 0);
ok('a wedge at 12 turns +90', faceRotation(0) === 90);
ok('a wedge at 6 turns -90', faceRotation(180) === -90);
ok('a wedge at 9 turns the short way (180)', faceRotation(270) === 180);
ok('a wedge just past 9 turns back the short way', close(faceRotation(275), 175));
ok('a wedge just before 9 turns forward', close(faceRotation(265), -175));
ok(
    'every rotation is within (-180, 180]',
    Array.from({ length: 721 }, (_, i) => faceRotation(i / 2)).every((r) => r > -180 && r <= 180)
);

/* ---------- trend and formatting ---------- */
{
    const days = [fig(1), fig(1), fig(3), fig(3)];
    const t = sliceTrend(days, 'cost');
    ok('trend: second half against the first', t.change === 200 && t.values.join() === '1,1,3,3');
    ok('trend: nothing to compare with', sliceTrend([fig(0), fig(5)], 'cost').change === null);
    ok('trend: one day', sliceTrend([fig(5)], 'cost').change === null);
}
ok(
    'cost formatting (with the estimate mark)',
    formatSpend(1.234, 'cost') === '$1.23' &&
        formatSpend(123.4, 'cost') === '$123' &&
        formatSpend(0.0042, 'cost') === '$0.0042' &&
        formatSpend(2, 'cost', true) === '~$2.00'
);
ok(
    'token formatting',
    formatSpend(950, 'tokens') === '950' &&
        formatSpend(1500, 'tokens') === '1.5K' &&
        formatSpend(2_000_000, 'tokens') === '2M'
);

/* ---------- server aggregation ---------- */
{
    const row = (o: Partial<UsageRow>): UsageRow => ({
        at: '2026-12-03T10:00:00.000Z',
        projectId: 'p1',
        chatId: 'c1',
        messageId: '',
        kind: 'run',
        connectionId: 'anthropic',
        connectionKind: 'anthropic',
        model: 'opus',
        input: 100,
        cachedInput: 0,
        output: 10,
        reasoning: 0,
        cost: 1,
        ...o,
    });
    const rows = [
        row({}),
        row({ at: '2026-12-05T09:00:00.000Z', chatId: 'c2', cost: 2 }),
        row({ projectId: 'p2', model: 'sonnet', cost: 0.5 }),
        row({ connectionId: 'claude', connectionKind: 'claude-subscription', cost: null, apiEquivalent: 4 }),
        // A sub-agent row already counted in its parent: in the chat's group, never counted twice.
        row({ chatId: 'child', parentChatId: 'c1', inParent: true, cost: 9 }),
    ];
    const names = {
        'project:p1': 'Portal',
        'project:p2': 'Other portal',
        'chat:p1/c1': 'Build the home page',
        'chat:p1/c2': 'Fix the header',
        'connection:anthropic': 'Anthropic API',
        'connection:claude': 'Claude plan',
    };
    const days = ['2026-12-03', '2026-12-04', '2026-12-05'];
    const byConn = usageSlices(rows, 'connection', names, days);
    ok(
        'by provider: names, ranked by cost plus estimate',
        byConn.map((s) => `${s.label}=${s.cost + s.apiEquivalent}`).join() === 'Claude plan=4,Anthropic API=3.5',
        byConn.map((s) => [s.label, s.cost, s.apiEquivalent])
    );
    const anth = byConn.find((s) => s.key === 'anthropic')!;
    ok(
        'a provider splits into projects',
        anth.parts.map((p) => `${p.label}=${p.cost}`).join() === 'Portal=3,Other portal=0.5'
    );
    ok(
        'days are zero-filled over the range',
        anth.days.map((d) => d.cost).join() === '1.5,0,2',
        anth.days.map((d) => d.cost)
    );
    const byChat = usageSlices(rows, 'chat', names, days);
    ok(
        'by chat: a sub-agent row joins its parent chat, counted once',
        byChat.find((s) => s.key === 'p1/c1')!.cost === 1 && byChat.some((s) => s.label === 'Build the home page'),
        byChat.map((s) => [s.key, s.cost])
    );
    ok('a chat splits into models', byChat.find((s) => s.key === 'p1/c1')!.parts[0]!.key === 'model:opus');
    const byProject = usageSlices(rows, 'project', names, days);
    ok(
        'a project splits into chats',
        byProject[0]!.parts.some((p) => p.label === 'Fix the header')
    );
    const byModel = usageSlices(rows, 'model', names, days);
    ok(
        'by model: the model name',
        byModel
            .map((s) => s.label)
            .sort()
            .join() === 'opus,opus,sonnet'
    );
    const lots = Array.from({ length: 9 }, (_, i) => row({ chatId: `x${i}`, cost: 9 - i }));
    const parts = usageSlices(lots, 'project', {}, days, 6)[0]!.parts;
    ok(
        'parts past the limit are summed as Other',
        parts.length === 7 && parts[6]!.label === 'Other (3)' && parts[6]!.cost === 3 + 2 + 1
    );
    const prev = [row({ cost: 2 }), row({ connectionId: 'gone', cost: 7 })];
    const withPrev = usageSlices(rows, 'connection', names, days, 6, prev);
    ok(
        'each slice carries its previous period (the same key); a slice with none gets zeros',
        withPrev.find((s) => s.key === 'anthropic')!.prev.cost === 2 &&
            withPrev.find((s) => s.key === 'claude')!.prev.cost === 0,
        withPrev.map((s) => [s.key, s.prev.cost])
    );
    ok('a slice only in the previous period is not drawn', !withPrev.some((s) => s.key === 'gone'));
    const rd = rangeDays(3, [], new Date('2026-12-05T12:00:00Z'));
    ok('range days: the last n days up to today', rd.join() === '2026-12-03,2026-12-04,2026-12-05', rd);
    ok(
        'range days: all time starts at the first row',
        rangeDays(0, [row({ at: '2026-12-01T00:00:00.000Z' })], new Date('2026-12-02T00:00:00Z')).join() ===
            '2026-12-01,2026-12-02'
    );
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
