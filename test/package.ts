/**
 * What npm gets (after a build): the published package carries no part of the speech engine. The desktop app ships it
 * (about 55 MB of native files), so it is in none of the dependency lists, no native file is packed, and the server
 * bundle never imports it.
 *
 *   bun run test/package.ts
 */
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};

const ENGINE = /^(transcribe-cpp|@transcribe-cpp\/|koffi|@koromix\/)/;
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
for (const list of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const found = Object.keys(pkg[list] ?? {}).filter((name) => ENGINE.test(name));
    ok(`${list}: no speech engine`, found.length === 0, found.join());
}

const [packed] = JSON.parse(
    execSync('npm pack --dry-run --json --ignore-scripts', {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
    })
);
const files: string[] = packed.files.map((f: { path: string }) => f.path);
ok('the build is in the package', files.includes('dist/server.mjs'));
const native = files.filter(
    (f) => /\.(node|dll|dylib|exe|lib|gguf)$|\.so(\.|$)/i.test(f) || /transcribe|koffi/i.test(f)
);
ok('no native file, engine file or model is packed', native.length === 0, native.join());
const server = readFileSync(join(ROOT, 'dist', 'server.mjs'), 'utf8');
ok('the server bundle imports no engine', !/(from|import|require)\s*\(?\s*['"](transcribe-cpp|koffi)/.test(server));
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(2)} MB`;
console.log(`      ${packed.entryCount} files, ${mb(packed.size)} packed, ${mb(packed.unpackedSize)} unpacked`);

console.log(failed ? `\n${failed} FAILED` : '\nall package checks passed');
process.exit(failed ? 1 : 0);
