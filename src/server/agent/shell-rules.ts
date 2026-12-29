import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { parsePowerShell, type PsNode } from './ps-parser.ts';
import { protectedKey, writeRefusal } from './sandbox.ts';

/**
 * The shell rules: a command line is read as the commands it runs (PowerShell's own parser on Windows, a small POSIX
 * reader elsewhere), and every command is judged on its own. The line's verdict is the strictest of them, so a line
 * runs without asking only when every command in it may. There are no text prefixes: "Allow for this chat" grants a
 * rule (file changes inside the project, the project's build tools, one named program on project files), never the
 * start of a line.
 *
 * Honest limit: a shell runs as the user. The rules narrow what runs without asking; they are not a sandbox, and
 * anything they can't read (a computed command, a value from outside) asks.
 */

/**
 * A rule a command falls under. The grantable ones follow the chat's mode (approval-policy.ts); the `never-*` ones
 * ask every time with Approve and Decline only; `refuse-*` never run.
 */
export type ShellRule =
    | 'read'
    | 'edit'
    | 'delete'
    | 'build'
    | 'outside-read'
    | 'machine'
    | 'local-web'
    | 'program'
    | 'never-instance'
    | 'never-credentials'
    | 'never-network'
    | 'never-outside-write'
    | 'never-process'
    | 'never-install'
    | 'never-unknown'
    | 'refuse-push'
    | 'refuse-debug-port';

/** One command's verdict. */
export interface Judgment {
    rule: ShellRule;
    /** What the card says ("Remove-Item deletes components/old.tsx"). */
    why: string;
    /** The grant "Allow for this chat" gives for grantable rules (`shell:edit`, `shell:program:magick`). */
    grant?: string;
}

/** A value an argument holds: known strings, some path inside the project, or unknown. */
export type Val = { kind: 'lit'; values: string[] } | { kind: 'inside' } | { kind: 'dyn' };

/** One argument: a parameter (`-Recurse`, `--force`), a value, or a parameter with its value (`-Path:x`). */
export interface Arg {
    param?: string;
    /** The parameter as written (`--check`), for flag checks. */
    raw?: string;
    val?: Val;
}

/** One command the line runs. */
export interface Cmd {
    /** The program or cmdlet as written ('' when computed). */
    name: string;
    args: Arg[];
    /** The name isn't a plain word (`& $x`, a script block, dot-sourcing). */
    dynamicName?: boolean;
}

/** A command line, read. */
export interface ShellModel {
    commands: Cmd[];
    /** Files the line redirects output into (`> x.txt`): known paths, or unknown. */
    writes: Val[];
    /** Constructs that never run without asking (a static .NET call, an environment write, a parse failure). */
    unknown: string[];
}

/** The shell a line is written for: its paths follow that shell's rules, not the host's. */
export type ShellDialect = 'powershell' | 'posix';

/** What the rules need to know about the project. */
export interface ShellEnv {
    root: string;
    /** The shell the line is written for (judgeLine sets it). Default: PowerShell on Windows, POSIX elsewhere. */
    shell?: ShellDialect;
    /** The OS whose path rules apply (default: this host's), so tests check every host's answers on any host. */
    platform?: NodeJS.Platform;
    /** Instance host names of the project (requests naming them reach the instance). */
    hosts: string[];
    /** Forge's and rpf's home (always a credential location). */
    home?: string;
    /** The agent browser's debugging port(s), refused like any DevTools endpoint. */
    debugPorts?: number[];
}

const SAFE_METHODS = new Set(
    [
        'replace',
        'trim',
        'trimstart',
        'trimend',
        'split',
        'tostring',
        'tolower',
        'toupper',
        'substring',
        'contains',
        'startswith',
        'endswith',
        'indexof',
        'lastindexof',
        'padleft',
        'padright',
        'join',
        'equals',
        'compareto',
        'gettype',
        'count',
        'length',
    ].map((x) => x.toLowerCase())
);

/** Automatic variables that hold plain values. */
const VALUE_VARS = new Set(['null', 'true', 'false', '_', 'psitem', 'lastexitcode', '?', 'matches', 'args', 'input']);

/**
 * Reads a PowerShell command line with PowerShell's parser.
 * @param source the line
 * @param root the project folder (the working directory)
 * @returns the model, or one whose `unknown` says why it couldn't be read
 */
export async function modelFromPowerShell(
    source: string,
    root: string,
    platform: NodeJS.Platform = process.platform
): Promise<ShellModel> {
    const p = await parsePowerShell(source);
    if (!p.ok) return { commands: [], writes: [], unknown: [p.error] };
    return modelFromPs(p.root, root, platform);
}

/**
 * The model of a parsed PowerShell tree: commands in source order, the values flowing through variables and loops,
 * redirections, and constructs that make the line unknown.
 * @param tree the parse tree's root
 * @param root the project folder
 * @param platform the OS whose path rules apply (default: this host's)
 */
