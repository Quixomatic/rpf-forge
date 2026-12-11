/**
 * Voice input engine tests (no network, no native runtime): the baked catalog against its pinned source (the sync
 * script's --check), the model store against a local HTTP fixture (resume, size/range/status/hash failures, the
 * `.verified` marker, corrupt files, linking, known copies, removal, stale partial files), the audio buffer's silence
 * framing and chunking, the custom-word corrector and filler words, the one-shot request format, and the `/ws/voice`
 * protocol end to end over a real socket with a fake worker.
 *
 *   bun run test/speech.ts
 */
import type { ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { CATALOG_FILE, expectedVoiceFiles, POLICY_FILE } from '../scripts/sync-voice-catalog.ts';
import { createSpeechAudio } from '#src/server/speech/audio.ts';
import { makeSpeechTextCorrector, normalizeSpeechCustomWords } from '#src/server/speech/custom-words.ts';
import { removeSpeechFillerWords } from '#src/server/speech/filler-words.ts';
import { DEFAULT_SPEECH_MODEL_ID, getSpeechModel, SPEECH_MODELS, type ModelFile } from '#src/server/speech/model.ts';
import { loadNativeSpeechModel, SpeechWorkerError, type LoadedSpeechModel } from '#src/server/speech/native.ts';
import { nativeSpeechLanguage } from '#src/server/speech/native-language.ts';
import { engineFailureMessage, fileVersion, speechUnavailable, vcRuntimeVersion } from '#src/server/speech/platform.ts';
import { decodeSpeechPcm, SpeechService } from '#src/server/speech/service.ts';
import { DEFAULT_VOICE_SETTINGS, transcriptionOptions, type VoiceSettings } from '#src/server/speech/settings.ts';
import { SILERO_VAD } from '#src/server/speech/silero.ts';
import { SpeechModelDownloadError, SpeechModelStore } from '#src/server/speech/store.ts';
import { runSpeechSocket } from '#src/server/speech/stream.ts';
import { speechModelsDir, speechRuntimeDir } from '#src/server/speech/index.ts';
import { ForgeSettings } from '#src/server/settings.ts';
import {
    chooseSetupSpeechModel,
    decodeSpeechPcmRequest,
    encodeSpeechPcmRequest,
    type SpeechStreamEvent,
} from '#src/shared/speech.ts';

let failed = 0;
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};

/**
 * Runs a promise expected to reject, returning its error.
 * @param p the promise
 */
async function rejection(p: Promise<unknown>): Promise<any> {
    try {
        await p;
        return undefined;
    } catch (e) {
        return e;
    }
}

const TMP = mkdtempSync(join(tmpdir(), 'forge-speech-'));

