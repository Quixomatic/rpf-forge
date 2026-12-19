/**
 * The approval chip in the composer strip: it shows the chat's mode (Full access in the warning color) and how many
 * rules are allowed in this chat.
 *
 *   bun run test/approval-chip.ts
 */
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { grantLabel, parseReason, encodeReason } from '#src/shared/approval-modes.ts';

// The composer's modules read the page's theme and storage when they load: a minimal page for server rendering.
const g = globalThis as any;
g.document ??= {
    documentElement: {
        classList: { contains: () => false, toggle: () => {}, add: () => {}, remove: () => {} },
        style: {},
    },
    addEventListener: () => {},
    removeEventListener: () => {},
};
g.window ??= g;
g.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
g.matchMedia ??= () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
const { ComposerStrip } = await import('#src/client/components/chat/composer.tsx');

let failed = 0;
/**
 * Prints one check.
 * @param name what it checks
 * @param cond whether it held
 * @param extra shown on failure
 */
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra.slice(0, 400)})` : ''}`);
};
const strip = (approval: any) =>
    renderToStaticMarkup(
        React.createElement(ComposerStrip, {
            mode: 'build',
            approval,
            onApprovalMode: () => {},
            onRevokeGrant: () => {},
        })
    );

const ws = strip({ mode: 'workspace', grants: [] });
ok(
    'chip: Workspace by name, no count without grants',
    /aria-label="Approvals: Workspace"/.test(ws) && !/\+\d/.test(ws),
    ws
);
const full = strip({
    mode: 'full',
    grants: [
        { key: 'shell:machine', at: '' },
        { key: 'tool:create_page', at: '' },
    ],
});
ok(
    'chip: Full access in the warning color, with the number of grants',
    /aria-label="Approvals: Full access"/.test(full) && /text-warning-foreground/.test(full) && /\+2/.test(full),
    full
);
ok('chip: an unknown mode reads as the default', /Approvals: Workspace/.test(strip({ mode: 'x', grants: [] })));
ok(
    'grants: labels say what they allow',
    grantLabel('shell:edit') === 'File changes inside this project (shell)' &&
        grantLabel('shell:program:ffmpeg') === 'Running ffmpeg on this project’s files' &&
        grantLabel('tool:create_page') === 'create page (rpf tool)'
);
const r = parseReason(encodeReason('command', 'git commit changes files', 'shell:edit'));
ok(
    'reasons: the grant rides in the reason and reads back',
    r.kind === 'command' &&
        r.text === 'git commit changes files' &&
        r.grant === 'shell:edit' &&
        parseReason('instance: Writes to the instance').grant === ''
);
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
