/**
 * The right panel tab strip's rules (no browser): default pins and the user's overrides, the strip order after drags
 * (arrangeTabs), moving one tab or a selection (the reference app's moveSurfaces), the Shift+click selection range,
 * and which tabs a close request may take.
 *
 *   bun run test/panel-tabs.ts
 */
import { arrangeTabs, closableTabs, isTabPinned, moveTabs, selectionRange } from '../src/client/lib/panel-tabs.ts';
import type { PanelTabId } from '../src/client/lib/ui-state.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};
/** Compares two tab lists. */
const same = (a: PanelTabId[], b: PanelTabId[]) => JSON.stringify(a) === JSON.stringify(b);

{
    const pinned = ['build', 'preview', 'agent', 'diff', 'files', 'plan'] as PanelTabId[];
    ok(
        'the default pins',
        pinned.every((t) => isTabPinned(t, {}))
    );
    ok(
        'References, Compare, Terminal and Problems are not pinned by default',
        (['refs', 'compare', 'terminal', 'problems'] as PanelTabId[]).every((t) => !isTabPinned(t, undefined))
    );
    ok('an unpinned default stays unpinned', !isTabPinned('preview', { preview: false }));
    ok('a pinned extra tab is pinned', isTabPinned('terminal', { terminal: true }));
    ok('file and sub-agent tabs never pin', !isTabPinned('file:src/a.ts', {}) && !isTabPinned('sub:c:1', {}));
}

{
    const defaults: PanelTabId[] = ['preview', 'agent', 'diff', 'file:a.ts'];
    ok('no saved order keeps the default order', same(arrangeTabs(defaults, []), defaults));
    ok(
        'a saved order wins, and drops tabs no longer open',
        same(arrangeTabs(defaults, ['diff', 'file:gone.ts', 'preview', 'agent', 'file:a.ts']), [
            'diff',
            'preview',
            'agent',
            'file:a.ts',
        ])
    );
    ok(
        'a Build plan tab that appears later still leads',
        same(arrangeTabs(['build', ...defaults], ['diff', 'preview', 'agent', 'file:a.ts']), [
            'build',
            'diff',
            'preview',
            'agent',
            'file:a.ts',
        ])
    );
    ok(
        'a fixed tab the saved order lacks goes right after its default predecessor (Agent, wherever it was dragged)',
        same(arrangeTabs(['preview', 'agent', 'refs', 'file:a.ts'], ['file:a.ts', 'agent', 'preview']), [
            'file:a.ts',
            'agent',
            'refs',
            'preview',
        ])
    );
    ok(
        'new file and sub-agent tabs are appended',
        same(arrangeTabs([...defaults, 'file:b.ts', 'sub:c:1'], ['file:a.ts', 'preview', 'agent', 'diff']), [
            'file:a.ts',
            'preview',
            'agent',
            'diff',
            'file:b.ts',
            'sub:c:1',
        ])
    );
}

{
    const order: PanelTabId[] = ['preview', 'agent', 'diff', 'files', 'plan'];
    ok(
        'moving right lands after the target',
        same(moveTabs(order, ['agent'], 'files'), ['preview', 'diff', 'files', 'agent', 'plan'])
    );
    ok(
        'moving left lands before the target',
        same(moveTabs(order, ['plan'], 'agent'), ['preview', 'plan', 'agent', 'diff', 'files'])
    );
    ok(
        'a selection moves together, in order',
        same(moveTabs(order, ['agent', 'diff'], 'plan'), ['preview', 'files', 'plan', 'agent', 'diff'])
    );
    ok('dropping on a moving tab changes nothing', moveTabs(order, ['agent', 'diff'], 'diff') === order);
    ok('an unknown target changes nothing', moveTabs(order, ['agent'], 'refs') === order);
}

{
    const order: PanelTabId[] = ['preview', 'agent', 'diff', 'files'];
    ok(
        'the selection runs from the anchor to the end',
        same(selectionRange(order, 'agent', 'files'), ['agent', 'diff', 'files'])
    );
    ok('it runs backwards too', same(selectionRange(order, 'diff', 'preview'), ['preview', 'agent', 'diff']));
    ok('a missing end selects nothing', selectionRange(order, 'agent', 'refs').length === 0);
}

{
    const ids: PanelTabId[] = ['preview', 'refs', 'file:a.ts', 'plan'];
    ok('pinned tabs are not closable', same(closableTabs(ids, {}), ['refs', 'file:a.ts']));
    ok('an unpinned default is closable', same(closableTabs(ids, { plan: false }), ['refs', 'file:a.ts', 'plan']));
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
if (failed) process.exit(1);