// ---- the catalog
{
    const expected = expectedVoiceFiles();
    ok(
        'catalog: the baked file is what the pinned source generates (--check)',
        readFileSync(CATALOG_FILE, 'utf8') === expected.catalog
    );
    ok('catalog: the recommendation policy too', readFileSync(POLICY_FILE, 'utf8') === expected.policy);
    ok('catalog: 58 models', SPEECH_MODELS.length === 58, String(SPEECH_MODELS.length));
    ok(
        'catalog: every model names its license and links to it',
        SPEECH_MODELS.every((m) => m.license && m.license !== 'other' && /^https:\/\//.test(m.licenseUrl))
    );
    const def = getSpeechModel(DEFAULT_SPEECH_MODEL_ID);
    ok(
        'catalog: the default is Parakeet Unified English, streams',
        !!def && def.supportsStreaming && def.size === 731357568
    );
    ok('catalog: eight stream natively', SPEECH_MODELS.filter((m) => m.supportsStreaming).length === 8);
    ok(
        'catalog: every pin is a 40-hex revision and 64-hex SHA-256',
        SPEECH_MODELS.every((m) => /^[a-f0-9]{40}$/.test(m.revision) && /^[a-f0-9]{64}$/.test(m.sha256))
    );
    ok('catalog: Silero v6.2 pinned', SILERO_VAD.size === 1_241_056 && SILERO_VAD.revision.length === 40);
    const runtime = join(TMP, 'runtime');
    const windows = { platform: 'win32', architecture: 'x64', bunHost: false, vcRuntime: true };
    const npm = speechUnavailable({ ...windows, runtime: undefined });
    ok('availability: no engine (rpf forge from npm) needs the desktop app', npm?.needsDesktopApp === true);
    const gone = speechUnavailable({ ...windows, runtime });
    ok('availability: the app without its engine files says so', !!gone && !gone.needsDesktopApp);
    mkdirSync(join(runtime, 'node_modules', 'transcribe-cpp'), { recursive: true });
    writeFileSync(join(runtime, 'node_modules', 'transcribe-cpp', 'package.json'), '{}');
    ok('availability: Windows x64 with the engine', speechUnavailable({ ...windows, runtime }) === null);
    ok(
        'availability: Windows without the Visual C++ runtime says what to install',
        !!speechUnavailable({ ...windows, runtime, vcRuntime: false })?.reason.includes('Visual C++')
    );
    ok(
        'availability: Apple silicon with the engine',
        speechUnavailable({ platform: 'darwin', architecture: 'arm64', bunHost: false, runtime }) === null
    );
    const linux = speechUnavailable({ platform: 'linux', architecture: 'x64', bunHost: false, runtime: undefined });
    ok(
        'availability: Linux says why, and does not send people to the desktop app',
        !!linux && !linux.needsDesktopApp && linux.reason.includes('linux-x64')
    );
    ok(
        'availability: Windows on Arm is not supported',
        speechUnavailable({ ...windows, architecture: 'arm64', runtime }) !== null
    );
    const pick = chooseSetupSpeechModel(SPEECH_MODELS, {
        selectedModelId: '',
        intent: 'de',
        preferred: [],
        benchmarkTier: 'cpu',
    });
    ok('setup: a German pick handles German', !!pick && pick.language === 'de' && pick.model.languages.includes('de'));
}

// ---- settings and folders
{
    const s = ForgeSettings.parse({});
    ok('settings: voice is off by default', s.voice.enabled === false && s.voice.modelId === DEFAULT_SPEECH_MODEL_ID);
    ok(
        'settings: the other defaults',
        s.voice.silenceFiltering &&
            s.voice.streaming &&
            s.voice.removeFillerWords &&
            s.voice.unloadTimeout === 'min_15' &&
            s.voice.acceleration === 'auto'
    );
    ok(
        "folders: models go in the desktop app's userData",
        speechModelsDir(join(TMP, 'home'), { RPFORGE_USER_DATA: join(TMP, 'ud') }) ===
            join(TMP, 'ud', 'speech', 'models')
    );
    ok('folders: no engine folder unless the app names one', speechRuntimeDir({}) === undefined);
    const opts = transcriptionOptions(DEFAULT_VOICE_SETTINGS, { speechLanguage: 'de' });
    ok(
        'options: the client wins over the settings',
        opts.speechLanguage === 'de' && opts.speechRemoveFillerWords === true
    );
}

// ---- the model store against a fixture server
/** The fixture's behavior per request. */
let mode: 'ok' | 'drop-once' | 'bad-length' | 'status' | 'bad-range' | 'corrupt' = 'ok';
let requests: { range: string | undefined }[] = [];
const payload = randomBytes(300_000);
const fileModel: ModelFile = {
    id: 'fixture/tiny-gguf',
    revision: 'a'.repeat(40),
    filename: 'tiny.gguf',
    size: payload.length,
    sha256: createHash('sha256').update(payload).digest('hex'),
};
const fixture: Server = createServer((req, res) => {
    const range = req.headers.range;
    requests.push({ range });
    if (req.url !== `/${fileModel.id}/resolve/${fileModel.revision}/${fileModel.filename}` || mode === 'status') {
        res.writeHead(404).end();
        return;
    }
    const body = mode === 'corrupt' ? Buffer.alloc(payload.length, 7) : payload;
    if (mode === 'bad-length') {
        res.writeHead(200, { 'content-length': String(payload.length + 5) });
        res.end(Buffer.concat([body, Buffer.alloc(5)]));
        return;
    }
    const m = range ? /^bytes=(\d+)-$/.exec(range) : null;
    if (m) {
        const start = Number(m[1]);
        const end = mode === 'bad-range' ? payload.length - 2 : payload.length - 1;
        res.writeHead(206, {
            'content-range': `bytes ${start}-${end}/${payload.length}`,
            'content-length': String(payload.length - start),
        });
        res.end(body.subarray(start));
        return;
    }
    res.writeHead(200, { 'content-length': String(payload.length) });
    if (mode === 'drop-once' || mode === 'bad-range') {
        if (mode === 'drop-once') mode = 'ok';
        // Half the file, then the connection drops.
        res.write(body.subarray(0, payload.length / 2), () => setTimeout(() => res.destroy(), 50));
        return;
    }
    res.end(body);
});
await new Promise<void>((r) => fixture.listen(0, '127.0.0.1', () => r()));
const baseUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
const storeDir = join(TMP, 'userData', 'speech', 'models');
const emptyHome = join(TMP, 'home-empty');
mkdirSync(emptyHome, { recursive: true });
/**
 * A store on the fixture.
 * @param home the home folder (known copies)
 */
const newStore = (home = emptyHome) => new SpeechModelStore({ directory: storeDir, home, baseUrl, platform: 'win32' });

{
    mkdirSync(storeDir, { recursive: true });
    const stale = 'tiny.gguf.0b5c1e1a-1f2e-4d3c-8b4a-123456789abc.part';
    writeFileSync(join(storeDir, stale), 'x');
    let store = newStore();
    ok('store: stale partial files are removed when it opens', !existsSync(join(storeDir, stale)));

    mode = 'ok';
    requests = [];
    const progress: number[] = [];
    let verifying = false;
    const path = await store.download(fileModel, {
        onProgress: (n) => progress.push(n),
        onVerificationStart: () => (verifying = true),
    });
    ok(
        'store: download lands at <dir>/<filename>',
        path === join(storeDir, 'tiny.gguf') && readFileSync(path).equals(payload)
    );
    ok('store: progress reaches the size, then verification', progress.at(-1) === payload.length && verifying);
    const marker = readFileSync(`${path}.verified`, 'utf8');
    ok(
        'store: .verified records sha256:size:mtime:dev:inode',
        marker.startsWith(`${fileModel.sha256}:${payload.length}:`) && marker.split(':').length === 5
    );
    ok('store: no partial file left', !readdirSync(storeDir).some((n) => n.endsWith('.part')));
    ok(
        'store: ready and installed',
        (await store.isReady(fileModel)) && (await store.installedPath(fileModel)) === path
    );
    requests = [];
    await store.download(fileModel);
    ok('store: a verified file is used as is (no request)', requests.length === 0);

    // A changed file (same size, no marker) fails its re-hash and stops reading as ready.
    writeFileSync(path, Buffer.alloc(payload.length, 1));
    rmSync(`${path}.verified`);
    ok('store: a corrupt file is not installed', (await store.installedPath(fileModel)) === undefined);
    ok('store: …and status polls remember it', !(await store.isReady(fileModel)));
    await store.remove(fileModel);
    ok('store: remove deletes the file and markers', !existsSync(path) && !existsSync(`${path}.verified`));

    mode = 'drop-once';
    requests = [];
    store = newStore();
    await store.download(fileModel);
    ok(
        'store: a dropped connection resumes with Range',
        requests.length === 2 && requests[1]!.range === `bytes=${payload.length / 2}-`,
        JSON.stringify(requests)
    );
    ok('store: the resumed file verifies', readFileSync(path).equals(payload));
    await store.remove(fileModel);

    for (const [m, reason] of [
        ['status', 'status'],
        ['bad-length', 'size'],
        ['bad-range', 'range'],
        ['corrupt', 'verification'],
    ] as const) {
        mode = m;
        const e = await rejection(newStore().download(fileModel));
        ok(`store: ${m} fails with ${reason}`, e instanceof SpeechModelDownloadError && e.reason === reason, String(e));
        ok(`store: ${m} leaves no partial file`, !readdirSync(storeDir).some((n) => n.endsWith('.part')));
    }

    // Cancel mid-download: the partial file goes.
    mode = 'drop-once';
    const controller = new AbortController();
    const e = await rejection(
        newStore().download(fileModel, { onProgress: (n) => n > 0 && controller.abort() }, controller.signal)
    );
    ok(
        'store: cancel aborts and removes the partial file',
        !!e && !readdirSync(storeDir).some((n) => n.endsWith('.part'))
    );

    // A virus scanner holds the finished file longer than the rename is retried: it is kept, then only moved.
    mode = 'ok';
    /** A rename that finds the file locked. */
    const locked = () => {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    };
    const busy = new SpeechModelStore({
        directory: storeDir,
        home: emptyHome,
        baseUrl,
        platform: 'win32',
        rename: { rename: locked, sleep: () => undefined, platform: 'win32' },
    });
    const held = await rejection(busy.download(fileModel));
    ok('store: a locked file fails with what to do', /still using the file/.test(held?.message), held?.message);
    ok('store: …and is not installed yet', !(await busy.isReady(fileModel)));
    requests = [];
    // A new store: the kept file survives an app restart too.
    await newStore().download(fileModel);
    ok(
        'store: the next download only moves it into place, nothing is fetched',
        requests.length === 0 && readFileSync(path).equals(payload) && (await newStore().isReady(fileModel))
    );
    ok('store: no partial file or marker left', !readdirSync(storeDir).some((n) => n.includes('.part')));
    await newStore().remove(fileModel);
    await rejection(busy.download(fileModel));
    await newStore().remove(fileModel);
    ok('store: remove deletes a waiting file too', !readdirSync(storeDir).some((n) => n.includes('.part')));

    // Linking: a folder holding the same file; a hard link on Windows (no symlink privilege), origin in .source.
    const outside = join(TMP, 'outside', 'deep');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'renamed.gguf'), payload);
    writeFileSync(join(outside, 'other.bin'), randomBytes(10));
    const linked = await newStore().link([fileModel], join(TMP, 'outside'));
    ok(
        'store: link finds and installs the catalog file',
        linked.join() === fileModel.id && (await newStore().isReady(fileModel))
    );
    ok(
        'store: linkedFrom names the original',
        (await newStore().linkedFrom(fileModel)) === join(outside, 'renamed.gguf')
    );
    await newStore().remove(fileModel);
    ok('store: remove leaves a linked original in place', existsSync(join(outside, 'renamed.gguf')));

    // Known copies: the Hugging Face cache's pinned snapshot is linked without a request.
    const hfHome = join(TMP, 'home-hf');
    const snap = join(
        hfHome,
        '.cache',
        'huggingface',
        'hub',
        'models--fixture--tiny-gguf',
        'snapshots',
        fileModel.revision
    );
    mkdirSync(snap, { recursive: true });
    writeFileSync(join(snap, fileModel.filename), payload);
    mode = 'status';
    requests = [];
    await newStore(hfHome).download(fileModel);
    ok(
        'store: a Hugging Face cache copy is linked, nothing fetched',
        requests.length === 0 && (await newStore().isReady(fileModel))
    );
    await newStore().remove(fileModel);
}
await new Promise<void>((r) => fixture.close(() => r()));

