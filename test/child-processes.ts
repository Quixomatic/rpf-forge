/**
 * Every child process Forge starts sets `windowsHide`, so no console window flashes up on Windows (the desktop app has
 * no console of its own). Reads src/ and finds the calls: the functions imported from node:child_process, their
 * promisified names, and any other `.spawn(`. An intended exception says why on the line above it:
 * `// no-windows-hide: <reason>`.
 *
 *   bun run test/child-processes.ts
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};

const STARTERS = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']);

/**
 * The child-process starts in a source file.
 * @param name the file's name (for the parser)
 * @param text its source
 * @returns each start's line, and whether it hides its window or says why not
 */
function starts(name: string, text: string): { line: number; fine: boolean }[] {
    const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
    const lines = text.split('\n');
    /** Local names that start a process, and names of the whole module. */
    const names = new Set<string>();
    const modules = new Set<string>();
    const found: { line: number; fine: boolean }[] = [];
    const visit = (n: ts.Node): void => {
        if (
            ts.isImportDeclaration(n) &&
            ts.isStringLiteral(n.moduleSpecifier) &&
            /^(node:)?child_process$/.test(n.moduleSpecifier.text)
        ) {
            const clause = n.importClause;
            if (clause?.name) modules.add(clause.name.text);
            const b = clause?.namedBindings;
            if (b && ts.isNamespaceImport(b)) modules.add(b.name.text);
            if (b && ts.isNamedImports(b))
                for (const e of b.elements) if (STARTERS.has((e.propertyName || e.name).text)) names.add(e.name.text);
        }
        if (
            ts.isVariableDeclaration(n) &&
            ts.isIdentifier(n.name) &&
            n.initializer &&
            ts.isCallExpression(n.initializer)
        ) {
            const arg = n.initializer.arguments[0];
            if (n.initializer.expression.getText() === 'promisify' && arg && names.has(arg.getText()))
                names.add(n.name.text);
        }
        if (ts.isCallExpression(n)) {
            const f = n.expression;
            const isStart = ts.isIdentifier(f)
                ? names.has(f.text)
                : ts.isPropertyAccessExpression(f) &&
                  (f.name.text === 'spawn' || (STARTERS.has(f.name.text) && modules.has(f.expression.getText())));
            if (isStart) {
                const line = file.getLineAndCharacterOfPosition(n.getStart()).line;
                const hides = n.arguments.some(
                    (a) =>
                        ts.isObjectLiteralExpression(a) &&
                        a.properties.some(
                            (p) =>
                                p.name?.getText() === 'windowsHide' &&
                                !(ts.isPropertyAssignment(p) && p.initializer.kind === ts.SyntaxKind.FalseKeyword)
                        )
                );
                found.push({ line: line + 1, fine: hides || /\/\/ no-windows-hide: \S/.test(lines[line - 1] || '') });
            }
        }
        ts.forEachChild(n, visit);
    };
    visit(file);
    return found;
}

// The finder itself.
const cp = "import { spawn, execFile as ef } from 'node:child_process';\nconst run = promisify(ef);\n";
ok('a start without windowsHide is found', starts('a.ts', `${cp}spawn('x', []);`)[0]?.fine === false);
ok('a renamed and promisified one too', starts('a.ts', `${cp}await run('x', [], { cwd });`)[0]?.fine === false);
ok('windowsHide: true passes', starts('a.ts', `${cp}spawn('x', [], { windowsHide: true });`)[0]?.fine === true);
ok('windowsHide: false does not', starts('a.ts', `${cp}spawn('x', [], { windowsHide: false });`)[0]?.fine === false);
ok('an exception needs a reason', starts('a.ts', `${cp}// no-windows-hide: \nspawn('x');`)[0]?.fine === false);
ok(
    'an exception with a reason passes',
    starts('a.ts', `${cp}// no-windows-hide: a GUI\nspawn('x');`)[0]?.fine === true
);
ok('a regular expression exec is no process', starts('a.ts', `${cp}/a/.exec('a');`).length === 0);

const SRC = join(import.meta.dirname, '..', 'src');
let total = 0;
for (const e of readdirSync(SRC, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || !/\.tsx?$/.test(e.name)) continue;
    const path = join(e.parentPath, e.name);
    const found = starts(e.name, readFileSync(path, 'utf8').replace(/\r\n/g, '\n'));
    total += found.length;
    for (const s of found)
        if (!s.fine)
            ok(`${relative(SRC, path).replace(/\\/g, '/')}:${s.line} sets windowsHide`, false, 'or say why not');
}
ok(`all ${total} child-process starts in src/ hide their window or say why not`, failed === 0 && total > 8);

process.exit(failed ? 1 : 0);
