/**
 * The file tree's folder queries (lib/file-tree-levels.ts): with levelState as useQueries' combine, the value the
 * tree builds its entries from keeps its identity across renders while the data is unchanged, and changes when a
 * folder's listing does. Without it TanStack Query hands back a new array on every render, which looped the tree's
 * effects (the open file in a folder re-rendered the page without end, and the terminal drawer stayed on its spinner).
 *
 *   bun run test/file-tree-levels.ts
 */
import { QueriesObserver, QueryClient } from '@tanstack/react-query';
import { levelState } from '#src/client/lib/file-tree-levels.ts';

let failed = 0;
/**
 * Prints one check.
 * @param name what it checks
 * @param cond whether it held
 * @param extra shown on failure
 */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(
        `${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra).slice(0, 300)})` : ''}`
    );
};

const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
const listing: Record<string, { path: string; type: string }[]> = {
    '': [{ path: 'components', type: 'dir' }],
    components: [{ path: 'components/main.tsx', type: 'file' }],
};
/**
 * The tree's queries for some folders, as file-browser.tsx builds them.
 * @param dirs the listed folders
 */
const queries = (dirs: string[]) =>
    dirs.map((dir) => ({ queryKey: ['files.tree', dir], queryFn: async () => listing[dir]!.map((e) => ({ ...e })) }));

/**
 * What useQueries returns on one render: the observer's optimistic result, combined and tracked as the hook does.
 * @param observer the observer
 * @param dirs the listed folders
 * @param combine the combine, if any
 */
function render(observer: QueriesObserver<any>, dirs: string[], combine?: typeof levelState) {
    const [, getCombined, track] = observer.getOptimisticResult(queries(dirs), combine as any);
    return getCombined(track());
}

try {
    const dirs = ['', 'components'];
    const plain = new QueriesObserver(client, queries(dirs));
    const unsubscribe = plain.subscribe(() => {});
    await Promise.all(dirs.map((d) => client.fetchQuery(queries([d])[0]!)));
    const a = render(plain, dirs);
    const b = render(plain, dirs);
    ok('without a combine, useQueries returns a new array on every render (the loop)', a !== b);
    unsubscribe();

    const stable = new QueriesObserver(client, queries(dirs), { combine: levelState as any });
    const off = stable.subscribe(() => {});
    const r1 = render(stable, dirs, levelState);
    const r2 = render(stable, dirs, levelState);
    const r3 = render(stable, dirs, levelState);
    ok('with levelState, two renders with the same data give the same value', r1 === r2 && r2 === r3);
    ok(
        'levelState: the entries, the root ready, no error, not refreshing',
        r1.ready === true &&
            r1.error === '' &&
            r1.refreshing === false &&
            r1.data[1]?.[0]?.path === 'components/main.tsx',
        r1
    );
    listing.components = [...listing.components!, { path: 'components/extra.tsx', type: 'file' }];
    await client.refetchQueries({ queryKey: ['files.tree', 'components'] });
    const r4 = render(stable, dirs, levelState);
    ok(
        'a changed listing gives a new value, an unchanged folder keeps its array',
        r4 !== r1 && r4.data[1]?.length === 2 && r4.data[0] === r1.data[0],
        r4
    );
    off();
} finally {
    client.clear();
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
