import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

/**
 * The rules for the agent's commands (design §5.3, decision 5), as one pure function so they can be tested:
 *
 * - **read**: a read-only allow list runs without asking: `rpf status / diff / check`, `git status / diff / log /
 *   show`, `prettier --check`, `ls` / `dir` / `pwd`, `cat` / `type` / `Get-Content` of files inside the project, and
 *   `npm run` / `pnpm` / `bun run` of a check script the project's package.json declares (lint, test, typecheck, check).
 *   Anything chained, piped, redirected or substituted is not on the list.
 * - **command**: everything else waits for approval; "Always allow this session" remembers its prefix for the chat.
 * - **instance**: commands that reach or change the instance or credentials (`rpf push / seed / init / pull / resolve /
 *   rename / auth`, `now-sdk`, `snc`, web requests naming the instance or a service-now.com host, anything reading
 *   `.rpforge`) wait for approval every time, never "always allow".
 * - **refused**: `rpf push` itself: pushes go through the push dialog so they keep their plan-hash review.
 */

export type CommandKind = 'read' | 'command' | 'instance' | 'refused';

export interface CommandVerdict {
    kind: CommandKind;
    /** What "Always allow this session" remembers (the first two words), for `command`. */
    prefix: string;
    /** Why, for the approval row and refusals. */
    reason: string;
}

/** Splits a command line into words, keeping quoted strings whole (enough for rule matching, not a full shell parser). */
export function words(cmd: string): string[] {
    const out: string[] = [];
    const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cmd))) out.push(m[1] ?? m[2] ?? m[3] ?? '');
    return out;
}

/** The "always allow" prefix of a command: its first two words (`npm install`, `node scripts/build.mjs`). */
export function commandPrefix(cmd: string): string {
    return words(cmd).slice(0, 2).join(' ');
}

