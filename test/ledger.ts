/**
 * The edit ledger and undo (design §7): clean undo, a three-way reverse after a later edit, a conflict that writes
 * nothing, redo (undo of an undo), undo of a created and of a deleted file.
 *
 *   bun run test/ledger.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger, mergeText, undoEdit } from '../src/server/ledger.ts';

let failed = 0;
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};
const TMP = mkdtempSync(join(tmpdir(), 'forge-ledger-'));
const home = join(TMP, 'home');
const root = join(TMP, 'proj');
mkdirSync(root, { recursive: true });
const pid = 'proj-test';
const L = new Ledger(home);
const f = join(root, 'a.txt');
const write = (text: string | null, rec: { turnId: string } = { turnId: 't1' }) => {
    const before = existsSync(f) ? readFileSync(f, 'utf8') : null;
    if (text === null) rmSync(f);
    else writeFileSync(f, text);
    return L.record(pid, { chatId: 'c1', turnId: rec.turnId, path: 'a.txt', kind: 'agent' }, before, text);
};
const read = () => (existsSync(f) ? readFileSync(f, 'utf8') : null);

// 1. clean undo
writeFileSync(f, 'one\ntwo\nthree\n');
const e1 = write('one\nTWO\nthree\n');
let r = undoEdit(L, pid, root, e1, 'c1');
ok('undo restores the version before', r.ok && read() === 'one\ntwo\nthree\n');
ok('the undo is a ledger record', L.all(pid).at(-1)?.kind === 'undo' && L.undone(pid).has(e1.editId));

// 2. redo = undo of the undo
r = undoEdit(L, pid, root, r.record!, 'c1');
ok('undo of an undo redoes the edit', r.ok && read() === 'one\nTWO\nthree\n' && !L.undone(pid).has(e1.editId));

// 3. reverse an earlier edit after a later one (three-way)
writeFileSync(f, 'a\nb\nc\nd\ne\nf\ng\nh\n');
const early = write('a\nB\nc\nd\ne\nf\ng\nh\n');
write('a\nB\nc\nd\ne\nf\nG\nh\n', { turnId: 't2' });
r = undoEdit(L, pid, root, early, 'c1');
const m = mergeText('x', 'x', 'x');
if (!m) console.log('skip  three-way tests (git not available)');
else {
    ok('three-way: only the earlier edit is reversed', r.ok && read() === 'a\nb\nc\nd\ne\nf\nG\nh\n', String(read()));

    // 4. a conflicting reverse writes nothing
    writeFileSync(f, 'x\n');
    const c1 = write('y\n');
    write('z\n', { turnId: 't3' });
    r = undoEdit(L, pid, root, c1, 'c1');
    ok(
        'conflict: nothing written, conflict reported',
        !r.ok && !!r.conflict && read() === 'z\n' && /<<<<<<<|=======/.test(r.merged || '')
    );
}

// 5. created and deleted files
rmSync(f, { force: true });
const created = write('new\n');
r = undoEdit(L, pid, root, created, 'c1');
ok('undo of a created file removes it', r.ok && !existsSync(f));
writeFileSync(f, 'keep\n');
const deleted = write(null);
r = undoEdit(L, pid, root, deleted, 'c1');
ok('undo of a delete brings the file back', r.ok && read() === 'keep\n');

rmSync(TMP, { recursive: true, force: true });
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