// ---- the audio buffer
{
    const frame = 512;
    // Streaming with filtering: silence, 1 s of speech, silence; only speech frames (with lead-in and tail) come out.
    const a = createSpeechAudio({
        frameSamples: frame,
        filterSilence: true,
        nativeStreaming: true,
        longForm: false,
        maxAudioMs: 0,
    });
    const frames = 100;
    a.append(new Float32Array(frames * frame));
    const probs = Array.from({ length: frames }, (_, i) => (i >= 40 && i < 70 ? 0.9 : 0.0));
    a.score(0, probs);
    const out = a.take(false).reduce((n, c) => n + c.length, 0);
    // Onset: 2 frames (60 ms); lead-in 15 frames (450 ms); tail 52 frames (1,650 ms) but only 30 frames remain.
    const prefill = Math.ceil((450 * 16) / frame);
    ok(
        'audio: 450 ms lead-in = 15 frames, 60 ms onset = 2, 1,650 ms tail = 52',
        prefill === 15 && Math.ceil((60 * 16) / frame) === 2 && Math.ceil((1650 * 16) / frame) === 52
    );
    ok(
        'audio: streaming keeps speech with lead-in and tail',
        out === (frames - (41 - prefill)) * frame,
        String(out / frame)
    );
    let threw = false;
    try {
        a.score(5, [0.5]);
    } catch {
        threw = true;
    }
    ok('audio: out-of-order Silero frames are refused', threw);

    // Non-streaming, short-audio model: 90 s with a pause near 30 s and 60 s → pieces at the pauses, each ≤ 40 s.
    const rate = 16000;
    const b = createSpeechAudio({
        frameSamples: frame,
        filterSilence: false,
        nativeStreaming: false,
        longForm: false,
        maxAudioMs: 0,
    });
    const total = 90 * rate;
    b.append(new Float32Array(total));
    const n = Math.ceil(total / frame);
    b.score(
        0,
        Array.from({ length: n }, (_, i) => {
            const t = (i * frame) / rate;
            return (t > 29 && t < 30.5) || (t > 59 && t < 60.5) ? 0.0 : 0.9;
        })
    );
    const chunks = b.take(true);
    const lengths = chunks.map((c) => c.length / rate);
    ok(
        'audio: long audio splits at pauses into ≤ 40 s pieces',
        chunks.length === 3 && lengths.every((s) => s <= 40) && Math.abs(lengths[0]! - 29.75) < 1,
        lengths.join(',')
    );
    ok('audio: nothing is lost when not filtering', chunks.reduce((s, c) => s + c.length, 0) === total);
}

