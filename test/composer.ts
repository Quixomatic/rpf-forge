/**
 * The composer's inline triggers (no browser): trigger detection, the chip tokens, the file-link format, replacement,
 * the fuzzy ranking; and the server side of `$` skills (the list, BYOK inlining, Claude Code's `/name` dispatch).
 *
 *   bun run test/composer.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    collectTokens,
    detectTrigger,
    rankItems,
    replaceRange,
    scoreCommand,
    scoreSkill,
    serializeFileLink,
    splitReviewComments,
    splitSegments,
} from '../src/client/lib/composer-triggers.ts';
import { formatReviewComment } from '../src/client/lib/review-comments.ts';
import { titleFrom } from '../src/server/store.ts';
import { searchSettings, settingTargetId, SETTINGS_SEARCH_ITEMS } from '../src/client/lib/settings-search.ts';
import { expandSkillsForClaude, expandSkillsInline, frontmatter, listSkills } from '../src/server/skills.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};
const j = (v: unknown) => JSON.stringify(v);

/* ---------------- Triggers ---------------- */
{
    ok(
        '@ at the caret opens files',
        j(detectTrigger('look at @src/Ca', 15)) === j({ kind: 'path', query: 'src/Ca', rangeStart: 8, rangeEnd: 15 })
    );
    ok(
        'bare @ opens files with an empty query',
        detectTrigger('@', 1)?.kind === 'path' && detectTrigger('@', 1)?.query === ''
    );
    ok(
        '$ opens skills',
        j(detectTrigger('use $rea', 8)) === j({ kind: 'skill', query: 'rea', rangeStart: 4, rangeEnd: 8 })
    );
    ok('$5 is money, not a skill', detectTrigger('costs $5', 8) === null);
    ok('$10k. is money too', detectTrigger('about $10k.', 11) === null);
    ok(
        '/ opens commands',
        j(detectTrigger('/comp', 5)) === j({ kind: 'slash-command', query: 'comp', rangeStart: 0, rangeEnd: 5 })
    );
    ok('a slash later in the text opens commands too', detectTrigger('then /mo', 8)?.kind === 'slash-command');
    ok('a path word never opens commands', detectTrigger('/src/a.ts', 4) === null);
    ok('words without a sign open nothing', detectTrigger('hello world', 11) === null);
    ok('the caret decides (an earlier @ word closed by a space)', detectTrigger('@a.ts and', 9) === null);
}

/* ---------------- Tokens and the file-link format ---------------- */
{
    const link = serializeFileLink('src/components/Card.tsx');
    ok('a picked file inserts a markdown link named after it', link === '[Card.tsx](src/components/Card.tsx)', link);
    ok(
        'awkward names are escaped and encoded',
        serializeFileLink('a b/[x]_y(1).md') === '[&#91;x&#93;\\_y(1).md](a%20b/%5Bx%5D_y%281%29.md)',
        serializeFileLink('a b/[x]_y(1).md')
    );
    ok(
        'scheme-like names get ./',
        serializeFileLink('c:notes.md') === '[c:notes.md](./c:notes.md)',
        serializeFileLink('c:notes.md')
    );
    const segs = splitSegments(`fix ${link} with $react-portal please`, new Set(['react-portal']));
    ok(
        'a prompt splits into text, a file chip and a skill chip',
        j(segs.map((s) => s.type)) === j(['text', 'mention', 'text', 'skill', 'text']) &&
            (segs[1] as any).path === 'src/components/Card.tsx' &&
            (segs[3] as any).name === 'react-portal',
        j(segs)
    );
    const round = splitSegments(serializeFileLink('a b/[x]_y(1).md') + ' ');
    ok('escaped links round-trip to the path', (round[0] as any)?.path === 'a b/[x]_y(1).md', j(round));
    ok('a link at the very end still chips', splitSegments(link)[0]?.type === 'mention');
    ok('a half-typed $skill does not chip', collectTokens('use $react-por', new Set(['react-portal'])).length === 0);
    ok('an unknown $word stays text', collectTokens('use $nope now', new Set(['react-portal'])).length === 0);
    ok('@path mentions chip once followed by a space', collectTokens('see @README.md now')[0]?.seg.type === 'mention');
    ok(
        'npm scopes (and so dir/name words, as in the reference app) are not @ chips',
        collectTokens('install @types/node now').length === 0
    );
    ok('links to URLs stay text', collectTokens('[x](https://e.com/x) ').length === 0);
    ok('links whose label is not the file name stay text', collectTokens('[here](src/a.ts) ').length === 0);
}

