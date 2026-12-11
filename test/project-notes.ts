/**
 * The project's AGENTS.md and CLAUDE.md in the system prompt: a CLAUDE.md that only repeats AGENTS.md is left out,
 * `@path` import lines become the files they name (one level, inside the project, within the size limit), and nothing
 * is shown twice.
 *
 *   bun run test/project-notes.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NOTES_LIMIT, projectNotes } from '#src/server/agent/project-notes.ts';
import { systemPrompt } from '#src/server/agent/prompt.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra: unknown = '') => {
    if (!cond) failed++;
    console.log(
        `${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${JSON.stringify(extra).slice(0, 400)})` : ''}`
    );
};

const TMP = mkdtempSync(join(tmpdir(), 'forge-notes-'));
writeFileSync(join(TMP, 'outside.md'), 'OUTSIDE');
let n = 0;
/** The notes of a project with these files. */
const notes = (files: Record<string, string>) => {
    const root = join(TMP, `p${++n}`);
    for (const [f, text] of Object.entries(files)) {
        mkdirSync(join(root, f, '..'), { recursive: true });
        writeFileSync(join(root, f), text);
    }
    mkdirSync(root, { recursive: true });
    return { root, list: projectNotes(root) };
};

try {
    let r = notes({ 'AGENTS.md': '# Rules\nUse tabs.\n', 'CLAUDE.md': '# Rules\r\nUse tabs.\r\n\r\n' });
    ok('a copy is loaded once', r.list.length === 1 && r.list[0]!.file === 'AGENTS.md', r.list);
    const prompt = systemPrompt(r.root, null, '');
    ok('the prompt holds it once', prompt.split('Use tabs.').length === 2 && !prompt.includes('# CLAUDE.md'));

    r = notes({ 'AGENTS.md': 'Use tabs.', 'CLAUDE.md': '@AGENTS.md\n' });
    ok('a CLAUDE.md that is just @AGENTS.md is left out', r.list.length === 1, r.list);
    r = notes({ 'AGENTS.md': '@./CLAUDE.md', 'CLAUDE.md': 'Use tabs.' });
    ok('and the other way around', r.list.length === 1 && r.list[0]!.file === 'CLAUDE.md', r.list);
    r = notes({ 'AGENTS.md': 'Use tabs.', 'CLAUDE.md': '@AGENTS.md\n\nUse the Bash tool.' });
    ok('its own lines stay', r.list[1]?.text === 'Use the Bash tool.', r.list);
    r = notes({ 'CLAUDE.md': 'Only here.' });
    ok('a lone CLAUDE.md is loaded', r.list[0]?.text === 'Only here.');
    ok('no notes, no entries', notes({}).list.length === 0);

    r = notes({
        'AGENTS.md': 'Top\n@docs/style.md\nAsk @dana first.\n@missing.md\n@../outside.md\n```\n@docs/style.md\n```',
        'docs/style.md': 'STYLE\n@deeper.md',
        'deeper.md': 'DEEPER',
    });
    ok(
        'import lines become the files, one level deep; others stay as written',
        r.list[0]?.text ===
            'Top\nSTYLE\n@deeper.md\nAsk @dana first.\n@missing.md\n@../outside.md\n```\n@docs/style.md\n```',
        r.list
    );
    r = notes({ 'AGENTS.md': 'A\n@big.md\nB', 'big.md': 'x'.repeat(NOTES_LIMIT) });
    ok('an import over the limit stays a line', r.list[0]?.text === 'A\n@big.md\nB');
    r = notes({ 'AGENTS.md': 'x'.repeat(NOTES_LIMIT + 500) });
    ok('a huge file is cut at the limit', r.list[0]?.text.length === NOTES_LIMIT);
} finally {
    rmSync(TMP, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