// ---- words
{
    const fix = makeSpeechTextCorrector(['TurboForge', 'Kubernetes'], [{ term: 'rpf', aliases: ['are pee eff'] }]);
    ok('corrector: aliases become the term', fix('run are pee eff now') === 'run rpf now', fix('run are pee eff now'));
    ok(
        'corrector: a phrase fuzzy-matches a term',
        fix('open Turbo Forge please') === 'open TurboForge please',
        fix('open Turbo Forge please')
    );
    ok(
        'corrector: sounds-alike matches',
        fix('deploy to kubernetis') === 'deploy to Kubernetes',
        fix('deploy to kubernetis')
    );
    ok('corrector: unrelated words stay', fix('the cat sat') === 'the cat sat');
    ok('corrector: capitals kept for all-caps', fix('KUBERNETIS') === 'KUBERNETES', fix('KUBERNETIS'));
    ok(
        'words: normalized (dupes, length, 8 aliases)',
        normalizeSpeechCustomWords([
            { term: ' A  b ', aliases: [] },
            { term: 'a b', aliases: [] },
            { term: 'x', aliases: Array.from({ length: 10 }, (_, i) => `y${i}`) },
        ])
            .map((w) => `${w.term}/${w.aliases.length}`)
            .join() === 'A b/0,x/8'
    );
    ok(
        'filler: removed with their comma',
        removeSpeechFillerWords('um, so uh this is hmm good', 'en') === 'so this is good',
        removeSpeechFillerWords('um, so uh this is hmm good', 'en')
    );
    ok('filler: "um" only in English', removeSpeechFillerWords('um ja', 'de') === 'um ja');
    ok(
        "language: the model's own spelling",
        nativeSpeechLanguage(['en', 'de-DE'], 'de') === 'de-DE' && nativeSpeechLanguage(['en'], 'auto') === undefined
    );
}