/* ---------------- Sent prompts: review comments and titles ---------------- */
{
    const c1 = formatReviewComment({
        id: '1',
        filePath: 'src/Card.tsx',
        startLine: 3,
        endLine: 5,
        text: 'Rename "x"',
        // A closing tag inside the fenced lines must not end the block.
        lines: 'const a = 1;\n// </review_comment>\n```js\n```',
    });
    const c2 = formatReviewComment({
        id: '2',
        filePath: 'a.css',
        startLine: 9,
        endLine: 9,
        text: 'Tighter',
        lines: 'p{}',
    });
    const parts = splitReviewComments(`Please fix these\n\n${c1}\n\n${c2}`);
    ok(
        'review blocks split out of a sent prompt, in a row after the text',
        j(parts.map((p) => p.type)) === j(['text', 'review', 'review']) &&
            (parts[0] as any).text === 'Please fix these\n',
        j(parts.map((p) => (p.type === 'text' ? p.text : p.rangeLabel)))
    );
    const r = parts[1] as any;
    ok(
        'a review part carries the path, range label and comment (attributes decoded)',
        r.filePath === 'src/Card.tsx' && r.rangeLabel === 'L3 to L5' && r.comment === 'Rename "x"',
        j(r)
    );
    ok(
        'a prompt with no review blocks stays one text part',
        j(splitReviewComments('hi')) === j([{ type: 'text', text: 'hi' }])
    );
    ok('comments only: no empty text part', splitReviewComments(c2)[0]?.type === 'review');
    ok(
        'titles read a file link as its name',
        titleFrom('Explain [README.md](README.md) please') === 'Explain README.md please'
    );
}

/* ---------------- Settings search (rows inside sections) ---------------- */
{
    const labels = { diffs: 'Diffs', appearance: 'Appearance', general: 'General', providers: 'Providers and models' };
    const titles = (q: string) => searchSettings(q, labels).map((r) => r.title);
    ok(
        'a row title finds the row, not just its section',
        titles('whitespace')[0] === 'Hide whitespace changes',
        j(titles('whitespace'))
    );
    ok('search terms find rows by other words (dark → Theme)', titles('dark')[0] === 'Theme', j(titles('dark')));
    ok('every word must match somewhere', titles('diff zzz').length === 0);
    ok(
        'the section label is searchable (diffs → its rows)',
        titles('diffs').includes('Diff colors'),
        j(titles('diffs'))
    );
    ok('title matches rank before term matches', titles('key')[0] === 'Key store', j(titles('key')));
    ok(
        'row targets are the row title ids',
        settingTargetId('Hide whitespace changes') === 'setting-hide-whitespace-changes'
    );
    ok(
        'every row item targets its own title id',
        SETTINGS_SEARCH_ITEMS.every((i) => !i.target || i.target === settingTargetId(i.title))
    );
}

/* ---------------- Replacement ---------------- */
{
    const r = replaceRange('open @Ca now', 5, 8, '[Card.tsx](Card.tsx) ');
    ok(
        'a pick replaces the trigger and swallows the following space',
        r.text === 'open [Card.tsx](Card.tsx) now' && r.cursor === 26,
        j(r)
    );
    ok('an empty replacement just drops the trigger', replaceRange('/model', 0, 6, '').text === '');
}

