/**
 * The agent's command rules (design §5.3): read-only list, approvals, instance-reaching commands, refusals, the
 * cleaned environment.
 *
 *   bun run test/commands.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyCommand, cleanEnv, commandPrefix } from '../src/server/agent/commands.ts';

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
rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
