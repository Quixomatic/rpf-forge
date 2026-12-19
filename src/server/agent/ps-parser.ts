import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { userShell } from '#src/server/pty.ts';

/**
 * PowerShell's own parser in a small resident helper process: the shell gate (shell-rules.ts) classifies a
 * command line by its syntax tree, not by text prefixes. One process serves every call (starting PowerShell costs a
 * few hundred ms), requests go one at a time over stdin and stdout, and a helper that dies or hangs is restarted on
 * the next call. The helper only parses: nothing in the line runs.
 */

/** One node of a PowerShell syntax tree, as the helper reports it. */
export interface PsNode {
    /** The AST type name (`CommandAst`, `StringConstantExpressionAst`, …). */
    t: string;
    /** Start and end offsets in the source. */
    s: number;
    e: number;
    /** The node's value where it has one (a string's value, a variable's name, a parameter's name, an operator). */
    v?: string;
    /** A second detail: a member access is static, a redirection appends, a string's quote kind. */
    x?: string;
    children: PsNode[];
}

/** A parse: the tree, or why there is none. */
export type PsParse = { ok: true; root: PsNode; source: string } | { ok: false; error: string };

/**
 * The helper's script: reads one base64 UTF-8 script per line, answers one JSON line with every AST node (type,
 * offsets, parent, value) or the parse errors. Nodes are keyed by type and extent, which is unique in a PowerShell
 * tree (a parent and its only child share an extent but never a type).
 */
