import type { ForgeCore } from './core.ts';

/**
 * A scripted workspace engine for developing and demonstrating the push UI without an instance (source runs only,
 * with FORGE_DEV_MOCK=1 and FORGE_DEV_MOCK_PUSH=1). It answers with the real engine's shapes (forge-core
 * workspace/status, check, push, diff): status lines, a dry run with per-chunk instance plans and a planHash, a push
 * that only accepts that hash and reports chunk progress, and a force plan with the instance values it overwrites.
 * Nothing is written anywhere.
 */
export function mockWorkspaceEngine(): NonNullable<ForgeCore['workspace']> {
    let n = 0;
    let current = '';
    // The demo starts with one conflict (page:home); resolving it (any action) clears it, as the real engine would.
    let conflict = true;
    const delay = (ms: number) => new Promise((r) => setTimeout(r, Number(process.env.FORGE_MOCK_DELAY_MS ?? ms)));
    const portal = { slug: 'demo', title: 'Demo', id: 'p1' };
    const counts = () => ({ clean: 213, local: 2, instance: 1, conflicts: conflict ? 1 : 0, converged: 0 });
    const chunk = (i: number, of: number) => ({
        summary: `Workspace push to demo${of > 1 ? ` (chunk ${i + 1} of ${of})` : ''}: 0 create(s), 1 update(s), 0 deactivation(s); in x_demo_crm, update set "Demo portal (React Portal)"; compiles 1 component(s)${i === of - 1 ? '; reprocesses the portal' : ''}`,
        hash: `c${i}${String(n).padStart(14, '0')}`,
        creates:
            i === 0
                ? [
                      {
                          table: 'x_312987_portal_menu_item',
                          display: 'menu:primary/stalled',
                          fields: { label: 'Stalled' },
                      },
                  ]
                : [],
        updates: [
            {
                table: 'x_312987_portal_component',
                id: `sys${i}`,
                display: i === 0 ? 'component:demo/pipeline-kpis' : 'component:demo/quote-builder',
                changes: {
                    main_tsx: { from: '(4,210 chars)', to: '(4,996 chars)' },
                    ...(i === 0 ? { server_script: { from: '(812 chars)', to: '(1,104 chars)' } } : {}),
                    revision: { from: 9, to: 10 },
                },
            },
        ],
        deactivates: [],
        deletes: [],
        compile: {
            components: [i === 0 ? 'demo/pipeline-kpis' : 'demo/quote-builder'],
            theme: null,
            finalize: i === of - 1 ? { css: [], reprocess: true } : null,
        },
        warnings: i === 0 ? ['Portal demo is ACTIVE: visitors will see these changes'] : [],
    });
    const plan = (force: boolean) => {
        n++;
        current = `9f3c27d1e08b${String(n).padStart(4, '0')}`;
        return {
            dryRun: true,
            portal,
            app: 'x_demo_crm',
            updateSet: 'Demo portal (React Portal)',
            force,
            nothingToPush: false,
            planHash: current,
            chunks: [chunk(0, 2), chunk(1, 2)],
            pushed: ['components/@demo/pipeline-kpis/main.tsx', 'components/@demo/pipeline-kpis/server.js'],
            overwrites: force
                ? [
                      {
                          id: 'page:home',
                          state: 'conflict',
                          updatedBy: 'dana.reyes',
                          updatedOn: '2026-11-27 14:02:11',
                          fields: [{ path: 'title', instance: 'Home', file: 'Pipeline home' }],
                      },
                  ]
                : undefined,
            instanceChangesLeftAlone: force
                ? undefined
                : [
                      {
                          id: 'menu:primary',
                          state: 'instance',
                          note: 'instance change: left alone (workspace_pull takes it)',
                      },
                  ],
            status: { counts: counts() },
            ms: 412,
        };
    };
    return {
        status: async () => {
            await delay(250);
            return {
                on: 'acme-dev',
                portal,
                app: 'x_demo_crm',
                updateSet: 'Demo portal (React Portal)',
                syncedAt: '2026-11-27T13:40:00.000Z',
                base: '.forge/base',
                clean: false,
                counts: counts(),
                conflicts: conflict
                    ? [
                          {
                              key: 'page:home',
                              change: 'modified',
                              updatedBy: 'dana.reyes',
                              updatedOn: '2026-11-27 14:02:11',
                          },
                      ]
                    : [],
                local: [
                    {
                        key: 'component:demo/pipeline-kpis',
                        files: { 'main.tsx': 'modified', 'server.js': 'modified' },
                    },
                    { key: 'menu:primary/stalled', change: 'new' },
                ],
                instance: [
                    {
                        key: 'menu:primary',
                        change: 'modified',
                        updatedBy: 'sam.ortiz',
                        updatedOn: '2026-11-27 13:58:40',
                    },
                ],
                converged: [],
                hints: [],
                markers: [],
            };
        },
        check: async () => {
            await delay(600);
            return {
                ok: false,
                problems: [...(conflict ? ['1 conflict(s)'] : []), '1 file(s) not Prettier-formatted'],
                changed: { files: 2, components: ['components/@demo/pipeline-kpis'] },
                local: { prettier: { unformatted: ['components/@demo/pipeline-kpis/main.tsx'], errors: [] } },
                instance: { compiles: [{ component: 'demo/pipeline-kpis', ok: true }] },
                updateSet: { ok: true, counts: { gaps: 0 } },
            };
        },
        push: async (_dir, args) => {
            await delay(500);
            if (args.dryRun && conflict && !args.force)
                return {
                    refused: true,
                    reason: 'Conflicts (or records without a known base) are open: workspace_diff, then workspace_resolve, or push with force: true to make the instance match the files',
                    conflicts: [
                        {
                            key: 'page:home',
                            change: 'modified',
                            updatedBy: 'dana.reyes',
                            updatedOn: '2026-11-27 14:02:11',
                        },
                    ],
                };
            if (args.dryRun) return plan(!!args.force);
            if (args.planHash !== current)
                return {
                    refused: true,
                    reason: 'The workspace files changed since the dry run: run the dry run again',
                };
            current = '';
            for (let i = 1; i <= 2; i++) {
                args.onProgress?.({ phase: 'chunk', chunk: i, of: 2 });
                await delay(900);
            }
            args.onProgress?.({ phase: 'finishing', chunk: 2, of: 2 });
            await delay(400);
            return {
                dryRun: false,
                planHash: args.planHash,
                force: !!args.force,
                chunks: [{ ids: {} }, { ids: {} }],
                pushed: 2,
                rebased: 2,
                status: { clean: false, counts: { ...counts(), local: 0, conflicts: 0, clean: 215 } },
                ms: 2310,
            };
        },
        diff: async (_dir, keys) => ({
            against: 'auto',
            entries: keys.map((id) => ({
                id,
                state: 'conflict',
                change: 'modified',
                diffs: [
                    { from: 'base', to: 'local', fields: [{ path: 'title', base: 'Home', local: 'Pipeline home' }] },
                    { from: 'base', to: 'instance', fields: [{ path: 'title', base: 'Home', instance: 'Overview' }] },
                ],
            })),
        }),
        resolve: async (_dir, keys, action) => {
            if (keys.includes('page:home')) conflict = false;
            return { resolved: keys, action };
        },
    };
}