/* ---------------- Ranking ---------------- */
{
    const skills = [
        { name: 'react-portal', description: 'Build React Portal pages', source: 'rpf' },
        { name: 'release-notes', description: 'Cut a release', source: 'project' },
        { name: 'docs', description: 'Write docs for the portal', source: 'personal' },
    ];
    const by = (q: string) => rankItems(skills, q, scoreSkill, (s) => s.name).map((s) => s.name);
    ok('exact and prefix names rank first', by('re')[0] === 'react-portal' || by('re')[0] === 'release-notes');
    ok('fuzzy subsequences match (rpo → react-portal)', by('rpo')[0] === 'react-portal', j(by('rpo')));
    ok(
        'descriptions match after names',
        by('portal')[0] === 'react-portal' && by('portal').includes('docs'),
        j(by('portal'))
    );
    ok('no match drops the item', by('zzz').length === 0);
    ok('an empty query keeps every item in order', j(by('')) === j(skills.map((s) => s.name)));
    ok(
        'commands: fuzzy on the name (cmp → compact)',
        scoreCommand({ name: 'compact', description: '' }, 'cmp') !== null
    );
    ok(
        'commands: an exact name beats a description hit',
        scoreCommand({ name: 'model', description: 'x' }, 'model')! <
            scoreCommand({ name: 'usage', description: 'model spend' }, 'model')!
    );
}

