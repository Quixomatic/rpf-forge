/**
 * The new-project wizard's defaults and labels (no browser), from B9 Run A: the app picker defaulted to the first
 * alphabetical app, the set picker to "Default" over the set just made, two template entries both read "default",
 * the plan said "7 page". Also the push dialog's server-script flag, which fired on empty fields and widget stubs.
 *
 *   bun run test/wizard-picks.ts
 */
import { appByRef, countLabel, offeredSets, pickApp, pickSet, templateOptions } from '#src/client/lib/wizard-picks.ts';
import { runsServerCode } from '#src/client/lib/server-code.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};

const apps = [
    { scope: 'x_312987_myorg_m_0' },
    { scope: 'x_312987_hr_test' },
    { scope: 'x_312987_portal', reactPortal: true, current: true },
];
ok('pickApp: the open project app first', pickApp(apps, 'x_312987_hr_test', '')?.scope === 'x_312987_hr_test');
ok(
    'pickApp: the current app (not React Portal)',
    pickApp([...apps.slice(0, 2).map((a, i) => ({ ...a, current: i === 1 })), apps[2]!], '', '')?.scope ===
        'x_312987_hr_test'
);
ok(
    'pickApp: the app last picked here beats the first alphabetical',
    pickApp(apps, '', 'x_312987_hr_test')?.scope === 'x_312987_hr_test'
);
ok('pickApp: else the first that is not React Portal', pickApp(apps, '', '')?.scope === 'x_312987_myorg_m_0');

const sets = [
    { id: 'd', name: 'Default', isDefault: true, createdOn: '2026-11-29 05:01:02' },
    { id: 'h', name: 'HR portal', createdOn: '2026-11-29 05:01:02' },
    { id: 'o', name: 'Older work', createdOn: '2026-10-01 10:00:00' },
];
ok('pickSet: the set the user named as new', pickSet(sets, 'Older work')?.id === 'o');
ok('pickSet: the newest named set beats Default', pickSet(sets, '')?.id === 'h');
ok(
    'pickSet: the remembered one first',
    pickSet([...sets, { id: 'r', name: 'Mine', remembered: true }], '')?.id === 'r'
);
ok('pickSet: Default when it is the only one', pickSet([sets[0]!], '')?.id === 'd');

// Two global applications share the scope name `global`: the wizard goes by id.
const gapps = [
    { id: 'g1', scope: 'global', kind: 'global-app' },
    { id: 'g2', scope: 'global', kind: 'global-app', current: true },
    { id: 'global', scope: 'global', kind: 'global' },
    { id: 's1', scope: 'x_acme_crm', kind: 'scoped' },
];
ok('appByRef: by id', appByRef(gapps, 'g1')?.id === 'g1');
ok('appByRef: plain Global by its id', appByRef(gapps, 'global')?.id === 'global');
ok('appByRef: a unique scope', appByRef(gapps, 'x_acme_crm')?.id === 's1');
ok('appByRef: a shared scope name matches nothing', appByRef([gapps[0]!, gapps[1]!], 'global') === undefined);
ok('pickApp: the open project app by id', pickApp(gapps, 'g1', '')?.id === 'g1');
ok('pickApp: the current global app', pickApp(gapps, '', '')?.id === 'g2');
ok(
    'pickApp: last picked by id',
    pickApp(
        gapps.map((a) => ({ ...a, current: false })),
        '',
        'global'
    )?.id === 'global'
);
const gsets = [
    { id: 'gd', name: 'Default', isDefault: true, writable: false, remembered: true },
    { id: 'gw', name: 'HR work' },
];
ok(
    'offeredSets: a global app never offers Default',
    offeredSets(gsets, 'global-app')
        .map((s) => s.id)
        .join() === 'gw'
);
ok(
    'offeredSets: plain Global never offers Global Default',
    offeredSets(gsets, 'global')
        .map((s) => s.id)
        .join() === 'gw'
);
ok(
    'offeredSets: a scoped app keeps its Default',
    offeredSets([{ id: 'd', name: 'Default', isDefault: true }, gsets[1]!], 'scoped').length === 2
);
ok('pickSet: never a Default of a global app', pickSet(offeredSets(gsets, 'global-app'), '')?.id === 'gw');

ok('countLabel: plural', countLabel(7, 'page') === '7 pages');
ok('countLabel: singular', countLabel(1, 'theme') === '1 theme');
ok('countLabel: snake case in words', countLabel(15, 'menu_item') === '15 menu items');
ok('countLabel: -y', countLabel(2, 'category') === '2 categories');

const opts = templateOptions([
    { slug: 'starter', name: 'Starter portal', pageCount: 7, isDefaultTemplate: true },
    { slug: 'intranet', name: 'Intranet', pageCount: 1 },
]);
ok(
    'templateOptions: the default template once, named',
    opts.length === 2 && opts[0]!.value === '' && opts[0]!.label === 'Starter portal · 7 pages (default)',
    JSON.stringify(opts)
);
ok('templateOptions: no second "default"', opts.filter((o) => /default/.test(o.label)).length === 1);
ok('templateOptions: one page', opts[1]!.label === 'Intranet · 1 page');
ok('templateOptions: no default known', templateOptions([])[0]!.label === 'The default template');

ok('runsServerCode: empty field', !runsServerCode(''));
ok('runsServerCode: undefined', !runsServerCode(undefined));
ok(
    'runsServerCode: comments and an empty IIFE',
    !runsServerCode('/** stub */\n(function () {\n    // nothing\n})();\n')
);
ok(
    'runsServerCode: the scaffold placeholder',
    !runsServerCode(
        "/**\n * Server script.\n */\n(function () {\n    data.message = 'Edit components/@x/k/server.js to fill data.';\n\n    // var a;\n})();\n"
    )
);
ok(
    'runsServerCode: real code',
    runsServerCode(
        "(function () {\n    var gr = new GlideRecordSecure('sys_user');\n    data.ok = gr.get(gs.getUserID());\n})();"
    )
);
ok('runsServerCode: a URL in a string is not a comment', runsServerCode("(function () { data.u = 'http://x'; })();"));

console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