export function modelFromPs(tree: PsNode, root: string, platform: NodeJS.Platform = process.platform): ShellModel {
    const m: ShellModel = { commands: [], writes: [], unknown: [] };
    const env: ShellEnv = { root, hosts: [], shell: 'powershell', platform };
    const vars = new Map<string, Val>();
    const at = (n: PsNode, i: number) => n.children[i];

    /** The value an expression holds. */
    const valOf = (n: PsNode | undefined): Val => {
        if (!n) return { kind: 'dyn' };
        switch (n.t) {
            case 'StringConstantExpressionAst':
                return { kind: 'lit', values: [n.v ?? ''] };
            case 'ConstantExpressionAst':
                return { kind: 'lit', values: [n.v ?? ''] };
            case 'ExpandableStringExpressionAst': {
                // "components/$c.tsx": each known value of each variable is put in (a loop variable gives one string
                // per value); a variable the gate can't place makes the whole string unknown.
                let texts = [n.v ?? ''];
                for (const c of n.children) {
                    if (c.t !== 'VariableExpressionAst') return { kind: 'dyn' };
                    const v = varVal(c);
                    if (v.kind !== 'lit')
                        return v.kind === 'inside' && n.children.length === 1 && n.v === `$${c.v}`
                            ? v
                            : { kind: 'dyn' };
                    const re = new RegExp(`\\$\\{?${escapeRe(c.v || '')}\\}?`, 'i');
                    texts = texts.flatMap((t) => v.values.map((x) => t.replace(re, () => x))).slice(0, 64);
                }
                return { kind: 'lit', values: texts };
            }
            case 'VariableExpressionAst':
                return varVal(n);
            case 'ArrayLiteralAst':
            case 'ArrayExpressionAst': {
                const parts = n.children.map(valOf);
                if (parts.every((x) => x.kind === 'lit'))
                    return { kind: 'lit', values: parts.flatMap((x) => (x as { values: string[] }).values) };
                return parts.some((x) => x.kind === 'dyn') ? { kind: 'dyn' } : { kind: 'inside' };
            }
            case 'ParenExpressionAst':
            case 'SubExpressionAst':
            case 'StatementBlockAst':
            case 'CommandExpressionAst':
                return n.children.length === 1 ? valOf(n.children[0]) : { kind: 'dyn' };
            case 'PipelineAst': {
                if (n.children.length === 1) return valOf(n.children[0]);
                return pipelineVal(n);
            }
            case 'CommandAst':
                return commandVal(n);
        }
        return { kind: 'dyn' };
    };

    /** A variable's value: known assignments, $HOME, plain automatic values; anything else unknown. */
    const varVal = (n: PsNode): Val => {
        const name = String(n.v || '').toLowerCase();
        if (vars.has(name)) return vars.get(name)!;
        if (name === 'home') return { kind: 'lit', values: [homedir()] };
        if (name === 'pwd') return { kind: 'lit', values: [root] };
        if (VALUE_VARS.has(name)) return { kind: 'dyn' };
        return { kind: 'dyn' };
    };

    /** A pipeline's output: the last command's. */
    const pipelineVal = (n: PsNode): Val => {
        const last = n.children.at(-1);
        return last?.t === 'CommandAst' ? commandVal(last) : { kind: 'dyn' };
    };

    /** A command's output as a value: path listings inside the project stay "inside"; the rest is unknown. */
    const commandVal = (n: PsNode): Val => {
        const c = readCommand(n, false);
        const name = canonical(c.name);
        if (['get-childitem', 'resolve-path', 'get-item', 'join-path'].includes(name)) {
            const paths = c.args.filter((a) => !a.param || a.val).map((a) => a.val);
            const known = paths.every((v) => v && v.kind !== 'dyn' && valInside(v, env));
            if (known)
                return name === 'join-path' && paths.every((v) => v?.kind === 'lit')
                    ? joined(paths)
                    : { kind: 'inside' };
        }
        return { kind: 'dyn' };
    };

    /** Join-Path of known parts. */
    const joined = (parts: (Val | undefined)[]): Val => {
        const strs = parts.map((v) => (v as { values: string[] }).values[0] || '');
        // Join-Path's own separator; place() reads `\` and `/` alike in a PowerShell path on every host.
        return { kind: 'lit', values: [(platform === 'win32' ? win32 : posix).join(...strs)] };
    };

    /** One command's name and arguments (does not record it). */
    const readCommand = (n: PsNode, record: boolean): Cmd => {
        const els = n.children.filter((c) => c.t !== 'FileRedirectionAst' && c.t !== 'MergingRedirectionAst');
        const first = els[0];
        const cmd: Cmd = { name: '', args: [] };
        if (n.v === 'Dot') cmd.dynamicName = true;
        if (first && first.t === 'StringConstantExpressionAst') cmd.name = first.v || '';
        else {
            cmd.dynamicName = true;
            if (record) m.unknown.push('a computed command');
        }
        for (const e of els.slice(1)) {
            if (e.t === 'CommandParameterAst') {
                const attached = e.children[0];
                cmd.args.push({ param: (e.v || '').toLowerCase(), ...(attached ? { val: valOf(attached) } : {}) });
            } else cmd.args.push({ val: valOf(e) });
        }
        return cmd;
    };

    /** Walks the tree in source order. */
    const walk = (n: PsNode): void => {
        switch (n.t) {
            case 'AssignmentStatementAst': {
                const left = at(n, 0);
                const right = n.children.slice(1);
                right.forEach(walk);
                if (left?.t === 'VariableExpressionAst' && !String(left.v || '').includes(':')) {
                    vars.set(String(left.v).toLowerCase(), right.length === 1 ? valOf(right[0]) : { kind: 'dyn' });
                } else if (left?.t === 'VariableExpressionAst') m.unknown.push(`a write to $${left.v}`);
                else if (left) {
                    // A property or index write ($x.Path = …) is plain data unless it reaches outside.
                    walk(left);
                }
                return;
            }
            case 'ForEachStatementAst': {
                // foreach ($c in <values>) { … }: the loop variable takes each value.
                const variable = n.children.find((c) => c.t === 'VariableExpressionAst');
                const rest = n.children.filter((c) => c !== variable);
                const list = rest[0];
                if (list) walk(list);
                if (variable) vars.set(String(variable.v).toLowerCase(), valOf(list));
                rest.slice(1).forEach(walk);
                return;
            }
            case 'CommandAst': {
                m.commands.push(readCommand(n, true));
                n.children.forEach(walk);
                return;
            }
            case 'FileRedirectionAst': {
                const target = n.children[0];
                if (target?.t === 'VariableExpressionAst' && String(target.v).toLowerCase() === 'null') return;
                m.writes.push(valOf(target));
                return;
            }
            case 'InvokeMemberExpressionAst': {
                const name = String(n.v || '').toLowerCase();
                if (n.x === 'static') m.unknown.push(`a .NET call (${n.v})`);
                else if (!SAFE_METHODS.has(name)) m.unknown.push(`a method call (.${n.v}())`);
                n.children.forEach(walk);
                return;
            }
            case 'MemberExpressionAst':
                if (n.x === 'static') m.unknown.push(`a .NET member (${n.v})`);
                n.children.forEach(walk);
                return;
            case 'FunctionDefinitionAst':
            case 'TrapStatementAst':
            case 'DataStatementAst':
            case 'ConfigurationDefinitionAst':
            case 'DynamicKeywordStatementAst':
            case 'UsingStatementAst':
                m.unknown.push('a script definition');
                return;
        }
        n.children.forEach(walk);
    };
    walk(tree);
    return m;
}

