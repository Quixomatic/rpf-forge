/**
 * The speech engine's worker process, run for real on Node against a stand-in engine (no native files, no network):
 * the engine is loaded from the folder the desktop app names and from nowhere else, GPU discovery, a live recording
 * and a one-shot one over the worker's IPC, an engine failure, and that stopping kills the process.
 *
 * Node, not Bun: the worker's audio travels over Node's advanced IPC serialization.
 *
 *   node test/speech-worker.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    listNativeSpeechGpuDevices,
    loadNativeSpeechModel,
    speechWorkerArgs,
    SpeechWorkerError,
} from '#src/server/speech/native.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};

/** A stand-in for transcribe-cpp: "hears" how many samples it was fed. */
const ENGINE = `
let state = 'uninitialized';
export const backendState = () => state;
export const artifactDir = () => '/engine';
export const getAvailableBackends = () => [
    { kind: 'cpu', deviceType: 'cpu', name: 'CPU' },
    { kind: 'vulkan', deviceType: 'gpu', name: 'GPU0', description: 'Test GPU' },
];
class Stream {
    samples = 0;
    text = { committed: '', tentative: '', full: '' };
    async feed(pcm) {
        this.samples += pcm.length;
        this.text = { committed: 'heard', tentative: String(this.samples), full: 'heard ' + this.samples };
        return { committedChanged: true, tentativeChanged: true };
    }
    async finalize() {}
    reset() {}
}
export class TranscribeModel {
    backend = 'cpu';
    capabilities = { languages: ['en'], supportsStreaming: true, supportsTranslate: false, maxAudioMs: 0 };
    static async load(path) {
        if (path === 'no-library.gguf') throw new Error('Failed to load shared library');
        if (path === 'crash.gguf') process.exit(77);
        state = 'ready';
        if (path === 'broken.gguf') throw new Error('not a model');
        return new TranscribeModel();
    }
    supports() { return true; }
    createSession() { return { stream: async () => new Stream(), dispose() {} }; }
    async transcribe(pcm) { return { text: 'all ' + pcm.length }; }
}
`;

// A space in the path, as in the app's install folder.
const runtime = join(mkdtempSync(join(tmpdir(), 'forge-speech-worker-')), 'React Portal Forge');
const engine = join(runtime, 'node_modules', 'transcribe-cpp');
mkdirSync(join(engine, 'dist'), { recursive: true });
writeFileSync(join(engine, 'package.json'), JSON.stringify({ name: 'transcribe-cpp', type: 'module' }));
writeFileSync(join(engine, 'dist', 'index.js'), ENGINE);

let refused = false;
try {
    speechWorkerArgs('model', undefined);
} catch {
    refused = true;
}
ok('no engine folder: no worker starts', refused);

const gpus = await listNativeSpeechGpuDevices({ runtime });
ok('discovery lists the GPUs only', gpus.length === 1 && gpus[0]!.name === 'Test GPU', JSON.stringify(gpus));

const signal = new AbortController().signal;
const model = await loadNativeSpeechModel('model.gguf', signal, 'cpu', { runtime });
ok('the model loads, with its abilities', model.supportsStreaming && model.languages.join() === 'en');
await model.begin({ timestamps: 'none' }, false);
const first = await model.feed(new Float32Array(5120));
ok('audio reaches the engine', first.revision === 1 && first.text?.tentative === '5120', JSON.stringify(first));
await model.feed(new Float32Array(512));
const text = await model.finish();
ok('finish returns the whole text', text === 'heard 5632', text);
const whole = await model.transcribe(new Float32Array(1024), { timestamps: 'none' }, false);
ok('a one-shot recording', whole.text === 'all 1024', whole.text);
await model.dispose();
let stopped = '';
await model.feed(new Float32Array(512)).catch((e: Error) => (stopped = e.message));
ok('a stopped worker refuses work', stopped === 'Speech process stopped.', stopped);

let broken = '';
let brokenEngine = false;
await loadNativeSpeechModel('broken.gguf', signal, 'cpu', { runtime }).catch((e: Error) => {
    broken = e.message;
    brokenEngine = e instanceof SpeechWorkerError;
});
ok("a bad model's error comes back, and isn't the engine's", broken.includes('not a model') && !brokenEngine, broken);
for (const [file, text] of [
    ['no-library.gguf', 'Failed to load shared library'],
    ['crash.gguf', 'exited (77)'],
] as const) {
    const e = await loadNativeSpeechModel(file, signal, 'cpu', { runtime }).then(
        () => null,
        (x: Error) => x
    );
    ok(
        `${file}: an engine failure with its raw reason`,
        e instanceof SpeechWorkerError && e.message.includes(text),
        String(e)
    );
}

rmSync(join(runtime, '..'), { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nall speech worker checks passed');
process.exit(failed ? 1 : 0);