// ---- audio checks and the one-shot body
{
    let bad = 0;
    for (const bytes of [new Uint8Array(0), new Uint8Array(3), new Uint8Array(new Float32Array([2]).buffer)])
        try {
            decodeSpeechPcm(bytes);
        } catch {
            bad++;
        }
    ok('pcm: empty, ragged and out-of-range audio refused', bad === 3);
    const pcm = new Uint8Array(new Float32Array([0, 0.5, -0.5]).buffer);
    const body = encodeSpeechPcmRequest(pcm, { speechLanguage: 'en' });
    const back = decodeSpeechPcmRequest(body);
    ok(
        'one-shot: the body round-trips',
        back.options.speechLanguage === 'en' && Buffer.from(back.pcm).equals(Buffer.from(pcm))
    );
}

// ---- the stream protocol with a fake worker
/** What the fake worker saw. */
const seen: string[] = [];
/**
 * A fake loaded model: each fed chunk adds a word; finish returns the words with filler words in them.
 * @param streaming whether it streams natively
 */
function fakeModel(streaming = true): LoadedSpeechModel {
    let words: string[] = [];
    let revision = 0;
    return {
        backend: 'cpu',
        languages: ['en'],
        supportsStreaming: streaming,
        supportsLongForm: false,
        supportsTranslation: false,
        supportsVocabulary: false,
        begin: async (options, filterSilence, vadPath) => {
            seen.push(`begin ${options.language ?? 'auto'} ${filterSilence} ${vadPath ?? 'no-vad'}`);
            words = [];
            revision = 0;
        },
        feed: async (pcm) => {
            words.push(pcm.length === 16000 ? 'uh' : 'turbo forge');
            return { revision: ++revision, text: { committed: words.join(' '), tentative: 'are pee eff' } };
        },
        finish: async () => `um ${words.join(' ')} are pee eff`,
        reset: async () => void seen.push('reset'),
        transcribe: async () => ({ text: 'uh hello turbo forge' }),
        dispose: async () => void seen.push('dispose'),
    };
}
let settings: VoiceSettings = { ...DEFAULT_VOICE_SETTINGS, enabled: true };
const fakeStore = {
    isReady: async () => true,
    installedPath: async (m: ModelFile) => `/models/${m.filename}`,
    linkedFrom: async () => undefined,
    download: async (m: ModelFile) => `/models/${m.filename}`,
    remove: async () => undefined,
    link: async () => [],
} as unknown as SpeechModelStore;
let loads = 0;
const service = new SpeechService({
    settings: {
        read: () => settings,
        update: (fn) => {
            fn(settings);
            return settings;
        },
    },
    store: fakeStore,
    loadModel: async () => {
        loads++;
        return fakeModel();
    },
    listGpus: async () => [],
    unavailable: null,
});
const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
await new Promise<void>((r) => wss.once('listening', () => r()));
const wsUrl = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/ws/voice`;
const timing = { idleMs: 300, maxMs: 5_000 };
wss.on('connection', (socket) => {
    void runSpeechSocket(
        socket,
        {
            startStream: (command) =>
                service.startStream(
                    transcriptionOptions(settings, {
                        ...command.options,
                        speechCustomWords: [{ term: 'rpf', aliases: ['are pee eff'] }],
                    })
                ),
        },
        timing
    );
});

/**
 * Connects, runs a script of frames, and collects the events and the close code.
 * @param frames what to send, in order (strings are commands, arrays are audio sample counts)
 * @param url the server
 */
async function session(
    frames: (string | number)[],
    url = wsUrl
): Promise<{ events: SpeechStreamEvent[]; code: number }> {
    const ws = new WebSocket(url);
    const events: SpeechStreamEvent[] = [];
    await new Promise<void>((r, j) => {
        ws.once('open', () => r());
        ws.once('error', j);
    });
    const closed = new Promise<number>((r) => ws.once('close', (code) => r(code)));
    ws.on('message', (d) => events.push(JSON.parse(String(d))));
    for (const f of frames) ws.send(typeof f === 'string' ? f : new Uint8Array(new Float32Array(f).buffer));
    return { events, code: await closed };
}

{
    seen.length = 0;
    const r = await session([JSON.stringify({ type: 'start' }), 16000, 8000, JSON.stringify({ type: 'finish' })]);
    const types = r.events.map((e) => e.type).join(',');
    ok(
        'ws: ready, an update per frame, finished, close 1000',
        types === 'ready,update,update,finished' && r.code === 1000,
        `${types} ${r.code}`
    );
    const updates = r.events.filter((e): e is Extract<SpeechStreamEvent, { type: 'update' }> => e.type === 'update');
    ok('ws: revisions increase', updates[0]!.revision === 1 && updates[1]!.revision === 2);
    ok('ws: live text is corrected (alias → term)', updates[1]!.text?.tentative === 'rpf', JSON.stringify(updates[1]));
    const finished = r.events.at(-1) as Extract<SpeechStreamEvent, { type: 'finished' }>;
    ok('ws: final text corrected, filler words removed', finished.text === 'turbo forge rpf', finished.text);
    // Parakeet Unified is English-only, so `auto` becomes an `en` hint.
    ok(
        'ws: English hint, Silero path passed with filtering on',
        seen[0]?.startsWith('begin en true /models/silero-vad-v6.2-F32.gguf') ?? false,
        seen[0]
    );
    ok('ws: the model stays loaded for the next recording', loads === 1);

    const before = await session([16000]);
    ok('ws: audio before start → error, close 1008', before.events[0]?.type === 'error' && before.code === 1008);
    const big = await session([JSON.stringify({ type: 'start' }), 16001]);
    ok('ws: a chunk over 64,000 bytes → error', big.events.at(-1)?.type === 'error' && big.code === 1008);
    const junk = await session(['{"type":"nope"}']);
    ok('ws: an unknown command → error', junk.events[0]?.type === 'error' && junk.code === 1008);
    const idle = await session([JSON.stringify({ type: 'start' })]);
    ok(
        'ws: closed after the idle time with nothing unanswered',
        idle.events[0]?.type === 'ready' && idle.code !== 1000
    );
    // Give the closed session's release a moment, then check the slot is free and the worker was reset.
    await new Promise((r) => setTimeout(r, 100));
    ok('ws: an abandoned stream resets its worker', seen.includes('reset'));

    // One recording at a time.
    const first = new WebSocket(wsUrl);
    await new Promise((r) => first.once('open', r));
    const firstReady = new Promise((r) => first.once('message', r));
    first.send(JSON.stringify({ type: 'start' }));
    await firstReady;
    const second = await session([JSON.stringify({ type: 'start' })]);
    ok('ws: a second recording while one runs is refused (busy)', second.events[0]?.type === 'error');
    first.close();
    await new Promise((r) => setTimeout(r, 100));

    settings = { ...settings, enabled: false };
    const off = await session([JSON.stringify({ type: 'start' })]);
    ok('ws: voice off → error, no worker started', off.events[0]?.type === 'error' && loads === 1);
    const disabled = await rejection(service.prepareModel());
    ok('service: engine calls refuse while voice is off', disabled?.code === 'disabled');
    const status = await service.status();
    ok(
        'service: status works while off, without GPU discovery',
        status.enabled === false && status.supported === true && status.gpuDevices.length === 0
    );
    settings = { ...settings, enabled: true };
    const text = await service.transcribe(
        new Uint8Array(new Float32Array(1600).buffer),
        transcriptionOptions(settings)
    );
    ok('service: one-shot transcription, filler removed', text === 'hello turbo forge', text);
}

// The engine dies: the person reads what to do, the exit code goes to the log.
{
    const LINK = 'https://aka.ms/vc14/vc_redist.x64.exe';
    ok(
        'engine: an old Visual C++ runtime is named, with the link',
        /version 14\.29\.30133\.0.*older/.test(engineFailureMessage('14.29.30133.0')) &&
            engineFailureMessage('14.29.30133.0').includes(LINK)
    );
    const plain = engineFailureMessage(null);
    ok('engine: otherwise try again, or the CPU', /unexpectedly.*Hardware to CPU/.test(plain));
    ok(
        'engine: 14.44 and newer are not blamed',
        ['14.44.35211.0', '14.51.36247.0', '15.0.0.0'].every((v) => engineFailureMessage(v) === plain)
    );
    const block = Buffer.alloc(64);
    block.writeUInt32LE(0xfeef04bd, 8);
    block.writeUInt32LE(0x00010000, 12);
    block.writeUInt32LE((14 << 16) | 29, 16);
    block.writeUInt32LE(((30133 << 16) | 2) >>> 0, 20);
    ok('engine: the version block is read', fileVersion(block) === '14.29.30133.2', String(fileVersion(block)));
    ok('engine: a file without one has no version', fileVersion(Buffer.alloc(64)) === null);
    if (process.platform === 'win32')
        ok(
            "engine: this PC's runtime has a version",
            /^14\.\d+\.\d+\.\d+$/.test(vcRuntimeVersion() ?? ''),
            String(vcRuntimeVersion())
        );

    /**
     * Runs a live and a one-shot recording, each in a service of its own, on an engine that fails.
     * @param version the installed runtime
     * @param loadModel the failing engine
     */
    const record = async (version: string | null, loadModel: typeof loadNativeSpeechModel) => {
        const lines: string[] = [];
        /** A service on the failing engine. */
        const failing = () =>
            new SpeechService({
                settings: { read: () => settings, update: () => settings },
                store: fakeStore,
                loadModel,
                listGpus: async () => [],
                unavailable: null,
                vcRuntime: () => version,
                log: (line) => lines.push(line),
            });
        const [forLive, forWhole] = [failing(), failing()];
        const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
        await new Promise<void>((r) => server.once('listening', () => r()));
        server.on('connection', (s) => {
            void runSpeechSocket(s, {
                startStream: (c) => forLive.startStream(transcriptionOptions(settings, c.options)),
            });
        });
        const live = await session(
            [JSON.stringify({ type: 'start' }), 16000],
            `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
        );
        const event = live.events.at(-1);
        await new Promise((r) => setTimeout(r, 50));
        const whole = await rejection(
            forWhole.transcribe(new Uint8Array(new Float32Array(1600).buffer), transcriptionOptions(settings))
        );
        await Promise.all([forLive.close(), forWhole.close()]);
        await new Promise<void>((r) => server.close(() => r()));
        return {
            live: event?.type === 'error' && event.code === 'engine' ? event.message : '',
            whole: String(whole?.message),
            log: lines.join('\n'),
        };
    };
    /**
     * A failure of the engine's process.
     * @param code the exit code
     */
    const died = (code: number) => () => Promise.reject(new SpeechWorkerError(`Speech process exited (${code}).`));
    /**
     * Runs both recordings on an engine whose process dies.
     * @param when where it dies
     * @param version the installed runtime
     * @param code the exit code
     */
    const crash = (when: 'load' | 'feed', version: string | null, code: number) =>
        record(version, async () =>
            when === 'load'
                ? died(code)()
                : { ...fakeModel(), feed: died(code), transcribe: died(code), reset: died(code) }
        );
    for (const when of ['load', 'feed'] as const) {
        const old = await crash(when, '14.29.30133.0', 3221225477);
        const want = engineFailureMessage('14.29.30133.0');
        ok(
            `engine: dies on ${when} with an old runtime → says so, live and one-shot`,
            old.live === want && old.whole === want,
            JSON.stringify(old)
        );
        ok(
            `engine: …and the log has the exit code (${when})`,
            old.log.includes('3221225477') && old.log.includes('14.29.30133.0'),
            old.log
        );
        const other = await crash(when, '14.51.36247.0', 3221226505);
        ok(
            `engine: dies on ${when} otherwise → a plain sentence, no code`,
            other.live === plain && other.whole === plain,
            JSON.stringify(other)
        );
    }

    // The GPU fails a recording, and the CPU the model moves to fails as well: at its load, or on the audio.
    const want = engineFailureMessage('14.29.30133.0');
    for (const where of ['load', 'feed'] as const) {
        const asked: string[] = [];
        const r = await record('14.29.30133.0', async (_path, _signal, acceleration = 'auto') => {
            asked.push(acceleration);
            if (acceleration === 'cpu' && where === 'load') return died(3221225477)();
            return {
                ...fakeModel(),
                backend: acceleration === 'cpu' ? 'cpu' : 'vulkan',
                feed: died(3221225477),
                transcribe: died(3221225477),
            };
        });
        ok(`engine: a GPU failure retries on the CPU (${where})`, asked.join() === 'auto,cpu,auto,cpu', asked.join());
        ok(
            `engine: …and when the CPU dies on ${where}, the message says what to do, live and one-shot`,
            r.live === want && r.whole === want,
            JSON.stringify(r)
        );
    }

    /**
     * An engine process that loads its model, then is gone when audio comes: the write fails before (or without) the
     * exit being reported, as on Windows.
     * @param error what the write reports
     */
    const brokenPipe = (error: string) => {
        const child = new EventEmitter() as EventEmitter & Pick<ChildProcess, 'send' | 'kill'>;
        child.send = ((message: { kind: string }, done: (e: Error | null) => void) => {
            const works = message.kind === 'load' || message.kind === 'begin';
            setImmediate(() => {
                done(works ? null : new Error(error));
                if (works)
                    child.emit('message', { type: 'forge-speech-reply', ok: true, backend: 'cpu', languages: [] });
            });
            return works;
        }) as ChildProcess['send'];
        child.kill = () => {
            setImmediate(() => child.emit('exit', 3221225477, null));
            return true;
        };
        return child as unknown as ChildProcess;
    };
    for (const error of ['write EPIPE', 'Channel closed']) {
        const r = await record('14.29.30133.0', (path, signal, acceleration) =>
            loadNativeSpeechModel(path, signal, acceleration, { spawnWorker: () => brokenPipe(error) })
        );
        ok(
            `engine: ${error} to a dead engine is an engine failure, live and one-shot`,
            r.live === want && r.whole === want,
            JSON.stringify(r)
        );
        ok(`engine: …and the log keeps "${error}"`, r.log.includes(error), r.log);
    }
}

await service.close();
ok('service: close kills the loaded worker', seen.at(-1) === 'dispose');
await new Promise<void>((r) => wss.close(() => r()));
rmSync(TMP, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nall speech tests passed');
process.exit(failed ? 1 : 0);