/** Shell metacharacters that chain, pipe, redirect or substitute: a command using them is never on the read list. */
const META = /[;&|<>`]|\$\(|\$\{|\r|\n/;

/**
 * First words a remembered prefix may never start with: variables and assignments, script keywords and call
 * operators (what follows them is arbitrary code), and deletes (a prefix would cover any path).
 */
const UNGRANTABLE_WORDS = new Set([
    '.',
    '&',
    'foreach',
    'for',
    'while',
    'do',
    'if',
    'switch',
    'function',
    'filter',
    'try',
    'trap',
    'param',
    'invoke-expression',
    'iex',
    'invoke-command',
    'icm',
    'start-process',
    'saps',
    'start',
    'remove-item',
    'rm',
    'rmdir',
    'rd',
    'ri',
    'del',
    'erase',
    'clear-content',
    'clc',
    'unlink',
    'shred',
    'sudo',
    'eval',
    'exec',
    'source',
    'xargs',
    'cmd',
    'cmd.exe',
    'powershell',
    'powershell.exe',
    'pwsh',
    'pwsh.exe',
    'bash',
    'sh',
]);

/**
 * Whether "Always allow" may remember a command's prefix at all.
 * @param cmd the command line the user allowed
 */
export function prefixGrantable(cmd: string): boolean {
    const first = (words(String(cmd || '').trim())[0] || '').toLowerCase();
    if (!first || /^[$&@({.]/.test(first)) return false;
    return !UNGRANTABLE_WORDS.has(first);
}

/**
 * Whether one of the chat's remembered prefixes covers a command line. A prefix covers only a single plain command
 * that starts with it: a line that chains, pipes, redirects or substitutes always asks, and so does a prefix that
 * could never have been granted (older chats may hold one).
 * @param allowed the chat's remembered prefixes
 * @param cmd the command line
 */
export function prefixAllows(allowed: readonly string[], cmd: string): boolean {
    const line = String(cmd || '').trim();
    if (!line || META.test(line) || !prefixGrantable(line)) return false;
    return allowed.includes(commandPrefix(line));
}

/** rpf as a command word: `rpf`, `rpf.cmd`, `node_modules/.bin/rpforge`, `@quixomatic/rpf@latest`. */
const RPF_WORD = /^(?:.*[\\/])?rpf(?:orge)?(?:@[^\\/]*)?(?:\.(?:exe|cmd|ps1))?$/i;

/**
 * Whether any command of a line is rpf's `push`, however rpf is started (npx with options, a path, a script file) and
 * whatever options come before `push`.
 * @param line the command line
 */
function runsRpfPush(line: string): boolean {
    return line.split(/[;&|\r\n]+/).some((part) => {
        const w = words(part);
        const at = w.findIndex((x) => RPF_WORD.test(x));
        if (at < 0) return false;
        // The subcommand is the first word that is neither an option nor, perhaps, an option's value.
        for (let i = at + 1; i < w.length; i++) {
            if (w[i]!.toLowerCase() === 'push') return true;
            if (!w[i]!.startsWith('-') && !w[i - 1]!.startsWith('-')) return false;
        }
        return false;
    });
}

/** Script names in package.json that count as checks (they read and report, and don't change files by design). */
const CHECK_SCRIPT = /^(lint|test|tests|typecheck|type-check|check|format:check|prettier:check|tsc)$/;

/**
 * Classifies one command line.
 * @param cmd the command as the agent wrote it
 * @param root the project folder (file arguments of read commands must stay inside it)
 * @param instanceHosts hostnames of the project's instances (web requests naming them reach the instance)
 */
export function classifyCommand(cmd: string, root: string, instanceHosts: string[] = []): CommandVerdict {
    const line = String(cmd || '').trim();
    const w = words(line);
    const lower = w.map((x) => x.toLowerCase());
    const prefix = commandPrefix(line);
    const first = (lower[0] || '').replace(/\.(exe|cmd|ps1)$/, '');
    const rpf =
        first === 'rpf' || first === 'rpforge' || (first === 'npx' && /^(@quixomatic\/)?rpf/.test(lower[1] || ''));
    const rpfSub = first === 'npx' ? lower[2] : lower[1];

    if (rpf && rpfSub === 'push')
        return { kind: 'refused', prefix, reason: 'Pushes run from the push dialog (plan, review, then push)' };
    // Instance- or credential-reaching, anywhere in the line (a chained `&& rpf push` counts too).
    if (/\brpf(orge)?(\.exe)?\s+push\b/i.test(line) || runsRpfPush(line))
        return { kind: 'refused', prefix, reason: 'Pushes run from the push dialog (plan, review, then push)' };
    const instanceWords =
        /\b(rpf|rpforge)\s+(seed|init|pull|resolve|rename|auth|workspace\s+(push|pull|resolve|rename))\b|\bnow-sdk\b|\bsnc\b/i;
    if (instanceWords.test(line)) return { kind: 'instance', prefix, reason: 'This reaches or changes the instance' };
    if (/\.rpforge\b|credentials\.enc|RPFORGE_ENCRYPTION_KEY/i.test(line))
        return { kind: 'instance', prefix, reason: 'This reads rpf’s credentials' };
    const web = /\b(curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm|fetch)\b/i.test(line);
    const hosts = [...instanceHosts.map((h) => h.toLowerCase()), 'service-now.com', 'servicenow.com', 'service-now'];
    if (web && hosts.some((h) => h && line.toLowerCase().includes(h)))
        return { kind: 'instance', prefix, reason: 'This sends a request to the instance' };

    if (!META.test(line) && w.length > 0) {
        const insideRoot = (args: string[]) =>
            args
                .filter((a) => !a.startsWith('-'))
                .every((a) => {
                    const abs = isAbsolute(a) ? resolve(a) : resolve(root, a);
                    const rel = relative(root, abs);
                    return (
                        rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !/\.forge|\.git(\/|\\|$)/.test(rel)
                    );
                });
        const ok = (reason: string): CommandVerdict => ({ kind: 'read', prefix, reason });
        if (rpf && ['status', 'diff', 'check'].includes(rpfSub || '')) return ok('rpf reads the workspace');
        if (first === 'git' && ['status', 'diff', 'log', 'show'].includes(lower[1] || ''))
            return ok('git reads the repository');
        if (first === 'prettier' && lower.includes('--check')) return ok('Prettier checks without writing');
        if (['ls', 'dir', 'pwd', 'get-childitem', 'gci', 'get-location'].includes(first) && insideRoot(w.slice(1)))
            return ok('lists files');
        if (
            ['cat', 'type', 'get-content', 'gc', 'head', 'tail'].includes(first) &&
            w.length > 1 &&
            insideRoot(w.slice(1))
        )
            return ok('reads project files');
        const script =
            first === 'npm' && lower[1] === 'run'
                ? w[2]
                : first === 'bun' && lower[1] === 'run'
                  ? w[2]
                  : first === 'pnpm'
                    ? lower[1] === 'run'
                        ? w[2]
                        : w[1]
                    : '';
        if (script && CHECK_SCRIPT.test(script) && packageScripts(root).includes(script))
            return ok(`runs the project’s ${script} script`);
    }
    return { kind: 'command', prefix, reason: 'Not on the read-only list' };
}

/** The script names in the project's package.json ([] when there is none). */
function packageScripts(root: string): string[] {
    const f = join(root, 'package.json');
    if (!existsSync(f)) return [];
    try {
        return Object.keys(JSON.parse(readFileSync(f, 'utf8')).scripts || {});
    } catch {
        return [];
    }
}

/** Environment variables the agent's commands never see (credentials, keys, rpf and Forge settings). */
export function cleanEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
        if (typeof v !== 'string') continue;
        if (/^(RP_|RPF_|RPFORGE_|FORGE_)/i.test(k)) continue;
        if (
            /(_API_KEY|_TOKEN|_SECRET|_PASSWORD)$/i.test(k) ||
            /^(ANTHROPIC|OPENAI|GOOGLE_GENERATIVE|GEMINI|ZAI|ZHIPU)_/i.test(k)
        )
            continue;
        out[k] = v;
    }
    return out;
}