/** Escapes a string for a regular expression. */
function escapeRe(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Reads a POSIX shell line: commands split at `;`, `&&`, `||`, `|` and newlines, quotes kept, redirections taken out.
 * Substitutions (`$(…)`, backticks, `<(…)`), control keywords and functions make the line unknown; a word with a
 * variable is an unknown value.
 * @param line the command line
 */
export function modelFromPosix(line: string): ShellModel {
    const m: ShellModel = { commands: [], writes: [], unknown: [] };
    if (/\$\(|`|<\(|>\(/.test(line)) m.unknown.push('a command substitution');
    const words: { text: string; dyn: boolean; op?: string }[] = [];
    let i = 0;
    while (i < line.length) {
        const ch = line[i]!;
        if (ch === ' ' || ch === '\t') {
            i++;
            continue;
        }
        const two = line.slice(i, i + 2);
        if (['&&', '||', '>>', '2>', '&>'].includes(two)) {
            if (two === '2>' && line[i + 2] === '&') {
                i += 4;
                continue;
            }
            words.push({ text: two, dyn: false, op: two === '&&' || two === '||' ? 'sep' : 'redir' });
            i += 2;
            continue;
        }
        if (';|&\n\r'.includes(ch)) {
            words.push({ text: ch, dyn: false, op: 'sep' });
            i++;
            continue;
        }
        if (ch === '>' || ch === '<') {
            words.push({ text: ch, dyn: false, op: ch === '>' ? 'redir' : 'in' });
            i++;
            continue;
        }
        let text = '';
        let dyn = false;
        while (i < line.length && !' \t;|&\n\r<>'.includes(line[i]!)) {
            const c = line[i]!;
            if (c === "'") {
                const end = line.indexOf("'", i + 1);
                text += line.slice(i + 1, end < 0 ? line.length : end);
                i = end < 0 ? line.length : end + 1;
            } else if (c === '"') {
                const end = line.indexOf('"', i + 1);
                const inner = line.slice(i + 1, end < 0 ? line.length : end);
                if (/\$/.test(inner)) dyn = true;
                text += inner;
                i = end < 0 ? line.length : end + 1;
            } else if (c === '\\' && i + 1 < line.length) {
                text += line[i + 1];
                i += 2;
            } else {
                if (c === '$') dyn = true;
                text += c;
                i++;
            }
        }
        words.push({ text, dyn });
    }
    let cur: Cmd | null = null;
    for (let k = 0; k < words.length; k++) {
        const w = words[k]!;
        if (w.op === 'sep') {
            cur = null;
            continue;
        }
        if (w.op === 'redir' || w.op === 'in') {
            const target = words[k + 1];
            k++;
            if (!target || target.op) {
                m.unknown.push('a redirection');
                continue;
            }
            if (w.op === 'redir' && target.text !== '/dev/null')
                m.writes.push(target.dyn ? { kind: 'dyn' } : { kind: 'lit', values: [target.text] });
            if (w.op === 'in' && cur)
                cur.args.push({ val: target.dyn ? { kind: 'dyn' } : { kind: 'lit', values: [target.text] } });
            continue;
        }
        if (!cur) {
            // `FOO=bar cmd`: the assignment is the command's environment.
            if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w.text) && !w.dyn) continue;
            if (/^(if|then|else|elif|fi|for|while|until|do|done|case|esac|function|select|\{|\}|\(|\))$/.test(w.text)) {
                m.unknown.push(`the shell keyword "${w.text}"`);
                continue;
            }
            cur = { name: w.dyn ? '' : w.text, args: [], ...(w.dyn ? { dynamicName: true } : {}) };
            if (w.dyn) m.unknown.push('a computed command');
            m.commands.push(cur);
            continue;
        }
        if (/^--?[A-Za-z]/.test(w.text) && !w.dyn) {
            const eq = w.text.indexOf('=');
            if (eq > 0)
                cur.args.push({
                    param: w.text.slice(0, eq).replace(/^-+/, '').toLowerCase(),
                    val: { kind: 'lit', values: [w.text.slice(eq + 1)] },
                });
            else cur.args.push({ param: w.text.replace(/^-+/, '').toLowerCase(), raw: w.text.toLowerCase() });
        } else cur.args.push({ val: w.dyn ? { kind: 'dyn' } : { kind: 'lit', values: [w.text] } });
    }
    return m;
}

/** Cmdlet aliases and POSIX names to the names the tables use. */
const ALIASES: Record<string, string> = {
    gc: 'get-content',
    cat: 'get-content',
    type: 'get-content',
    gci: 'get-childitem',
    ls: 'get-childitem',
    dir: 'get-childitem',
    sls: 'select-string',
    gi: 'get-item',
    rvpa: 'resolve-path',
    sc: 'set-content',
    ac: 'add-content',
    ni: 'new-item',
    md: 'new-item',
    mkdir: 'new-item',
    cp: 'copy-item',
    copy: 'copy-item',
    cpi: 'copy-item',
    mv: 'move-item',
    move: 'move-item',
    mi: 'move-item',
    ren: 'rename-item',
    rni: 'rename-item',
    rm: 'remove-item',
    del: 'remove-item',
    erase: 'remove-item',
    rd: 'remove-item',
    rmdir: 'remove-item',
    ri: 'remove-item',
    clc: 'clear-content',
    iwr: 'invoke-webrequest',
    irm: 'invoke-restmethod',
    wget: 'invoke-webrequest',
    curl: 'curl',
    iex: 'invoke-expression',
    icm: 'invoke-command',
    saps: 'start-process',
    start: 'start-process',
    gps: 'get-process',
    ps: 'get-process',
    spps: 'stop-process',
    kill: 'stop-process',
    gcim: 'get-ciminstance',
    gwmi: 'get-ciminstance',
    'get-wmiobject': 'get-ciminstance',
    gsv: 'get-service',
    echo: 'write-output',
    write: 'write-output',
    sleep: 'start-sleep',
    select: 'select-object',
    where: 'where-object',
    '?': 'where-object',
    foreach: 'foreach-object',
    '%': 'foreach-object',
    sort: 'sort-object',
    measure: 'measure-object',
    ft: 'format-table',
    fl: 'format-list',
    gm: 'get-member',
    tee: 'tee-object',
    pwd: 'get-location',
    gl: 'get-location',
    cd: 'set-location',
    sl: 'set-location',
    chdir: 'set-location',
    touch: 'new-item',
};

/**
 * A command's name as the tables use it: lower case, no folder, no `.exe` / `.cmd` / `.ps1`, aliases resolved.
 * @param name the name as written
 */
export function canonical(name: string): string {
    const base = String(name || '')
        .toLowerCase()
        .replace(/^.*[\\/]/, '')
        .replace(/\.(exe|cmd|bat|ps1)$/, '');
    return ALIASES[base] || base;
}

/** Commands that only pass, filter or format what they're given, or compute values. */
const PLUMBING = new Set([
    'select-object',
    'where-object',
    'foreach-object',
    'sort-object',
    'group-object',
    'measure-object',
    'format-table',
    'format-list',
    'format-wide',
    'out-null',
    'out-string',
    'out-host',
    'write-output',
    'write-host',
    'write-verbose',
    'write-warning',
    'get-member',
    'get-date',
    'get-command',
    'get-help',
    'start-sleep',
    'convertto-json',
    'convertfrom-json',
    'convertto-csv',
    'convertfrom-csv',
    'compare-object',
    'get-location',
    'printf',
    'true',
    'false',
    'which',
    'basename',
    'dirname',
    'wc',
    'uniq',
    'cut',
    'tr',
    'jq',
    'split-path',
    'test-path',
    'join-path',
    'new-object',
]);

/** Commands that read the paths they're given. */
const READERS = new Set([
    'get-content',
    'get-childitem',
    'get-item',
    'resolve-path',
    'get-filehash',
    'select-string',
    'import-csv',
    'head',
    'tail',
    'less',
    'more',
    'grep',
    'egrep',
    'rg',
    'find',
    'stat',
    'file',
    'du',
    'diff',
    'realpath',
    'tree',
    'sort',
]);

/** Commands that write (or create) the paths they're given. */
const WRITERS = new Set(['set-content', 'add-content', 'out-file', 'new-item', 'tee-object', 'export-csv']);
/** Commands that copy or move: every path is checked as written. */
const MOVERS = new Set(['copy-item', 'move-item', 'rename-item']);
/** Commands that delete the paths they're given. */
const DELETERS = new Set(['remove-item', 'clear-content', 'unlink', 'shred']);

/** Parameters whose values are never paths (patterns, contents, counts, item types). */
const NON_PATH_PARAMS = new Set([
    'value',
    'encoding',
    'filter',
    'include',
    'exclude',
    'itemtype',
    'type',
    'pattern',
    'first',
    'last',
    'skip',
    'depth',
    'totalcount',
    'tail',
    'head',
    'delimiter',
    'property',
    'inputobject',
    'context',
    'readcount',
    'erroraction',
    'ea',
    'warningaction',
    'newname',
    'name',
    'n',
    'e',
    'm',
    'max-count',
    'expand',
    'expandproperty',
    'object',
]);

/** Programs that reach the network on their own. */
const NETWORK = new Set([
    'invoke-webrequest',
    'invoke-restmethod',
    'curl',
    'wget2',
    'ssh',
    'scp',
    'sftp',
    'ftp',
    'nc',
    'ncat',
    'telnet',
    'rsync',
    'start-bitstransfer',
    'test-netconnection',
    'send-mailmessage',
]);

/** Programs that look at other programs on this machine. */
const MACHINE = new Set([
    'get-process',
    'get-ciminstance',
    'get-nettcpconnection',
    'get-netudpendpoint',
    'netstat',
    'tasklist',
    'get-service',
    'lsof',
    'ss',
    'top',
    'htop',
    'pgrep',
    'wmic',
]);

/** Programs that stop or change other programs. */
const PROCESS = new Set([
    'stop-process',
    'taskkill',
    'pkill',
    'killall',
    'stop-service',
    'restart-service',
    'start-service',
    'set-service',
    'shutdown',
    'restart-computer',
    'stop-computer',
]);

/** Commands that run arbitrary code, change the machine or the session, or hide what runs. */
const OPAQUE = new Set([
    'invoke-expression',
    'invoke-command',
    'start-process',
    'add-type',
    'set-executionpolicy',
    'set-itemproperty',
    'new-itemproperty',
    'remove-itemproperty',
    'set-variable',
    'new-alias',
    'set-alias',
    'import-module',
    'install-module',
    'register-scheduledtask',
    'schtasks',
    'reg',
    'setx',
    'sudo',
    'su',
    'runas',
    'eval',
    'exec',
    'source',
    'xargs',
    'cmd',
    'powershell',
    'pwsh',
    'bash',
    'sh',
    'zsh',
    'wsl',
    'env',
    'nohup',
    'crontab',
    'chmod',
    'chown',
    'icacls',
    'takeown',
    'git-credential',
]);

/** rpf subcommands that only read the workspace or print help. */
const RPF_READS = new Set(['status', 'diff', 'check', 'help', 'version', 'doctor', 'docs']);
/** rpf subcommands that work in the project locally. */
const RPF_LOCAL = new Set(['dev', 'build', 'format', 'lint', 'scaffold', 'types']);
/** git subcommands that only read the repository. */
const GIT_READS = new Set([
    'status',
    'diff',
    'log',
    'show',
    'rev-parse',
    'ls-files',
    'blame',
    'describe',
    'shortlog',
    'grep',
    'cat-file',
    'ls-tree',
    'reflog',
]);
/** git subcommands that change the working tree or the repository locally. */
const GIT_LOCAL = new Set([
    'add',
    'commit',
    'stash',
    'switch',
    'checkout',
    'restore',
    'branch',
    'tag',
    'mv',
    'apply',
    'init',
    'cherry-pick',
    'revert',
    'merge',
]);
/** git subcommands that can throw local work away. */
const GIT_DESTRUCTIVE = new Set(['reset', 'clean', 'rebase', 'rm', 'gc', 'prune', 'filter-branch', 'worktree']);
/** Script names that count as checks (they read and report). */
const CHECK_SCRIPT = /^(lint|test|tests|typecheck|type-check|check|format:check|prettier:check|tsc)$/;
/** Script names that reach beyond the project (publishing, deploying, installing, pushing, seeding an instance). */
const OUTWARD_SCRIPT = /publish|deploy|release|push|install|seed|upload|login|auth/i;
/** Build tools that work on the project's files. */
const BUILD_TOOLS = new Set(['tsc', 'eslint', 'vite', 'vitest', 'jest', 'tsx', 'biome', 'oxlint', 'esbuild', 'rollup']);

/** Paths that hold credentials or keys, wherever they are. */
const CREDENTIAL_PATH =
    /(^|[\\/])(\.rpforge|\.rpf|\.claude|\.ssh|\.aws|\.azure|\.gnupg|\.docker|\.kube|\.config[\\/]gh|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(\.[\w-]+)?|\.env(\.[\w.-]+)?|id_rsa|id_ed25519|id_ecdsa)([\\/]|$)/i;

/** Hosts that are this machine. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

/** Where a path lands, for the rules: a place they can judge, or one they can't place for sure. */
export type Place = 'inside' | 'protected' | 'credentials' | 'outside' | 'unknown';

/**
 * A path as written, made absolute by the rules of the shell it was written for and the OS it runs on.
 *
 * PowerShell reads `\` and `/` alike as separators on every OS (pwsh on Linux and macOS too), so a PowerShell path
 * is read with both even where the host's own rules wouldn't (on Linux `.git\config` would otherwise be one file of
 * that name in the project, not a file in `.git/`). A POSIX shell on Linux or macOS keeps `\` in a name while
 * Windows would read it as a separator, so such a path can't be placed for sure. A Windows drive path (`C:\x`) names
 * no place on a host without drives: it is outside the project. A drive-relative one (`C:x`) can't be placed anywhere.
 * @param p the path as written
 * @param env the project, the line's shell and the OS
 * @returns the absolute path with the OS's path module, or where it is when it has no absolute form here
 */
function locate(p: string, env: ShellEnv): { abs: string; path: typeof win32 } | { at: 'outside' | 'unknown' } {
    const win = (env.platform ?? process.platform) === 'win32';
    const shell = env.shell ?? (win ? 'powershell' : 'posix');
    const path = win ? win32 : posix;
    let s = p.trim();
    if (shell === 'powershell' && !win) s = s.replace(/\\/g, '/');
    if (shell === 'posix' && !win && s.includes('\\')) return { at: 'unknown' };
    s = s.replace(/^~(?=$|[\\/])/, homedir()).replace(/^\$HOME(?=$|[\\/])/i, homedir());
    // `C:x` is relative to that drive's own current folder, which the rules don't know on any host.
    if (/^[a-z]:(?![\\/])/i.test(s)) return { at: 'unknown' };
    if (!win && /^[a-z]:/i.test(s)) return { at: 'outside' };
    return { abs: path.isAbsolute(s) ? path.resolve(s) : path.resolve(env.root, s), path };
}

/**
 * Where a path is: inside the project (and writable there), protected inside it, a credential location, outside, or
 * a place the rules can't be sure of. Protected and credential paths are matched in any spelling Windows accepts
 * for them (case, trailing dots and spaces, `:stream`); a part with an 8.3 short name (`FORGE~1.JSO`) could be
 * another spelling of any of them, so it can't be placed.
 * @param p the path as written
 * @param env the project, the line's shell and the OS
 */
function place(p: string, env: ShellEnv): Place {
    if (p.split(/[\\/]/).some((seg) => /~\d/.test(seg))) return 'unknown';
    const loc = locate(p, env);
    if (CREDENTIAL_PATH.test(protectedKey(p))) return 'credentials';
    if ('at' in loc) return loc.at;
    const { abs, path } = loc;
    if (CREDENTIAL_PATH.test(protectedKey(abs))) return 'credentials';
    if (env.home) {
        const h = path.relative(path.resolve(env.home), abs);
        if (h === '' || (!h.startsWith('..') && !path.isAbsolute(h))) return 'credentials';
    }
    const rel = path.relative(env.root, abs);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
        if (rel === '') return 'protected';
        return writeRefusal(rel.replace(/\\/g, '/')) ? 'protected' : 'inside';
    }
    return 'outside';
}

/**
 * Whether a value names only places inside the project (protected ones included; credential files and paths that
 * can't be placed are not).
 * @param v the value
 * @param env the project, the line's shell and the OS
 */
function valInside(v: Val, env: ShellEnv): boolean {
    if (v.kind === 'inside') return true;
    if (v.kind === 'dyn') return false;
    return v.values.every((p) => {
        const at = place(p, env);
        return at === 'inside' || at === 'protected';
    });
}

/** Whether a word reads as a path (a separator, a leading dot or tilde, a drive, or a file extension). */
function pathLike(s: string): boolean {
    return /[\\/]/.test(s) || /^[.~]/.test(s) || /^[A-Za-z]:/.test(s) || /\.[A-Za-z0-9]{1,8}$/.test(s);
}

/** A URL or host:port in a word. */
function urlOf(s: string): URL | null {
    const t = /^[a-z][a-z0-9+.-]*:\/\//i.test(s)
        ? s
        : /^(localhost|\d+\.\d+\.\d+\.\d+|\[[0-9a-f:]+\])(:\d+)?(\/|$)/i.test(s)
          ? `http://${s}`
          : '';
    if (!t) return null;
    try {
        return new URL(t);
    } catch {
        return null;
    }
}

/** The values of a command's path arguments (the ones that are not values of non-path parameters). */
function pathArgs(c: Cmd, all: boolean): Val[] {
    const out: Val[] = [];
    for (let i = 0; i < c.args.length; i++) {
        const a = c.args[i]!;
        if (a.param !== undefined) {
            if (a.val) {
                if (!NON_PATH_PARAMS.has(a.param)) out.push(a.val);
                continue;
            }
            // A non-path parameter's value is the next argument.
            if (NON_PATH_PARAMS.has(a.param) && c.args[i + 1] && c.args[i + 1]!.param === undefined) i++;
            continue;
        }
        if (!a.val) continue;
        if (all || a.val.kind !== 'lit' || a.val.values.some(pathLike)) out.push(a.val);
    }
    return out;
}

/** The plain words of a command's arguments (unknown values left out). */
function words(c: Cmd): string[] {
    return c.args.flatMap((a) => [
        ...(a.param !== undefined ? [a.raw ?? `-${a.param}`] : []),
        ...(a.val?.kind === 'lit' ? a.val.values : []),
    ]);
}

/**
 * Judges the paths a command reads.
 * @returns a judgment when one of them isn't a plain project read, else null
 */
function judgeReads(name: string, vals: Val[], env: ShellEnv): Judgment | null {
    for (const v of vals) {
        if (v.kind === 'inside') continue;
        if (v.kind === 'dyn') return { rule: 'never-unknown', why: `${name} reads a path the gate can't place` };
        for (const p of v.values) {
            const at = place(p, env);
            if (at === 'credentials')
                return { rule: 'never-credentials', why: `${name} reads ${p}, where credentials are kept` };
            if (at === 'unknown')
                return { rule: 'never-unknown', why: `${name} reads ${p}, a path the gate can't place for sure` };
            if (at === 'outside')
                return {
                    rule: 'outside-read',
                    why: `${name} reads ${p}, outside this project`,
                    grant: 'shell:outside-read',
                };
        }
    }
    return null;
}

/**
 * Judges the paths a command writes or deletes.
 * @param verb 'writes' or 'deletes'
 * @returns the judgment (edit / delete inside the project, or never)
 */
function judgeWrites(name: string, vals: Val[], env: ShellEnv, verb: 'writes' | 'deletes'): Judgment {
    for (const v of vals) {
        if (v.kind === 'inside') continue;
        if (v.kind === 'dyn') return { rule: 'never-unknown', why: `${name} ${verb} a path the gate can't place` };
        for (const p of v.values) {
            const at = place(p, env);
            if (at === 'credentials')
                return { rule: 'never-credentials', why: `${name} ${verb} ${p}, where credentials are kept` };
            if (at === 'unknown')
                return { rule: 'never-unknown', why: `${name} ${verb} ${p}, a path the gate can't place for sure` };
            if (at === 'protected')
                return {
                    rule: 'never-outside-write',
                    why: `${name} ${verb} ${p || 'the project folder itself'}, which the agent doesn't change`,
                };
            if (at === 'outside')
                return { rule: 'never-outside-write', why: `${name} ${verb} ${p}, outside this project` };
        }
    }
    const shown = vals
        .flatMap((v) => (v.kind === 'lit' ? v.values : []))
        .slice(0, 3)
        .join(', ');
    return verb === 'deletes'
        ? { rule: 'delete', why: `${name} deletes ${shown || 'files'} inside this project`, grant: 'shell:delete' }
        : { rule: 'edit', why: `${name} changes ${shown || 'files'} inside this project`, grant: 'shell:edit' };
}

/**
 * Whether a build tool's words make it a check that only reads and reports, like the project's lint and typecheck
 * scripts: `tsc --noEmit` (no build mode, no watch, no build info) and `eslint` without fixes, caches or an output
 * file. Anything else of theirs is build work.
 * @param bin the tool's canonical name
 * @param lw the command's words, lower case
 */
function checkOnly(bin: string, lw: string[]): boolean {
    if (bin === 'tsc')
        return (
            lw.includes('--noemit') &&
            !lw.some((x) => ['-b', '--build', '-w', '--watch', '--incremental', '-i', '--tsbuildinfofile'].includes(x))
        );
    if (bin === 'eslint')
        return !lw.some((x) => x.startsWith('--fix') || x.startsWith('--cache') || x === '-o' || x === '--output-file');
    return false;
}

/** The scripts of the project's package.json ([] when there is none). */
function packageScripts(root: string): Record<string, string> {
    const f = join(root, 'package.json');
    if (!existsSync(f)) return {};
    try {
        return JSON.parse(readFileSync(f, 'utf8')).scripts || {};
    } catch {
        return {};
    }
}

/**
 * Judges one command.
 * @param c the command
 * @param env the project
 */
export function judgeCommand(c: Cmd, env: ShellEnv): Judgment {
    if (c.dynamicName || !c.name) return { rule: 'never-unknown', why: 'The command to run is computed' };
    const name = canonical(c.name);
    const w = words(c);
    const lw = w.map((x) => x.toLowerCase());
    const sub =
        (
            c.args.find((a) => a.param === undefined && a.val?.kind === 'lit')?.val as { values: string[] } | undefined
        )?.values[0]?.toLowerCase() || '';
    const display = c.name;

    // Help and version of anything only print.
    if (lw.length === 1 && ['--version', '-v', '-version', '--help', '-h', '-?', 'version', 'help'].includes(lw[0]!))
        return { rule: 'read', why: `${display} prints its help or version` };

    if (
        OPAQUE.has(name) ||
        lw.some((x) => x === '-encodedcommand' || x === '-enc' || (x === '-e' && name === 'node') || x === '--eval')
    )
        return { rule: 'never-unknown', why: `${display} runs code the gate can't read` };
    if (PROCESS.has(name)) return { rule: 'never-process', why: `${display} stops or changes other programs` };
    if (MACHINE.has(name))
        return {
            rule: 'machine',
            why: `${display} looks at other programs on this machine (their command lines can hold tokens)`,
            grant: 'shell:machine',
        };

    // Requests: this machine (never the browser's debugging port), the instance, or the internet.
    if (NETWORK.has(name)) {
        const urls = w.map(urlOf).filter((u): u is URL => !!u);
        if (!urls.length) return { rule: 'never-network', why: `${display} reaches the network` };
        for (const u of urls) {
            const host = u.hostname.toLowerCase();
            if (LOCAL_HOSTS.has(host) || host === '[::1]') {
                const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
                if (
                    /^\/json(\/|$)|devtools/i.test(u.pathname) ||
                    [9222, 9229].includes(port) ||
                    (env.debugPorts || []).includes(port)
                )
                    return {
                        rule: 'refuse-debug-port',
                        why: "A browser's debugging port isn't for the agent: drive the agent browser with the dev_* tools",
                    };
                continue;
            }
            if (
                [...env.hosts.map((h) => h.toLowerCase()), 'service-now.com', 'servicenow.com'].some(
                    (h) => h && (host === h || host.endsWith(`.${h}`))
                )
            )
                return { rule: 'never-instance', why: `${display} sends a request to the instance (${host})` };
            return { rule: 'never-network', why: `${display} sends a request to ${host}` };
        }
        return {
            rule: 'local-web',
            why: `${display} sends a request to this machine (${urls[0]!.host})`,
            grant: 'shell:local-web',
        };
    }

    // rpf, now-sdk and snc.
    if (name === 'rpf' || name === 'rpforge' || (name === 'npx' && /^(@quixomatic\/)?rpf/.test(sub))) {
        const rest =
            name === 'npx' ? lw.filter((x) => !x.startsWith('-')).slice(1) : lw.filter((x) => !x.startsWith('-'));
        const s = rest[0] || '';
        if (s === 'push' || lw.includes('push'))
            return { rule: 'refuse-push', why: 'Pushes run from the push dialog (plan, review, then push)' };
        if (!s || RPF_READS.has(s) || lw.includes('--help')) return { rule: 'read', why: 'rpf reads the workspace' };
        if (['auth', 'profiles', 'profile', 'login', 'logout'].includes(s))
            return { rule: 'never-credentials', why: 'rpf changes or reads sign-ins and profiles' };
        if (RPF_LOCAL.has(s)) return { rule: 'build', why: `rpf ${s} works in this project`, grant: 'shell:build' };
        return { rule: 'never-instance', why: `rpf ${s} reaches or changes the instance` };
    }
    if (name === 'now-sdk' || name === 'snc')
        return { rule: 'never-instance', why: `${display} reaches or changes the instance` };

    if (name === 'git') {
        // The subcommand: the first word that isn't an option or the value of -C / -c.
        let s = '';
        for (let i = 0; i < lw.length; i++) {
            if (lw[i] === '-c' || lw[i] === '--git-dir' || lw[i] === '--work-tree') {
                if (lw[i] === '--git-dir' || lw[i] === '--work-tree')
                    return { rule: 'never-unknown', why: 'git works on another repository' };
                i++;
                continue;
            }
            if (!lw[i]!.startsWith('-')) {
                s = lw[i]!;
                break;
            }
        }
        // `git -C <folder>` works on that folder: it must be inside the project.
        const cAt = c.args.findIndex((a) => a.param === 'c');
        const cDir = cAt >= 0 ? c.args[cAt]!.val || c.args[cAt + 1]?.val : undefined;
        if (cDir && !valInside(cDir, env))
            return { rule: 'never-unknown', why: 'git works on a repository outside this project' };
        if (['push', 'pull', 'fetch', 'clone', 'remote', 'submodule', 'ls-remote', 'send-email'].includes(s))
            return { rule: 'never-network', why: `git ${s} reaches another repository` };
        if (s === 'config' || s === 'credential')
            return { rule: 'never-credentials', why: `git ${s} reads or changes git settings` };
        if (GIT_READS.has(s) || !s) return { rule: 'read', why: 'git reads the repository' };
        if (GIT_DESTRUCTIVE.has(s))
            return { rule: 'delete', why: `git ${s} can throw away local work`, grant: 'shell:delete' };
        if (GIT_LOCAL.has(s)) return { rule: 'edit', why: `git ${s} changes the repository`, grant: 'shell:edit' };
        return { rule: 'never-unknown', why: `git ${s} isn't one the gate knows` };
    }

    // Package managers: the project's own scripts are build work; installs reach the network.
    if (['npm', 'pnpm', 'yarn', 'bun'].includes(name)) {
        const scripts = packageScripts(env.root);
        const script = ['run', 'run-script'].includes(sub)
            ? String((c.args.filter((a) => a.param === undefined)[1]?.val as any)?.values?.[0] || '')
            : sub;
        if (['--version', '-v'].includes(sub)) return { rule: 'read', why: `${display} prints its version` };
        if (['ls', 'list', 'outdated', 'why', 'view', 'info', 'config'].includes(sub) && sub !== 'config')
            return { rule: 'read', why: `${display} ${sub} reads package information` };
        if (script && script in scripts) {
            // What a script does outranks its name: a `test` script that publishes still asks every time.
            if (OUTWARD_SCRIPT.test(script) || OUTWARD_SCRIPT.test(scripts[script] || ''))
                return { rule: 'never-install', why: `the ${script} script reaches beyond this project` };
            // Checks (lint, test, typecheck) read and report: they run in every mode. Any other project script runs
            // the project's code, so it asks once per chat in Workspace mode.
            if (CHECK_SCRIPT.test(script)) return { rule: 'read', why: `runs the project’s ${script} script` };
            return { rule: 'build', why: `runs the project’s ${script} script`, grant: 'shell:build' };
        }
        if (['test', 'start'].includes(sub)) return { rule: 'build', why: `${display} ${sub}`, grant: 'shell:build' };
        return {
            rule: 'never-install',
            why: `${display} ${sub || ''} installs, publishes or runs packages from the network`.replace(/\s+/g, ' '),
        };
    }
    if (name === 'npx' || name === 'pnpx' || name === 'bunx') {
        const bin = sub.replace(/@.*$/, '');
        if (
            bin &&
            existsSync(join(env.root, 'node_modules', '.bin', bin)) &&
            !lw.includes('-y') &&
            !lw.includes('--yes')
        )
            return checkOnly(bin, lw)
                ? { rule: 'read', why: `runs the project’s ${bin} as a check` }
                : { rule: 'build', why: `runs the project’s ${bin}`, grant: 'shell:build' };
        return { rule: 'never-install', why: `${display} may download and run a package` };
    }
    if (name === 'prettier') {
        if (lw.includes('--check') || lw.includes('-c') || lw.includes('--list-different'))
            return { rule: 'read', why: 'Prettier checks without writing' };
        return judgeWrites('prettier', pathArgs(c, true), env, 'writes');
    }
    if (BUILD_TOOLS.has(name) || name === 'node' || name === 'deno') {
        const paths = pathArgs(c, false);
        const outside = paths.some((v) => !valInside(v, env));
        if (outside) return { rule: 'never-unknown', why: `${display} runs a file outside this project` };
        if (checkOnly(name, lw)) return { rule: 'read', why: `${display} checks this project without writing` };
        return { rule: 'build', why: `${display} runs inside this project`, grant: 'shell:build' };
    }

    // Plain commands on paths.
    // Plumbing never opens a file by itself (Select-String and the readers are judged below).
    if (PLUMBING.has(name)) return { rule: 'read', why: `${display} only formats, filters or computes` };
    if (name === 'set-location' || name === 'push-location' || name === 'pushd' || name === 'popd') {
        const r = judgeReads(display, pathArgs(c, true), env);
        return r || { rule: 'read', why: `${display} changes folder inside this project` };
    }
    if (READERS.has(name)) {
        if (name === 'find' && lw.some((x) => ['-delete', '-exec', '-execdir', '-ok', '-fprint'].includes(x)))
            return { rule: 'never-unknown', why: 'find runs or deletes on what it finds' };
        const r = judgeReads(
            display,
            pathArgs(c, ['get-content', 'get-childitem', 'get-item', 'resolve-path', 'get-filehash'].includes(name)),
            env
        );
        return r || { rule: 'read', why: `${display} reads files inside this project` };
    }
    if (WRITERS.has(name)) return judgeWrites(display, pathArgs(c, true), env, 'writes');
    if (MOVERS.has(name)) return judgeWrites(display, pathArgs(c, true), env, 'writes');
    if (DELETERS.has(name)) return judgeWrites(display, pathArgs(c, true), env, 'deletes');
    if (name === 'sed' && lw.some((x) => x === '-i' || x.startsWith('-i')))
        return judgeWrites('sed -i', pathArgs(c, false), env, 'writes');

    // A script or program named by path: it must be inside the project, and it is allowed by its path.
    if (/[\\/]/.test(c.name)) {
        const at = place(c.name, env);
        const loc = locate(c.name, env);
        if (at === 'outside' || at === 'credentials' || at === 'unknown' || 'at' in loc)
            return { rule: 'never-unknown', why: `${display} runs a program outside this project` };
        const rel = loc.path.relative(env.root, loc.abs).replace(/\\/g, '/');
        return {
            rule: 'program',
            why: `${display} runs a script or program of this project`,
            grant: `shell:program:${rel}`,
        };
    }
    // Any other program: allowed for the chat by name, when everything it's given is inside the project.
    const paths = pathArgs(c, false);
    if (paths.some((v) => v.kind === 'dyn'))
        return { rule: 'never-unknown', why: `${display} is given a value the gate can't place` };
    const r = judgeReads(display, paths, env);
    if (r && r.rule !== 'outside-read') return r;
    if (r) return { rule: 'never-unknown', why: `${display} is given ${r.why.replace(/^.* reads /, '')}` };
    return { rule: 'program', why: `${display} isn't a program the gate knows`, grant: `shell:program:${name}` };
}

/**
 * Judges a whole model: every command, every redirection, and the constructs that make it unknown.
 * @param m the model
 * @param env the project
 * @returns one judgment per command and write (the caller takes the strictest)
 */
export function judgeModel(m: ShellModel, env: ShellEnv): Judgment[] {
    const out: Judgment[] = m.unknown.map((u) => ({ rule: 'never-unknown' as const, why: `The line has ${u}` }));
    // A folder change before other commands moves what their relative paths mean: the line can't be placed.
    const moves = m.commands.findIndex((c) =>
        ['set-location', 'push-location', 'pushd', 'popd'].includes(canonical(c.name))
    );
    if (moves >= 0 && moves < m.commands.length - 1)
        out.push({ rule: 'never-unknown', why: 'The line changes folder before running other commands' });
    for (const c of m.commands) out.push(judgeCommand(c, env));
    if (m.writes.length) out.push(judgeWrites('A redirection', m.writes, env, 'writes'));
    if (!m.commands.length && !m.unknown.length) out.push({ rule: 'read', why: 'Nothing runs' });
    return out;
}

/**
 * Reads and judges a command line.
 * @param command the line
 * @param env the project
 * @param shell the shell the line is written for (PowerShell's tool, or a POSIX shell): its paths follow its rules
 */
export async function judgeLine(command: string, env: ShellEnv, shell: ShellDialect): Promise<Judgment[]> {
    const line = String(command || '').trim();
    if (!line) return [{ rule: 'read', why: 'Nothing runs' }];
    const lineEnv: ShellEnv = { ...env, shell };
    const m =
        shell === 'powershell'
            ? await modelFromPowerShell(line, env.root, env.platform ?? process.platform)
            : modelFromPosix(line);
    return judgeModel(m, lineEnv);
}
