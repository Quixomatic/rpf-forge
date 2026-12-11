import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, readdirSync, rmSync, type Stats } from 'node:fs';
import {
    link as hardLink,
    mkdir,
    readdir,
    readFile,
    readlink,
    realpath,
    rm,
    stat,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { renameRetry, replaceFile, type RenameOptions } from '@quixomatic/rpf-core/fs-replace.ts';
import type { ModelFile } from './model.ts';

/** Why a download was refused (the response, not the transport, was wrong: no retry). */
export type SpeechModelDownloadReason = 'status' | 'range' | 'size' | 'verification';

/** A download the store refused: a bad status, a mismatched range or size, or a file whose hash didn't match. */
export class SpeechModelDownloadError extends Error {
    readonly modelId: string;
    readonly reason: SpeechModelDownloadReason;
    readonly status: number | undefined;
    /**
     * @param modelId the model
     * @param reason what was wrong
     * @param status the HTTP status, for `status`
     */
    constructor(modelId: string, reason: SpeechModelDownloadReason, status?: number) {
        super(`Speech model download failed: ${reason}${status === undefined ? '' : ` ${status}`}.`);
        this.name = 'SpeechModelDownloadError';
        this.modelId = modelId;
        this.reason = reason;
        this.status = status;
    }
}

/** Download callbacks: bytes so far, and the start of hashing. */
export interface SpeechModelDownloadProgress {
    onProgress?: (downloaded: number) => void;
    onVerificationStart?: () => void;
}

/** How the store is set up (tests point it at a fixture server and a scratch home). */
export interface SpeechModelStoreOptions {
    /** Where models live: `<userData>/speech/models`. */
    directory: string;
    /** The person's home folder, for the Hugging Face cache and Handy's models (default: os.homedir()). */
    home?: string;
    /** `process.platform` (where Handy keeps its models). */
    platform?: NodeJS.Platform;
    /** The download origin (default: https://huggingface.co). */
    baseUrl?: string;
    /** The fetch to use (default: the global one). */
    fetch?: typeof fetch;
    /** How files are moved into place (tests stand in for a locked file). */
    rename?: RenameOptions;
}

/** Up to three tries; a transport or disk failure resumes from the partial file. */
const DOWNLOAD_ATTEMPTS = 3;
/** Our partial files: `<model>.gguf.<uuid v4>.part`. */
const PARTIAL_FILENAME = /\.gguf\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.part$/i;
/** Beside a partial file: it is complete and its hash matched, so only the move into place is left. */
const VERIFIED = '.verified';
/** How deep, and how many entries, a folder search for models goes. */
const LINK_SEARCH_DEPTH = 5;
const LINK_SEARCH_ENTRIES = 5_000;

/**
 * Model files on disk: downloads from Hugging Face at the catalog's pinned revision, resumes,
 * checks size and SHA-256, links copies already on the machine (the Hugging Face cache, Handy, a folder the person
 * picks), and remembers what it verified in a `.verified` marker beside each file.
 */
export class SpeechModelStore {
    readonly directory: string;
    private readonly home: string;
    private readonly platform: NodeJS.Platform;
    private readonly baseUrl: string;
    private readonly fetch: typeof fetch;
    private readonly rename: RenameOptions;
    /** Files whose digest failed, by identity, so status polls stop calling them ready. */
    private readonly corrupt = new Map<string, string>();

    /**
     * Opens the store and deletes partial files left by an earlier run (no download runs before the store opens).
     * A partial file that only waits to be moved into place stays: the next download finishes it.
     * @param o the folder and overrides
     */
    constructor(o: SpeechModelStoreOptions) {
        this.directory = o.directory;
        this.home = o.home ?? homedir();
        this.platform = o.platform ?? process.platform;
        this.baseUrl = (o.baseUrl ?? 'https://huggingface.co').replace(/\/+$/, '');
        this.fetch = o.fetch ?? fetch;
        this.rename = o.rename ?? {};
        let names: string[] = [];
        try {
            names = readdirSync(this.directory);
        } catch {
            // No folder yet: nothing to clean.
        }
        for (const name of names)
            if (PARTIAL_FILENAME.test(name) && !names.includes(name + VERIFIED))
                rmSync(join(this.directory, name), { force: true });
    }

    /**
     * Where a model's file goes.
     * @param model the model
     */
    modelPath(model: ModelFile): string {
        return join(this.directory, model.filename);
    }

    /**
     * Where the Hugging Face cache and Handy keep the same pinned file.
     * @param model the model
     */
    knownCopies(model: ModelFile): string[] {
        const appData =
            this.platform === 'darwin'
                ? [join(this.home, 'Library', 'Application Support')]
                : this.platform === 'win32'
                  ? [join(this.home, 'AppData', 'Roaming')]
                  : [join(this.home, '.local', 'share'), join(this.home, '.config')];
        return [
            join(
                this.home,
                '.cache',
                'huggingface',
                'hub',
                `models--${model.id.replace('/', '--')}`,
                'snapshots',
                model.revision,
                model.filename
            ),
            ...appData.map((dir) => join(dir, 'com.pais.handy', 'models', model.filename)),
        ];
    }

    /**
     * Cheap check for status polls: the file has the catalog size and hasn't failed a digest. Never hashes.
     * @param model the model
     */
    async isReady(model: ModelFile): Promise<boolean> {
        const file = this.modelPath(model);
        const info = await expectedFile(model, file);
        return info !== undefined && this.corrupt.get(file) !== identity(model, info);
    }

    /**
     * The installed file once its SHA-256 is verified (hashed on first use, then trusted while unchanged).
     * @param model the model
     * @returns the path, or undefined when missing or corrupt
     */
    installedPath(model: ModelFile): Promise<string | undefined> {
        return this.verifiedPath(model, this.modelPath(model));
    }

    /**
     * The outside file a linked model points at.
     * @param model the model
     */
    async linkedFrom(model: ModelFile): Promise<string | undefined> {
        const file = this.modelPath(model);
        try {
            return await readlink(file);
        } catch {
            // A hard link can't be read back: its origin was recorded beside it.
            try {
                return await readFile(`${file}.source`, 'utf8');
            } catch {
                return undefined;
            }
        }
    }

    /**
     * Removes our file or link and its markers; a linked original stays where it is.
     * @param model the model
     */
    async remove(model: ModelFile): Promise<void> {
        const file = this.modelPath(model);
        await rm(file, { force: true });
        await rm(`${file}.verified`, { force: true });
        await rm(`${file}.source`, { force: true });
        for (const partial of await this.partialFiles(model)) {
            await rm(partial, { force: true });
            await rm(partial + VERIFIED, { force: true });
        }
    }

    /**
     * A model's partial files.
     * @param model the model
     */
    private async partialFiles(model: ModelFile): Promise<string[]> {
        const names = await readdir(this.directory).catch(() => [] as string[]);
        return names
            .filter((name) => name.startsWith(`${model.filename}.`) && PARTIAL_FILENAME.test(name))
            .map((name) => join(this.directory, name));
    }

    /**
     * A complete, verified download that couldn't be moved into place last time, unchanged since its check.
     * @param model the model
     */
    private async waitingFile(model: ModelFile): Promise<string | undefined> {
        for (const partial of await this.partialFiles(model)) {
            const marker = await readFile(partial + VERIFIED, 'utf8').catch(() => undefined);
            const info = await expectedFile(model, partial);
            if (marker !== undefined && info && identity(model, info) === marker) return partial;
        }
        return undefined;
    }

    /**
     * Moves a verified download into place. A virus scanner can hold a file of this size for longer than the rename is
     * retried: the file then stays where it is, and the next download only repeats this step.
     * @param model the model
     * @param partial the verified partial file
     * @returns the installed path
     * @throws when the file is still locked
     */
    private async install(model: ModelFile, partial: string): Promise<string> {
        const finalPath = this.modelPath(model);
        try {
            renameRetry(partial, finalPath, this.rename);
        } catch (e) {
            throw new Error(
                'The model is downloaded, but another program (often a virus scanner) is still using the file. Try again in a minute: it won’t be downloaded again.',
                { cause: e }
            );
        }
        await rm(partial + VERIFIED, { force: true }).catch(() => undefined);
        await rm(`${finalPath}.source`, { force: true }).catch(() => undefined);
        // The rename changes the file's metadata: record the final identity.
        const info = await stat(finalPath);
        await writeFile(`${finalPath}.verified`, identity(model, info), { mode: 0o600 }).catch(() => undefined);
        return finalPath;
    }

    /**
     * A file is trusted while its size, mtime, device and inode match the `.verified` marker; otherwise it's hashed.
     * @param model the model
     * @param file the file
     * @param onVerificationStart called before hashing
     */
    private async verifiedPath(
        model: ModelFile,
        file: string,
        onVerificationStart?: () => void
    ): Promise<string | undefined> {
        const info = await expectedFile(model, file);
        if (!info) return undefined;
        const marker = identity(model, info);
        if (this.corrupt.get(file) === marker) return undefined;
        const recorded = await readFile(`${file}.verified`, 'utf8').catch(() => undefined);
        if (recorded === marker) return file;
        onVerificationStart?.();
        const valid = await digestMatches(model, file);
        if (!valid) this.corrupt.set(file, marker);
        const current = await expectedFile(model, file);
        if (!valid || !current || identity(model, current) !== marker) return undefined;
        await writeFile(`${file}.verified`, marker, { mode: 0o600 }).catch(() => undefined);
        return file;
    }

    /**
     * Installs catalog files already on this machine as links (never copies): a symlink, or a hard link where symlinks
     * need privileges (Windows), with its origin in `.source`.
     * @param models the catalog
     * @param source a file, or a folder to search (5 levels, 5,000 entries)
     * @returns the ids installed
     */
    async link(models: readonly ModelFile[], source: string): Promise<string[]> {
        const root = resolve(expandHome(source.trim(), this.home));
        await mkdir(this.directory, { recursive: true });
        const linked: string[] = [];
        for (const { file, size } of await filesUnder(root)) {
            for (const model of models) {
                if (model.size !== size || linked.includes(model.id)) continue;
                const finalPath = this.modelPath(model);
                // Pointing at our own model folder must not replace a file with a link to itself.
                if (
                    (await realpath(file).catch(() => undefined)) === (await realpath(finalPath).catch(() => undefined))
                )
                    continue;
                if (await this.verifiedPath(model, finalPath)) continue;
                const hashed = await expectedFile(model, file);
                if (!hashed || !(await digestMatches(model, file))) continue;
                // Staged, then renamed: a failed link never removes the file already installed.
                const staged = `${finalPath}.${randomUUID()}.part`;
                let hardLinked = false;
                try {
                    await symlink(file, staged);
                } catch {
                    await hardLink(file, staged);
                    hardLinked = true;
                }
                const current = await expectedFile(model, staged);
                const marker = identity(model, hashed);
                if (!current || identity(model, current) !== marker) {
                    await rm(staged, { force: true });
                    continue;
                }
                replaceFile(staged, finalPath, this.rename);
                await (
                    hardLinked
                        ? writeFile(`${finalPath}.source`, file, { mode: 0o600 })
                        : rm(`${finalPath}.source`, { force: true })
                ).catch(() => undefined);
                await writeFile(`${finalPath}.verified`, marker, { mode: 0o600 }).catch(() => undefined);
                linked.push(model.id);
            }
        }
        return linked;
    }

    /**
     * Installs a model: an installed verified file is used as is; a copy in the Hugging Face cache or Handy is linked;
     * otherwise it's fetched from `<baseUrl>/<id>/resolve/<revision>/<filename>` into `<filename>.<uuid>.part` beside
     * the final file (3 attempts, resumed with `Range`), hashed, and renamed into place (install).
     * @param model the model
     * @param progress download callbacks
     * @param signal cancels the download (the partial file is removed)
     * @returns the installed path
     * @throws SpeechModelDownloadError on a bad response or hash; the transport's error after the last attempt
     */
    async download(
        model: ModelFile,
        progress: SpeechModelDownloadProgress = {},
        signal?: AbortSignal
    ): Promise<string> {
        const finalPath = this.modelPath(model);
        await mkdir(this.directory, { recursive: true });
        if (await this.verifiedPath(model, finalPath, progress.onVerificationStart)) return finalPath;
        const waiting = await this.waitingFile(model);
        if (waiting) return this.install(model, waiting);
        for (const copy of this.knownCopies(model)) {
            const linked = await this.link([model], copy).catch(() => []);
            if (linked.length > 0) return finalPath;
        }
        signal?.throwIfAborted();
        const partialPath = `${finalPath}.${randomUUID()}.part`;
        let verified = false;
        const url = `${this.baseUrl}/${model.id}/resolve/${model.revision}/${model.filename}`;
        try {
            for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
                const offset = (await stat(partialPath).catch(() => undefined))?.size ?? 0;
                if (offset === model.size) break;
                let downloaded = -1;
                try {
                    downloaded = await this.fetchInto(model, url, partialPath, offset, progress.onProgress, signal);
                } catch (e) {
                    // A bad response, a cancel or the last attempt end it; a dropped connection resumes.
                    if (e instanceof SpeechModelDownloadError || signal?.aborted || attempt >= DOWNLOAD_ATTEMPTS)
                        throw e;
                }
                if (downloaded === model.size) break;
            }
            progress.onVerificationStart?.();
            const complete = await expectedFile(model, partialPath);
            if (!complete || !(await digestMatches(model, partialPath)))
                throw new SpeechModelDownloadError(model.id, 'verification');
            signal?.throwIfAborted();
            // Without its marker the file would be taken for an unfinished one, so it only counts as kept once written.
            await writeFile(partialPath + VERIFIED, identity(model, await stat(partialPath)), { mode: 0o600 });
            verified = true;
            return await this.install(model, partialPath);
        } catch (e) {
            if (!verified) await rm(partialPath, { force: true }).catch(() => undefined);
            throw e;
        }
    }

    /**
     * One request into the partial file: a resumed response must be 206 with a Content-Range for exactly the rest of
     * the file, a fresh one 200; Content-Length must match, and the body may not run past the catalog size.
     * @returns the partial file's size afterwards
     */
    private async fetchInto(
        model: ModelFile,
        url: string,
        partialPath: string,
        offset: number,
        onProgress: ((downloaded: number) => void) | undefined,
        signal: AbortSignal | undefined
    ): Promise<number> {
        const response = await this.fetch(url, {
            headers: offset > 0 ? { Range: `bytes=${offset}-` } : {},
            redirect: 'follow',
            signal,
        });
        const resumed = offset > 0 && response.status === 206;
        if (!resumed && response.status !== 200) {
            await response.body?.cancel().catch(() => undefined);
            throw new SpeechModelDownloadError(model.id, 'status', response.status);
        }
        if (resumed) {
            const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
            if (
                !range ||
                Number(range[1]) !== offset ||
                Number(range[2]) !== model.size - 1 ||
                Number(range[3]) !== model.size
            ) {
                await response.body?.cancel().catch(() => undefined);
                throw new SpeechModelDownloadError(model.id, 'range');
            }
        }
        const start = resumed ? offset : 0;
        const contentLength = response.headers.get('content-length');
        if (
            contentLength !== null &&
            Number.isFinite(Number(contentLength)) &&
            Number(contentLength) !== model.size - start
        ) {
            await response.body?.cancel().catch(() => undefined);
            throw new SpeechModelDownloadError(model.id, 'size');
        }
        let downloaded = start;
        onProgress?.(downloaded);
        if (!response.body) throw new Error('The download has no body.');
        // The DOM and Node typings of web streams differ; the object is the same.
        const body = Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>);
        /**
         * Counts the bytes and stops the stream the moment it passes the catalog size.
         * @param source the response body
         */
        async function* counted(source: AsyncIterable<Uint8Array>) {
            for await (const chunk of source) {
                downloaded += chunk.byteLength;
                if (downloaded > model.size) throw new SpeechModelDownloadError(model.id, 'size');
                onProgress?.(downloaded);
                yield chunk;
            }
        }
        await pipeline(body, counted, createWriteStream(partialPath, { flags: resumed ? 'a' : 'w', mode: 0o600 }), {
            signal,
        });
        return downloaded;
    }
}