const HELPER = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
function Esc([string]$s) {
  if ($null -eq $s) { return 'null' }
  $b = New-Object Text.StringBuilder
  [void]$b.Append('"')
  foreach ($c in $s.ToCharArray()) {
    $n = [int]$c
    if ($c -eq '"') { [void]$b.Append('\"') }
    elseif ($c -eq '\') { [void]$b.Append('\\') }
    elseif ($n -lt 32 -or $n -gt 126) { [void]$b.Append('\u' + $n.ToString('x4')) }
    else { [void]$b.Append($c) }
  }
  [void]$b.Append('"')
  return $b.ToString()
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try {
    $src = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))
    $tokens = $null; $errs = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$tokens, [ref]$errs)
    if ($errs -and $errs.Count -gt 0) {
      [Console]::Out.WriteLine('{"error":' + (Esc ($errs[0].Message)) + '}')
      continue
    }
    $all = @($ast) + @($ast.FindAll({ $true }, $true))
    $index = @{}
    $i = 0
    foreach ($n in $all) {
      $k = $n.GetType().Name + '|' + $n.Extent.StartOffset + '|' + $n.Extent.EndOffset
      if (-not $index.ContainsKey($k)) { $index[$k] = $i; $i++ }
    }
    $out = New-Object Text.StringBuilder
    [void]$out.Append('{"nodes":[')
    $seen = @{}
    $first = $true
    foreach ($n in $all) {
      $k = $n.GetType().Name + '|' + $n.Extent.StartOffset + '|' + $n.Extent.EndOffset
      if ($seen.ContainsKey($k)) { continue }
      $seen[$k] = 1
      $p = -1
      if ($n.Parent) {
        $pk = $n.Parent.GetType().Name + '|' + $n.Parent.Extent.StartOffset + '|' + $n.Parent.Extent.EndOffset
        if ($index.ContainsKey($pk)) { $p = $index[$pk] }
      }
      $t = $n.GetType().Name
      $v = $null; $x = $null
      switch ($t) {
        'StringConstantExpressionAst' { $v = $n.Value; $x = $n.StringConstantType.ToString() }
        'ExpandableStringExpressionAst' { $v = $n.Value; $x = $n.StringConstantType.ToString() }
        'ConstantExpressionAst' { $v = [string]$n.Value }
        'VariableExpressionAst' { $v = $n.VariablePath.UserPath; if ($n.Splatted) { $x = 'splat' } }
        'CommandParameterAst' { $v = $n.ParameterName }
        'CommandAst' { $v = $n.InvocationOperator.ToString() }
        'AssignmentStatementAst' { $v = $n.Operator.ToString() }
        'BinaryExpressionAst' { $v = $n.Operator.ToString() }
        'UnaryExpressionAst' { $v = $n.TokenKind.ToString() }
        'FileRedirectionAst' { $v = $n.FromStream.ToString(); if ($n.Append) { $x = 'append' } }
        'TypeExpressionAst' { $v = $n.TypeName.FullName }
        'TypeConstraintAst' { $v = $n.TypeName.FullName }
        'ConvertExpressionAst' { $v = $n.Type.TypeName.FullName }
        'MemberExpressionAst' { $v = $n.Member.Extent.Text; if ($n.Static) { $x = 'static' } }
        'InvokeMemberExpressionAst' { $v = $n.Member.Extent.Text; if ($n.Static) { $x = 'static' } }
        'FunctionDefinitionAst' { $v = $n.Name }
      }
      if (-not $first) { [void]$out.Append(',') }
      $first = $false
      [void]$out.Append('[' + (Esc $t) + ',' + $n.Extent.StartOffset + ',' + $n.Extent.EndOffset + ',' + $p + ',' + (Esc $v) + ',' + (Esc $x) + ']')
    }
    [void]$out.Append(']}')
    [Console]::Out.WriteLine($out.ToString())
  } catch {
    [Console]::Out.WriteLine('{"error":' + (Esc $_.Exception.Message) + '}')
  }
}
`;

/** How long one parse may take before the helper is restarted (the first call also starts PowerShell). */
const PARSE_TIMEOUT_MS = 15_000;

/** The resident helper and its queue. */
let helper: {
    child: ChildProcessWithoutNullStreams;
    buffer: string;
    waiting: ((line: string | null) => void)[];
} | null = null;
/** Parses run one at a time: each request waits for the one before it. */
let chain: Promise<unknown> = Promise.resolve();

/** Starts the helper (PowerShell 7 when installed, else Windows PowerShell, as the agent's shell). */
function startHelper(): NonNullable<typeof helper> {
    const file = process.platform === 'win32' ? userShell().file : 'pwsh';
    const encoded = Buffer.from(HELPER, 'utf16le').toString('base64');
    const child = spawn(file, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    const h = { child, buffer: '', waiting: [] as ((line: string | null) => void)[] };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
        h.buffer += d;
        let i: number;
        while ((i = h.buffer.indexOf('\n')) >= 0) {
            const line = h.buffer.slice(0, i).replace(/\r$/, '');
            h.buffer = h.buffer.slice(i + 1);
            h.waiting.shift()?.(line);
        }
    });
    child.stderr.on('data', () => {});
    const gone = () => {
        if (helper === h) helper = null;
        for (const w of h.waiting.splice(0)) w(null);
    };
    child.on('exit', gone);
    child.on('error', gone);
    // The helper never keeps Forge (or a test run) alive on its own.
    child.unref();
    (child.stdin as unknown as { unref?: () => void }).unref?.();
    (child.stdout as unknown as { unref?: () => void }).unref?.();
    (child.stderr as unknown as { unref?: () => void }).unref?.();
    return h;
}

/** Stops the helper (app shutdown, tests). */
export function stopPsParser(): void {
    helper?.child.kill();
    helper = null;
}

/**
 * Parses a PowerShell script with PowerShell's own parser.
 * @param source The script or command line.
 * @returns The tree, or why it couldn't be read (a parse error, no PowerShell, a timeout).
 */
export function parsePowerShell(source: string): Promise<PsParse> {
    const run = chain.then(() => parseNow(source));
    chain = run.catch(() => null);
    return run;
}

/**
 * One parse on the helper (started when needed).
 * @param source The script.
 */
async function parseNow(source: string): Promise<PsParse> {
    if (!helper) {
        try {
            helper = startHelper();
        } catch (e) {
            return { ok: false, error: `PowerShell isn't available to read the command (${(e as Error).message})` };
        }
    }
    const h = helper;
    const line = await new Promise<string | null>((resolve) => {
        const timer = setTimeout(() => {
            h.child.kill();
            resolve(null);
        }, PARSE_TIMEOUT_MS);
        h.waiting.push((l) => {
            clearTimeout(timer);
            resolve(l);
        });
        h.child.stdin.write(`${Buffer.from(source, 'utf8').toString('base64')}\n`);
    });
    if (line === null) return { ok: false, error: "PowerShell didn't answer while reading the command" };
    let json: { error?: string; nodes?: [string, number, number, number, string | null, string | null][] };
    try {
        json = JSON.parse(line);
    } catch {
        return { ok: false, error: 'The command could not be read' };
    }
    if (json.error || !json.nodes?.length) return { ok: false, error: json.error || 'The command could not be read' };
    const nodes: PsNode[] = json.nodes.map(([t, s, e, , v, x]) => ({
        t,
        s,
        e,
        ...(v !== null ? { v } : {}),
        ...(x !== null ? { x } : {}),
        children: [],
    }));
    json.nodes.forEach(([, , , p], i) => {
        if (p >= 0 && p !== i) nodes[p]!.children.push(nodes[i]!);
    });
    for (const n of nodes) n.children.sort((a, b) => a.s - b.s || b.e - a.e);
    return { ok: true, root: nodes[0]!, source };
}
