import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { projectDir } from './paths.ts';

/**
 * The edit ledger (design §7): every write Forge makes to a project file is one record with the file's content before
 * and after (as content-addressed blobs), grouped by chat and turn. Undo restores `before`; when the file changed since
 * (a later edit, an outside edit) it reverses just that edit with a three-way merge (`git merge-file`) and reports a
 * conflict instead of guessing. An undo is itself a record, so it can be undone too. Instance writes are never here.
 *
 *   ~/.rpforge/projects/<id>/ledger.jsonl       one JSON record per line
 *   ~/.rpforge/projects/<id>/blobs/<sha>.txt    file versions
 */

/** `pull`: a file the re-pull changed (sync.ts; its turnId is the pull's id). */
export type EditKind = 'agent' | 'undo' | 'human' | 'accept' | 'pull';

export interface EditRecord {
    editId: string;
    chatId: string;
    /** The turn (the id of the user message that started it); '' for human edits. */
    turnId: string;
    path: string;
    /** sha256 of the content before (null: the file didn't exist). */
    before: string | null;
    /** sha256 of the content after (null: deleted). */
    after: string | null;
    at: string;
    kind: EditKind;
    /** For undo records: the edit they reverse. */
    undoes?: string;
    /**
     * A sub-agent's edit: its parent chat (its `turnId` is the parent's turn), so undoing the parent's turn or phase
     * covers the children's edits too (.plans/forge-portal-builder.md §8.3).
     */
    parentChatId?: string;
}

