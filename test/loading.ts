/**
 * Loading states (components/ui/loading.tsx; the Studio 1.79.2 pattern in Forge's stack): the delayed reveal and the
 * status region, the shaped skeletons, the centered loader with a phase, the error state with Retry (never an
 * endless "Loading…"), QueryState's three branches, and the Preview's boot line (lastLogLine).
 *
 *   bun run test/loading.ts
 */
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
    CenteredLoader,
    LoadError,
    LOADING_DELAY_MS,
    QueryState,
    SkeletonItems,
    SkeletonRows,
    SkeletonSettings,
    SkeletonTable,
    errorText,
} from '#src/client/components/ui/loading.tsx';
import { lastLogLine } from '#src/client/components/preview.tsx';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(
        `${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra).slice(0, 400)})` : ''}`
    );
};
const html = (el: React.ReactElement) => renderToStaticMarkup(el);

const rows = html(React.createElement(SkeletonRows, { count: 3, label: 'Loading files…' }));
ok(
    'skeleton: a polite status region with its label, revealed after the delay',
    rows.includes('role="status"') &&
        rows.includes('aria-busy="true"') &&
        rows.includes('Loading files…') &&
        rows.includes('loading-wait'),
    rows
);
ok('skeleton: rows are shaped (3 rows, icon and label bones)', (rows.match(/skeleton block/g) || []).length === 6);
ok('skeleton: the bones are hidden from assistive tech', (rows.match(/aria-hidden="true"/g) || []).length === 6);
const css = readFileSync(join(import.meta.dir, '..', 'src', 'client', 'styles.css'), 'utf8');
ok(
    'delay: styles.css waits LOADING_DELAY_MS before revealing',
    css.includes(`loading-reveal 0.18s ease-out ${LOADING_DELAY_MS}ms forwards`)
);
ok(
    'reduced motion: the pulse stops and the reveal is instant',
    /prefers-reduced-motion: reduce\)\s*\{\s*\.skeleton\s*\{\s*animation: none/.test(css)
);
ok(
    'items, table and settings render their shapes',
    html(React.createElement(SkeletonItems, { count: 2 })).includes('size-8') &&
        (html(React.createElement(SkeletonTable, { columns: ['30%', '20%'], rows: 2 })).match(/skeleton block/g) || [])
            .length === 6 &&
        html(React.createElement(SkeletonSettings, { rows: 2 })).includes('Loading settings…')
);
const loader = html(
    React.createElement(CenteredLoader, { title: 'Compiling components (3/12)…', progress: 0.5, detail: 'compiled 3' })
);
ok(
    'centered loader: the phase, a determinate bar and the detail line',
    loader.includes('Compiling components (3/12)…') && loader.includes('width:50%') && loader.includes('compiled 3'),
    loader
);
ok('centered loader: the ring when no icon is given', loader.includes('loading-ring'));
const err = html(
    React.createElement(LoadError, { title: "Couldn't load", error: new Error('HTTP 500'), onRetry: () => {} })
);
ok(
    'error: an alert with the title, the message and Retry',
    err.includes('role="alert"') &&
        err.includes('Couldn&#x27;t load') &&
        err.includes('HTTP 500') &&
        err.includes('Retry'),
    err
);
ok('error: no Retry without a handler', !html(React.createElement(LoadError, { title: 'x' })).includes('Retry'));
ok(
    'errorText: strings, errors, nothing',
    errorText('a') === 'a' && errorText(new Error('b')) === 'b' && errorText(null) === ''
);

const q = (o: Partial<{ isLoading: boolean; error: unknown; data: unknown }>) => ({
    isLoading: false,
    error: null,
    data: undefined,
    refetch: () => undefined,
    ...o,
});
const state = (query: ReturnType<typeof q>) =>
    html(
        React.createElement(QueryState, {
            query,
            skeleton: React.createElement('i', null, 'SK'),
            errorTitle: 'Failed',
            children: React.createElement('b', null, 'DATA'),
        })
    );
ok('QueryState: the skeleton while the first load runs', state(q({ isLoading: true })) === '<i>SK</i>');
ok(
    'QueryState: the error with Retry when it failed with no data',
    state(q({ error: new Error('boom') })).includes('Retry')
);
ok(
    'QueryState: a failed refetch keeps the data on screen',
    state(q({ error: new Error('boom'), data: [1] })) === '<b>DATA</b>'
);
ok('QueryState: the content once loaded', state(q({ data: [] })) === '<b>DATA</b>');

ok(
    'preview: the boot detail is the last log line without the rpf prefix',
    lastLogLine(['[rpf dev] structure: 1 pages', '[rpf dev] session: minted', '']) === 'session: minted' &&
        lastLogLine([]) === '' &&
        lastLogLine(undefined) === ''
);

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