/* ---------------- Skills on the server ---------------- */
{
    const root = mkdtempSync(join(tmpdir(), 'forge-skills-'));
    const project = join(root, 'proj');
    const claudeDir = join(root, 'claude-home');
    const bundled = join(root, 'bundled');
    const skill = (dir: string, name: string, description: string, body = 'Do the thing.') => {
        mkdirSync(join(dir, name), { recursive: true });
        writeFileSync(
            join(dir, name, 'SKILL.md'),
            `---\nname: ${name}\ndescription: "${description}"\n---\n\n${body}\n`
        );
    };
    try {
        skill(join(project, '.claude', 'skills'), 'react-portal', 'Project copy');
        skill(join(claudeDir, 'skills'), 'release-notes', 'Personal skill');
        skill(bundled, 'react-portal', 'Bundled copy');
        skill(bundled, 'rpf-cli', 'Bundled only', 'Use rpf.');
        const list = listSkills(project, bundled, claudeDir);
        ok(
            'skills: project, then personal, then rpf (the closest copy wins a name)',
            j(list.map((s) => [s.name, s.source, s.installed])) ===
                j([
                    ['react-portal', 'project', true],
                    ['release-notes', 'personal', true],
                    ['rpf-cli', 'rpf', false],
                ]),
            j(list)
        );
        ok('skills: descriptions come from the frontmatter', list[0]!.description === 'Project copy');
        ok(
            'skills: folded block descriptions read as one line',
            frontmatter('---\nname: x\ndescription: >\n  First line\n  second line.\nother: y\n---\n').description ===
                'First line second line.'
        );

        const inline = expandSkillsInline('please $rpf-cli now', list);
        ok(
            'BYOK: the mention stays and the skill follows as a block',
            inline.startsWith('please $rpf-cli now\n\n<skill name="rpf-cli">') && inline.includes('Use rpf.'),
            inline
        );
        ok('BYOK: no mention, no change', expandSkillsInline('costs $5 today', list) === 'costs $5 today');

        ok(
            'Claude: a leading installed skill becomes the command',
            j(expandSkillsForClaude('$react-portal add a page', list)) === j('/react-portal add a page')
        );
        ok(
            'Claude: text before it goes first, the command keeps its own block',
            j(expandSkillsForClaude('in the header $react-portal add a subtitle', list)) ===
                j(['in the header /react-portal add a subtitle', '/react-portal add a subtitle'])
        );
        const notInstalled = expandSkillsForClaude('$rpf-cli list pages', list);
        ok(
            'Claude: a bundled skill that is not installed is inlined instead',
            typeof notInstalled === 'string' && notInstalled.includes('<skill name="rpf-cli">'),
            j(notInstalled)
        );
        const both = expandSkillsForClaude('$rpf-cli then $release-notes cut it', list);
        ok(
            'Claude: the installed skill is the command, the other is inlined before it',
            Array.isArray(both) && both[1] === '/release-notes cut it' && both[0]!.includes('<skill name="rpf-cli">'),
            j(both)
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

/* ---------------- Follow-ups: queue and steer (B9 Run A) ---------------- */
{
    // The queue persists in localStorage: a small in-memory stand-in.
    const store = new Map<string, string>();
    (globalThis as any).localStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
    };
    const f = await import('../src/client/lib/follow-ups.ts');
    ok('idle: a send is a send', f.dispatchMode({ running: false, canSteer: true, behavior: 'steer' }) === 'send');
    ok('running: steer by default', f.dispatchMode({ running: true, canSteer: true, behavior: 'steer' }) === 'steer');
    ok(
        'running: Ctrl/Cmd flips to queue',
        f.dispatchMode({ running: true, canSteer: true, behavior: 'steer', alternate: true }) === 'queue'
    );
    ok(
        'running, queue default: Ctrl/Cmd flips to steer',
        f.dispatchMode({ running: true, canSteer: true, behavior: 'queue', alternate: true }) === 'steer'
    );
    ok(
        'a turn that cannot be steered always queues',
        f.dispatchMode({ running: true, canSteer: false, behavior: 'steer', alternate: true }) === 'queue'
    );
    const a = f.enqueue('chat1', 'first');
    const b = f.enqueue('chat1', 'second');
    ok('queued in order and saved', j(f.readQueue('chat1').items.map((m) => m.text)) === j(['first', 'second']));
    ok('saved under the chat', JSON.parse(store.get('forge.queue.chat1') || '{}').items?.length === 2);
    f.moveToFront('chat1', b.id);
    ok('move to front', f.readQueue('chat1').items[0]!.id === b.id);
    f.updateQueued('chat1', a.id, 'first, edited');
    ok('edit in place', f.readQueue('chat1').items[1]!.text === 'first, edited');
    f.holdQueue('chat1', true);
    ok('a held queue sends nothing', f.takeNext('chat1') === null);
    f.holdQueue('chat1', false);
    ok('released: the first goes', f.takeNext('chat1')?.id === b.id && f.readQueue('chat1').items.length === 1);
    f.removeQueued('chat1', a.id);
    ok('empty and unheld: the entry is removed', !store.has('forge.queue.chat1'));

    // Claude steers: a refused one goes first; at the turn's end, unread ones (dropped, or missing from the turn) go
    // back to the front of the queue in the order sent, read ones are forgotten.
    f.enqueue('chat2', 'queued');
    f.enqueueFirst('chat2', 'refused steer');
    ok('a refused steer goes first', f.readQueue('chat2').items[0]!.text === 'refused steer');
    f.updateQueue('chat2', () => ({ items: [], held: false }));
    f.noteSteer('chat2', { id: 's1', text: 'read', files: [] });
    f.noteSteer('chat2', { id: 's2', text: 'dropped', files: [] });
    f.noteSteer('chat2', { id: 's3', text: 'missing', files: [] });
    f.enqueue('chat2', 'later');
    const back = f.reclaimSteers('chat2', {
        parts: [
            { type: 'data-steer', id: 's1', data: { status: 'delivered' } },
            { type: 'data-steer', id: 's2', data: { status: 'dropped' } },
        ],
    });
    ok(
        'unread steers go back first, in order; read ones are forgotten',
        back === 2 && j(f.readQueue('chat2').items.map((m) => m.text)) === j(['dropped', 'missing', 'later']),
        j(f.readQueue('chat2').items)
    );
    ok(
        'steers in flight are cleared at the turn end',
        f.sentSteers('chat2').length === 0 && !store.has('forge.steers.chat2')
    );
    ok('nothing in flight: nothing to reclaim', f.reclaimSteers('chat2', { parts: [] }) === 0);
}

/* ---------------- Steers split out of a Claude turn ---------------- */
{
    const { splitSteers } = await import('../src/shared/steers.ts');
    const turn = {
        id: 'a1',
        role: 'assistant',
        metadata: {
            createdAt: '2026-01-01T00:00:00Z',
            finishedAt: '2026-01-01T00:01:00Z',
            usage: { input: 1, output: 2 },
        },
        parts: [
            { type: 'text', text: 'Before' },
            {
                type: 'data-steer',
                id: 's1',
                data: { text: 'Use blue', createdAt: '2026-01-01T00:00:20Z', status: 'delivered' },
            },
            { type: 'text', text: 'After' },
            {
                type: 'data-steer',
                id: 's2',
                data: { text: 'Never read', createdAt: '2026-01-01T00:00:40Z', status: 'dropped' },
            },
        ],
    };
    const user = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Build it' }] };
    const out: any[] = splitSteers([user, turn] as any[]);
    ok(
        'split: segment, the steer as a user message, segment; dropped steers left out',
        j(out.map((m) => `${m.role}:${m.id}`)) === j(['user:u1', 'assistant:a1', 'user:s1', 'assistant:a1~s1']) &&
            out[2].metadata.steer === true &&
            out[2].parts[0].text === 'Use blue',
        j(out)
    );
    ok(
        'split: the first segment ends at the steer, the last keeps the usage and finish time',
        out[1].metadata.finishedAt === '2026-01-01T00:00:20Z' &&
            !out[1].metadata.usage &&
            out[3].metadata.createdAt === '2026-01-01T00:00:20Z' &&
            out[3].metadata.finishedAt === '2026-01-01T00:01:00Z' &&
            out[3].metadata.usage?.output === 2,
        j(out)
    );
    const plain = [user, { id: 'a2', role: 'assistant', parts: [{ type: 'text', text: 'x' }] }];
    ok('split: messages without steers are returned as they are', splitSteers(plain) === plain);
    const early = splitSteers([
        {
            id: 'a3',
            role: 'assistant',
            parts: [{ type: 'data-steer', id: 's9', data: { text: 'Hi', createdAt: 'x', status: 'pending' } }],
        },
    ]);
    ok(
        'split: a steer before any reply adds no empty segment ahead of it, the live end stays',
        j(early.map((m) => m.id)) === j(['s9', 'a3~s1']),
        j(early)
    );
}

/* ---------------- Agent cursor pacing ---------------- */
{
    const { pointerSchedule, AGENT_CURSOR_MOVE_MS, AGENT_CURSOR_CLICK_LEAD_MS } = await import(
        '../src/client/lib/agent-pointer.ts'
    );
    // rpf's dev tools send the move and the press together: the click waits for the glide, as the reference app paces it.
    const move = pointerSchedule('move', 1000, 0);
    const click = pointerSchedule('click', 1001, move.nextAt);
    ok('a move shows at once', move.showAt === 1000);
    ok('the click shows after the 160 ms glide', click.showAt === 1000 + AGENT_CURSOR_MOVE_MS);
    ok('then a 40 ms lead', click.nextAt === click.showAt + AGENT_CURSOR_CLICK_LEAD_MS);
    ok('a late event is not delayed', pointerSchedule('move', 5000, click.nextAt).showAt === 5000);
}

/* ---------------- The floating agent preview's placement (B9 hr2: it covered "Approve again") ---------------- */
{
    const { miniPlayerPlacement, MINI_PLAYER_GAP } = await import('../src/client/lib/mini-player-layout.ts');
    // The column's right edge after the timeline's padding (and any reserve), and the player's left edge.
    const columnRight = (container: number, chatMax: number, padding: number, reserve: number) => {
        const box = container - padding * 2 - reserve;
        return padding + (box + Math.min(chatMax, box)) / 2;
    };
    const wide = miniPlayerPlacement(1600, 736, 48);
    ok('mini player: a wide chat has room beside the column', wide.mode === 'beside' && wide.reserve === 0);
    ok(
        'mini player: beside, it clears the column',
        columnRight(1600, 736, 48, 0) <= 1600 - MINI_PLAYER_GAP - wide.width - MINI_PLAYER_GAP
    );
    // hr2's chat area (about 1150 px): the column moves aside instead of being covered.
    const hr2 = miniPlayerPlacement(1150, 736, 48);
    ok(
        'mini player: a mid-width chat moves its column aside',
        hr2.mode === 'beside' && hr2.reserve > 0,
        JSON.stringify(hr2)
    );
    ok(
        'mini player: the moved column clears the player',
        columnRight(1150, 736, 48, hr2.reserve) <= 1150 - MINI_PLAYER_GAP - hr2.width - MINI_PLAYER_GAP,
        String(columnRight(1150, 736, 48, hr2.reserve))
    );
    const narrow = miniPlayerPlacement(700, 736, 48);
    ok(
        'mini player: a narrow chat puts it at the top, smaller (away from the newest messages and the composer)',
        narrow.mode === 'top' && narrow.width === 240 && narrow.reserve === 0,
        JSON.stringify(narrow)
    );
}

/* ---------------- Approval details ---------------- */
{
    const { approvalDetail } = await import('../src/client/lib/approval-detail.ts');
    const check = approvalDetail({
        type: 'tool-workspace_check',
        input: { tsc: true },
        approval: { requestReason: 'workspace: Changes the local workspace; the instance is untouched until a push' },
    });
    ok(
        'workspace_check says it runs Prettier and touches nothing on the instance',
        /Prettier/.test(check.summary) && /nothing changes on the instance/.test(check.summary) && !check.reason,
        j(check)
    );
    ok(
        'workspace_check shows its arguments',
        check.text.startsWith('workspace_check\n') && /"tsc": true/.test(check.text)
    );
    const rename = approvalDetail({
        type: 'tool-workspace_rename',
        input: { workspace: '/x', from: 'item:primary/Old', to: 'item:primary/New' },
    });
    ok(
        'workspace_rename names both keys, without the pinned workspace',
        /item:primary\/Old → item:primary\/New/.test(rename.summary) && !rename.text.includes('/x'),
        j(rename)
    );
    const sh = approvalDetail({
        type: 'tool-shell',
        input: { command: 'npx --yes prettier@3 --write a.tsx' },
        approval: { requestReason: 'command: Not on the read-only list' },
    });
    ok(
        'a command shows itself and the gate reason',
        sh.text === 'npx --yes prettier@3 --write a.tsx' && sh.reason === 'Not on the read-only list',
        j(sh)
    );
    const old = approvalDetail({
        type: 'tool-workspace_check',
        input: {},
        approval: { requestReason: 'instance: workspace_check' },
    });
    ok('an older "instance: <tool>" reason is not repeated', !old.reason, j(old));
    const inst = approvalDetail({ type: 'tool-create_page', input: { app: 'x_1', title: 'Home' } });
    ok(
        'an instance write says it writes there',
        /against the instance \(app x_1\): it writes there/.test(inst.summary),
        j(inst)
    );
}

// Push dry runs list a deactivation as an update and again under deactivates (B9 hr2: "Push 78 changes").
{
    const { pushPlanCount, pushPlanWrites } = await import('../src/client/lib/push-plan.ts');
    const j = (v: unknown) => JSON.stringify(v).slice(0, 300);
    const chunk: Parameters<typeof pushPlanWrites>[0] = {
        creates: [{ table: 'x_312987_portal_page', display: 'page:home' }],
        updates: [
            {
                table: 'x_312987_portal_page',
                id: 'p1',
                display: 'page:old',
                changes: { active: { from: true, to: false } },
            },
            {
                table: 'x_312987_portal_menu_item',
                id: 'm1',
                display: 'item:a',
                changes: { active: { from: true, to: false }, label: { from: 'A', to: 'B' } },
            },
            {
                table: 'x_312987_portal_page',
                id: 'p2',
                display: 'page:about',
                changes: { title: { from: 'a', to: 'b' } },
            },
        ],
        deactivates: [
            { table: 'x_312987_portal_page', id: 'p1', display: 'page:old' },
            { table: 'x_312987_portal_menu_item', id: 'm1', display: 'item:a' },
        ],
    };
    const w = pushPlanWrites(chunk);
    ok(
        'push plan: a deactivated record shows once, as a deactivation',
        w.updates.length === 1 && w.updates[0]!.id === 'p2' && w.deactivates.length === 2,
        j(w)
    );
    ok(
        'push plan: the deactivation keeps what else its write changes',
        !!w.deactivates.find((d) => d.id === 'm1')?.changes?.label,
        j(w.deactivates)
    );
    ok('push plan: each record is counted once', pushPlanCount([chunk]) === 4, String(pushPlanCount([chunk])));
    ok(
        'push plan: a deactivation without a matching update still counts',
        pushPlanCount([{ deactivates: [{ table: 't', id: 'x' }] }]) === 1
    );
}

console.log(failed ? `${failed} failed` : 'all ok');
process.exit(failed ? 1 : 0);