export const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Whether an edit belongs to a chat's work: its own edits, or its sub-agents' (they carry the parent's id).
 * @param r the record
 * @param chatId the chat
 */
export const ofChat = (r: EditRecord, chatId: string) => r.chatId === chatId || r.parentChatId === chatId;

export class Ledger {
    constructor(private readonly home: string) {}

    private file(projectId: string) {
        return join(projectDir(this.home, projectId), 'ledger.jsonl');
    }

    private blobDir(projectId: string) {
        return join(projectDir(this.home, projectId), 'blobs');
    }

    /** Where the project's short-lived working files go (a merge's inputs). */
    scratchDir(projectId: string): string {
        return join(projectDir(this.home, projectId), 'tmp');
    }

    /** Stores a text version; returns its hash (null for "no file"). */
    putText(projectId: string, text: string | null): string | null {
        if (text === null) return null;
        const h = sha(text);
        const dir = this.blobDir(projectId);
        mkdirSync(dir, { recursive: true });
        const f = join(dir, `${h}.txt`);
        if (!existsSync(f)) writeFileSync(f, text, 'utf8');
        return h;
    }

    /** A stored text version (null for "no file", or a missing blob). */
    getText(projectId: string, hash: string | null): string | null {
        if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
        const f = join(this.blobDir(projectId), `${hash}.txt`);
        return existsSync(f) ? readFileSync(f, 'utf8') : null;
    }

    /**
     * A stored text by a hash prefix (at least 16 hex characters), as `read_output` ids name trimmed tool outputs.
     * @returns the text, or null when none (or more than one) matches
     */
    findText(projectId: string, prefix: string): string | null {
        if (!/^[0-9a-f]{16,64}$/.test(prefix)) return null;
        if (prefix.length === 64) return this.getText(projectId, prefix);
        const dir = this.blobDir(projectId);
        if (!existsSync(dir)) return null;
        const hits = readdirSync(dir).filter((n) => n.startsWith(prefix) && n.endsWith('.txt'));
        return hits.length === 1 ? readFileSync(join(dir, hits[0]!), 'utf8') : null;
    }

    /**
     * Records one write.
     * @returns the new record
     */
    record(
        projectId: string,
        e: { chatId: string; turnId: string; path: string; kind: EditKind; undoes?: string; parentChatId?: string },
        before: string | null,
        after: string | null
    ): EditRecord {
        const rec: EditRecord = {
            editId: randomUUID(),
            chatId: e.chatId,
            turnId: e.turnId,
            path: e.path,
            before: this.putText(projectId, before),
            after: this.putText(projectId, after),
            at: new Date().toISOString(),
            kind: e.kind,
            ...(e.undoes ? { undoes: e.undoes } : {}),
            ...(e.parentChatId ? { parentChatId: e.parentChatId } : {}),
        };
        const f = this.file(projectId);
        mkdirSync(dirname(f), { recursive: true });
        appendFileSync(f, JSON.stringify(rec) + '\n');
        return rec;
    }

    /**
     * Records a File-tab save. The file tab saves as you type (half a second after the last keystroke), so a burst of
     * saves to one file folds into the ledger's last record when that record is the same file's human edit, made within
     * `windowMs`, and this save continues from its `after`. Undo then reverses the whole burst, the way an editor's
     * save does, instead of one keystroke-sized step per autosave.
     * @param projectId the project
     * @param path the root-relative path
     * @param before the file's text before this save (null: it didn't exist)
     * @param after the saved text
     * @param windowMs how old the last record may be and still absorb this save
     * @returns the new or extended record
     */
    recordHuman(
        projectId: string,
        path: string,
        before: string | null,
        after: string | null,
        windowMs = 2 * 60_000
    ): EditRecord {
        const f = this.file(projectId);
        if (existsSync(f)) {
            const text = readFileSync(f, 'utf8');
            const body = text.endsWith('\n') ? text.slice(0, -1) : text;
            const cut = body.lastIndexOf('\n');
            let last: EditRecord | null = null;
            try {
                last = JSON.parse(body.slice(cut + 1)) as EditRecord;
            } catch {
                last = null;
            }
            const fresh = last && Date.now() - Date.parse(last.at) < windowMs;
            const beforeHash = before === null ? null : sha(before);
            if (last && fresh && last.kind === 'human' && last.path === path && last.after === beforeHash) {
                const rec: EditRecord = {
                    ...last,
                    after: this.putText(projectId, after),
                    at: new Date().toISOString(),
                };
                // Only the final line changes; earlier records keep their bytes.
                writeFileSync(f, body.slice(0, cut + 1) + JSON.stringify(rec) + '\n');
                return rec;
            }
        }
        return this.record(projectId, { chatId: '', turnId: '', path, kind: 'human' }, before, after);
    }

    /** Every record of a project, oldest first. */
    all(projectId: string): EditRecord[] {
        const f = this.file(projectId);
        if (!existsSync(f)) return [];
        return readFileSync(f, 'utf8')
            .split('\n')
            .filter(Boolean)
            .flatMap((l) => {
                try {
                    return [JSON.parse(l) as EditRecord];
                } catch {
                    return [];
                }
            });
    }

    /** Edit ids that have been undone (and not redone). */
    undone(projectId: string): Set<string> {
        const recs = this.all(projectId);
        const out = new Set<string>();
        for (const r of recs)
            if (r.kind === 'undo' && r.undoes) {
                // Undoing an undo is a redo: the original edit is live again.
                const target = recs.find((x) => x.editId === r.undoes);
                if (target?.kind === 'undo' && target.undoes) out.delete(target.undoes);
                else out.add(r.undoes);
            }
        return out;
    }
}

/** The outcome of reversing one edit. */
export interface UndoResult {
    ok: boolean;
    /** The file changed since the edit and the reverse didn't apply cleanly: nothing was written. */
    conflict?: boolean;
    /** The merged text with conflict markers, for the conflict view. */
    merged?: string;
    record?: EditRecord;
    message?: string;
}

/**
 * Three-way merge of text (`git merge-file -p ours base theirs`): applies base→theirs onto ours.
 * @param scratch the folder for its input files (removed again): Forge's own, since they hold the user's source
 * @param ours the current text
 * @param base the text to take the change from
 * @param theirs the text to take the change to
 * @returns the merged text and whether it conflicted, or null when git isn't available
 */
export function mergeText(
    scratch: string,
    ours: string,
    base: string,
    theirs: string
): { text: string; conflict: boolean } | null {
    mkdirSync(scratch, { recursive: true });
    const dir = mkdtempSync(join(scratch, 'merge-'));
    try {
        const [o, b, t] = ['ours', 'base', 'theirs'].map((n) => join(dir, n));
        writeFileSync(o!, ours);
        writeFileSync(b!, base);
        writeFileSync(t!, theirs);
        try {
            const text = execFileSync('git', ['merge-file', '-p', o!, b!, t!], { encoding: 'utf8', windowsHide: true });
            return { text, conflict: false };
        } catch (e: any) {
            // git merge-file exits with the number of conflicts (> 0) and still prints the merge.
            if (typeof e?.status === 'number' && e.status > 0 && typeof e.stdout === 'string')
                return { text: e.stdout, conflict: true };
            return null;
        }
    } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
}

/**
 * Reverses one edit on disk and records the undo.
 * @param ledger the ledger
 * @param projectId the project
 * @param root the project folder
 * @param rec the edit to reverse
 * @param chatId the chat the undo belongs to
 */
export function undoEdit(ledger: Ledger, projectId: string, root: string, rec: EditRecord, chatId: string): UndoResult {
    const abs = join(root, rec.path);
    const current = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
    const before = ledger.getText(projectId, rec.before);
    const after = ledger.getText(projectId, rec.after);
    if (rec.before && before === null)
        return { ok: false, message: 'The earlier version of this file is gone (pruned)' };
    let next: string | null;
    if ((current === null ? null : sha(current)) === rec.after) next = before;
    else if (current !== null && after !== null && before !== null) {
        // The file moved on since this edit: take out just this edit's change.
        const m = mergeText(ledger.scratchDir(projectId), current, after, before);
        if (!m) return { ok: false, message: 'The file changed since this edit and git is not available to merge' };
        if (m.conflict)
            return {
                ok: false,
                conflict: true,
                merged: m.text,
                message: 'The file changed since this edit: undo would conflict',
            };
        next = m.text;
    } else return { ok: false, conflict: true, message: 'The file was created or deleted since this edit' };
    if (next === null) {
        if (existsSync(abs)) unlinkSync(abs);
    } else {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, next);
    }
    const record = ledger.record(
        projectId,
        { chatId, turnId: rec.turnId, path: rec.path, kind: 'undo', undoes: rec.editId },
        current,
        next
    );
    return { ok: true, record };
}