/**
 * `sha256:size:mtime:device:inode`: what the `.verified` marker records.
 * @param model the model
 * @param info the file's stats
 */
function identity(model: ModelFile, info: Stats): string {
    return [model.sha256, info.size, info.mtime.getTime(), info.dev, info.ino].join(':');
}

/**
 * The file's stats when it is a file of the catalog size.
 * @param model the model
 * @param file the path
 */
async function expectedFile(model: ModelFile, file: string): Promise<Stats | undefined> {
    const info = await stat(file).catch(() => undefined);
    return info?.isFile() && info.size === model.size ? info : undefined;
}

/**
 * Whether the whole file's SHA-256 is the catalog's.
 * @param model the model
 * @param file the path
 */
async function digestMatches(model: ModelFile, file: string): Promise<boolean> {
    try {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
        return hash.digest('hex') === model.sha256;
    } catch {
        return false;
    }
}

/**
 * The files under a path (the path itself when it's a file), depth-first, bounded.
 * @param source a file or folder
 */
async function filesUnder(source: string): Promise<{ file: string; size: number }[]> {
    const files: { file: string; size: number }[] = [];
    const pending = [{ entry: source, depth: LINK_SEARCH_DEPTH }];
    for (let visited = 0; pending.length > 0 && visited < LINK_SEARCH_ENTRIES; visited += 1) {
        const { entry, depth } = pending.pop()!;
        const info = await stat(entry).catch(() => undefined);
        if (info?.isFile()) files.push({ file: entry, size: info.size });
        if (!info?.isDirectory() || depth === 0) continue;
        for (const name of await readdir(entry).catch(() => [] as string[]))
            pending.push({ entry: join(entry, name), depth: depth - 1 });
    }
    return files;
}

/**
 * Expands a leading `~` to the home folder.
 * @param path the path as typed
 * @param home the home folder
 */
function expandHome(path: string, home: string): string {
    return path === '~' ? home : /^~[\\/]/.test(path) ? join(home, path.slice(2)) : path;
}
