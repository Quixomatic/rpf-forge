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

console.log(failed ? `${failed} failed` : 'all ok');
process.exit(failed ? 1 : 0);
