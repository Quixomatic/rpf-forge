/**
 * The agent's command rules (design §5.3): read-only list, approvals, instance-reaching commands, refusals, the
 * cleaned environment.
 *
 *   bun run test/commands.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyCommand, cleanEnv, commandPrefix, prefixAllows, prefixGrantable } from '#src/server/agent/commands.ts';
import { shellApproval, shellTool } from '#src/server/agent/shell.ts';

let failed = 0;
const root = mkdtempSync(join(tmpdir(), 'forge-cmd-'));
writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ scripts: { lint: 'eslint .', build: 'vite build', test: 'node t.js' } })
);
const hosts = ['acme-dev.service-now.com'];
const cases: [string, string][] = [
    ['git status', 'read'],
    ['git diff --stat', 'read'],
    ['git log -5 --oneline', 'read'],
    ['rpf status', 'read'],
    ['rpf check --json', 'read'],
    ['prettier --check components', 'read'],
    ['ls components', 'read'],
    ['Get-Content portal.mjs', 'read'],
    ['cat README.md', 'read'],
    ['npm run lint', 'read'],
    ['pnpm test', 'read'],
    ['npm run build', 'command'],
    ['cat ../secrets.txt', 'command'],
    ['cat C:/Windows/win.ini', 'command'],
    ['type .git/config', 'command'],
    ['git status && rm -rf components', 'command'],
    ['git log | head', 'command'],
    ['echo $(whoami)', 'command'],
    ['npm install left-pad', 'command'],
    ['git commit -m "x"', 'command'],
    ['rpf push', 'refused'],
    ['rpf push --yes', 'refused'],
    ['git status && rpf push', 'refused'],
    ['npx @quixomatic/rpf push', 'refused'],
    ['npx -y @quixomatic/rpf@latest push', 'refused'],
    ['node_modules/.bin/rpf.cmd push', 'refused'],
    ['git status; rpf.cmd --json push --yes', 'refused'],
    ['rpf --workspace . push', 'refused'],
    ['powershell -Command "rpf push"', 'refused'],
    ['rpf status push-notes', 'read'],
    ['rpf pull', 'instance'],
    ['rpf auth login dev', 'instance'],
    ['now-sdk install', 'instance'],
    ['curl https://acme-dev.service-now.com/api/now/table/sys_user', 'instance'],
    ['Invoke-WebRequest https://other.service-now.com', 'instance'],
    ['type $HOME/.rpforge/credentials.enc', 'instance'],
    ['curl https://example.com', 'command'],
];
for (const [cmd, want] of cases) {
    const got = classifyCommand(cmd, root, hosts).kind;
    const pass = got === want;
    if (!pass) failed++;
    console.log(`${pass ? 'ok  ' : 'FAIL'}  ${want.padEnd(8)} ${cmd}${pass ? '' : `  (got ${got})`}`);
}
const p = commandPrefix('npm install left-pad --save');
console.log(`${p === 'npm install' ? 'ok  ' : 'FAIL'}  prefix: ${p}`);
if (p !== 'npm install') failed++;
// Remembered prefixes cover one plain command only, and some prefixes are never remembered.
{
    const allowed = ['npm install', 'git commit', 'tfd capture', '$f =', 'Remove-Item -Recurse'];
    const prefixCases: [string, boolean][] = [
        ['npm install left-pad', true],
        ['npm install left-pad; Remove-Item -Recurse C:/x', false],
        ['npm install x && curl https://example.com', false],
        ['npm install x | Out-File C:/x.txt', false],
        ['git commit -m "$(whoami)"', false],
        ['$f = 1', false],
        ['Remove-Item -Recurse C:/Users', false],
        ['npm installer', false],
    ];
    for (const [cmd, want] of prefixCases) {
        const got = prefixAllows(allowed, cmd);
        if (got !== want) failed++;
        console.log(`${got === want ? 'ok  ' : 'FAIL'}  prefix covers=${want} ${cmd}`);
    }
    const grantCases: [string, boolean][] = [
        ['npm install x', true],
        ['$f = Get-ChildItem', false],
        ['foreach ($c in 1..3) { }', false],
        ['Remove-Item -Recurse x', false],
        ['rm -rf x', false],
        ['& ./x.ps1', false],
        ['powershell -Command x', false],
    ];
    for (const [cmd, want] of grantCases) {
        const got = prefixGrantable(cmd);
        if (got !== want) failed++;
        console.log(`${got === want ? 'ok  ' : 'FAIL'}  grantable=${want} ${cmd}`);
    }
    const approve = shellApproval(root, hosts, ['npm install']);
    const chained = approve({ command: 'npm install x; npm publish' });
    const plain = approve({ command: 'npm install x' });
    const good = typeof chained === 'object' && chained.type === 'user-approval' && plain === 'not-applicable';
    if (!good) failed++;
    console.log(`${good ? 'ok  ' : 'FAIL'}  BYOK shell approval: a chained line under an allowed prefix still asks`);
}
const env = cleanEnv({
    PATH: '/bin',
    RP_PASSWORD: 'x',
    RPFORGE_ENCRYPTION_KEY: 'x',
    FORGE_DEV_MOCK: '1',
    ANTHROPIC_API_KEY: 'x',
    GITHUB_TOKEN: 'x',
    HOME: '/h',
});
const clean = Object.keys(env).sort().join(',') === 'HOME,PATH';
console.log(`${clean ? 'ok  ' : 'FAIL'}  cleaned env keeps only ${Object.keys(env).join(',')}`);
if (!clean) failed++;

// Live command output: the shell tool yields the output so far while the command runs, then the final result.
{
    const fed: string[] = [];
    const fakeCtx: any = {
        store: { project: () => ({ id: 'p', path: root }) },
        ptys: { createMirror: () => ({ id: 'm1', feed: (s: string) => fed.push(s), end: () => {} }) },
    };
    const t: any = shellTool(fakeCtx, 'p');
    // Three lines a little apart, so at least one update lands before the end.
    const cmd =
        process.platform === 'win32'
            ? "Write-Output 'one'; Start-Sleep -Milliseconds 700; Write-Output 'two'; Start-Sleep -Milliseconds 700; Write-Output 'three'"
            : 'echo one; sleep 0.7; echo two; sleep 0.7; echo three';
    const yields: any[] = [];
    for await (const y of t.execute({ command: cmd }, { abortSignal: undefined, toolCallId: 'x', messages: [] }))
        yields.push(y);
    const last = yields.at(-1);
    const prelim = yields.slice(0, -1);
    const streamed =
        prelim.length >= 1 &&
        prelim.every((y) => y.running === true && typeof y.output === 'string') &&
        prelim[0].output.includes('one') &&
        !prelim[0].output.includes('three');
    console.log(`${streamed ? 'ok  ' : 'FAIL'}  shell output streams while running (${prelim.length} updates)`);
    if (!streamed) failed++;
    const finished = last && last.running === undefined && last.exitCode === 0 && /one[\s\S]*three/.test(last.output);
    console.log(`${finished ? 'ok  ' : 'FAIL'}  the last value is the final result (exit 0, whole output)`);
    if (!finished) failed++;
    const mirrored = fed.join('').includes('three');
    console.log(`${mirrored ? 'ok  ' : 'FAIL'}  the terminal mirror still gets the output`);
    if (!mirrored) failed++;
}
rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
