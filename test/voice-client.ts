/**
 * Voice input's client, no browser: the 16 kHz resampler's math, the
 * microphone order, the `/ws/voice` client's send window and limits, the controller's phases and errors, where the
 * transcript lands in the draft, the shared session's ownership and queued Send, and the
 * model browser's sorts.
 *
 *   bun run test/voice-client.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { speechUnavailable } from '#src/server/speech/platform.ts';
import type { ForgeRouter } from '#src/server/trpc.ts';
import { lowPassTaps, PcmResampler, PCM_TARGET_RATE } from '#src/client/speech/pcm-resampler.ts';
import {
    forgetMicrophone,
    microphoneOrder,
    moveMicrophone,
    preferMicrophone,
    preferredMicrophoneId,
    rememberMicrophones,
    type MicrophoneEntry,
} from '#src/client/speech/microphones.ts';
import { openVoiceStream, VOICE_STREAM_WINDOW, type VoiceSocket } from '#src/client/speech/stream.ts';
import {
    mapDraftPosition,
    resetVoiceLocksForTests,
    resolveTranscriptCommit,
    VoiceController,
    VoiceEngineError,
    VoiceTranscriptionError,
    voiceBlocksSubmission,
    VOICE_RECORDING_LIMIT_SECONDS,
    type PreparedTranscription,
    type VoiceRecorder,
    type VoiceState,
} from '#src/client/speech/controller.ts';
import { VoiceSession, type VoicePlatformHooks, type VoiceTarget } from '#src/client/speech/session.ts';
import { browseSpeechModels } from '#src/client/speech/model-browser.ts';
import { messageParts } from '#src/client/speech/message-links.ts';
import { finishesOnRelease } from '#src/client/speech/shortcut.ts';
import { SPEECH_MAX_BYTES, SPEECH_STREAM_MAX_CHUNK_BYTES, type SpeechModelInfo } from '#src/shared/speech.ts';

let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};
const j = (v: unknown) => JSON.stringify(v);
/** Lets pending promise callbacks run. */
const tick = () => new Promise((r) => setTimeout(r, 0));

/* ---------------- Resampler ---------------- */
{
    /**
     * A sine wave.
     * @param hz its frequency
     * @param rate the sample rate
     * @param n samples
     */
    const sine = (hz: number, rate: number, n: number) =>
        Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / rate));
    /**
     * The RMS of the steady part.
     * @param x samples
     */
    const rms = (x: Float32Array) => {
        const part = x.subarray(200);
        return Math.sqrt(part.reduce((s, v) => s + v * v, 0) / part.length);
    };
    const taps = lowPassTaps(48_000);
    ok('the filter has unity gain', Math.abs(taps.reduce((s, v) => s + v, 0) - 1) < 1e-9);
    ok('the filter is symmetric', Math.abs(taps[0]! - taps[taps.length - 1]!) < 1e-12);
    ok('16 kHz passes through untouched', j([...lowPassTaps(PCM_TARGET_RATE)]) === '[1]');
    const r = new PcmResampler(48_000);
    const out = r.push(sine(1_000, 48_000, 48_000));
    ok('48 kHz → 16 kHz keeps a third of the samples', Math.abs(out.length - 16_000) <= 1, String(out.length));
    ok('a 1 kHz tone keeps its level', Math.abs(rms(out) - 0.5 / Math.SQRT2) < 0.02, String(rms(out)));
    const high = new PcmResampler(48_000).push(sine(12_000, 48_000, 48_000));
    ok('a 12 kHz tone (above 8 kHz) is filtered out', rms(high) < 0.02, String(rms(high)));
    const whole = new PcmResampler(44_100).push(sine(440, 44_100, 44_100));
    const parts = new PcmResampler(44_100);
    const pieces: number[] = [];
    const input = sine(440, 44_100, 44_100);
    for (let i = 0; i < input.length; i += 128) pieces.push(...parts.push(input.subarray(i, i + 128)));
    ok(
        '44.1 kHz in 128-sample blocks equals one long block',
        pieces.length === whole.length && pieces.every((v, i) => Math.abs(v - whole[i]!) < 1e-6),
        `${pieces.length} vs ${whole.length}`
    );
    ok('flush drains the filter delay', new PcmResampler(48_000).flush().length === 20);
    ok('16 kHz flush is empty', new PcmResampler(16_000).flush().length === 0);
    let threw = false;
    try {
        new PcmResampler(8_000);
    } catch {
        threw = true;
    }
    ok('below 16 kHz is refused', threw);
    const loud = new PcmResampler(16_000).push(Float32Array.of(2, -3, 0.5));
    ok('samples are clamped to -1…1', j([...loud]) === j([1, -1, 0.5]));
}

/* ---------------- Microphone order ---------------- */
{
    const usb: MicrophoneEntry = { kind: 'device', deviceId: 'usb', label: 'USB' };
    ok('an empty order is System default', j(microphoneOrder([])) === j([{ kind: 'default' }]));
    ok('duplicates go and System default is added', j(microphoneOrder([usb, usb])) === j([usb, { kind: 'default' }]));
    const order = microphoneOrder([]);
    const seen = rememberMicrophones(order, [
        { deviceId: 'default', label: 'Default - Mic' },
        { deviceId: 'usb', label: 'USB' },
        { deviceId: 'hs', label: 'Headset' },
    ]);
    ok(
        'new devices join below System default, aliases skipped',
        j(seen) === j([{ kind: 'default' }, usb, { kind: 'device', deviceId: 'hs', label: 'Headset' }])
    );
    ok('nothing new keeps the same array', rememberMicrophones(seen, [{ deviceId: 'usb', label: 'USB' }]) === seen);
    ok(
        'System default first records from the default',
        preferredMicrophoneId(seen, [{ deviceId: 'usb', label: 'USB' }]) === ''
    );
    const usbFirst = preferMicrophone(seen, usb);
    ok(
        'the first plugged-in device wins',
        preferredMicrophoneId(usbFirst, [{ deviceId: 'usb', label: 'USB' }]) === 'usb'
    );
    ok(
        'an unplugged first choice falls through',
        preferredMicrophoneId(usbFirst, [{ deviceId: 'other', label: 'Other' }]) === ''
    );
    ok(
        'before permission the first saved entry is used',
        preferredMicrophoneId(usbFirst, [{ deviceId: '', label: '' }]) === 'usb'
    );
    ok('move down', j(moveMicrophone(usbFirst, 'device:usb', 1)[1]) === j(usb));
    ok('forget keeps System default', forgetMicrophone(usbFirst, 'default').length === usbFirst.length);
    ok(
        'forget removes a device',
        !forgetMicrophone(usbFirst, 'device:usb').some((e) => e.kind === 'device' && e.deviceId === 'usb')
    );
}

/* ---------------- The stream client ---------------- */
{
    /** A fake socket recording what was sent. */
    class FakeSocket implements VoiceSocket {
        sent: (string | number)[] = [];
        closed = false;
        handlers: Record<string, ((e: any) => void)[]> = {};
        send(data: any) {
            this.sent.push(typeof data === 'string' ? data : data.byteLength);
        }
        close() {
            this.closed = true;
        }
        addEventListener(type: string, fn: (e: any) => void) {
            (this.handlers[type] ??= []).push(fn);
        }
        emit(type: string, data?: unknown) {
            for (const fn of this.handlers[type] ?? [])
                fn({ data: data === undefined ? undefined : JSON.stringify(data) });
        }
    }
    const socket = new FakeSocket();
    const texts: string[] = [];
    const errors: string[] = [];
    const stream = openVoiceStream({
        url: 'ws://x/ws/voice',
        signal: new AbortController().signal,
        onText: (t) => texts.push(t.committed),
        onError: (e) => errors.push(e.message),
        createSocket: () => socket,
    });
    socket.emit('open');
    ok('start goes first', socket.sent[0] === j({ type: 'start' }));
    // 2.5 s of audio before ready: queued, nothing sent.
    stream.feed(new Float32Array(16_000 * 2.5));
    ok('nothing is sent before ready', socket.sent.length === 1);
    socket.emit('message', { type: 'ready' });
    ok(
        `only ${VOICE_STREAM_WINDOW} frames go out unanswered, each ≤ 64,000 bytes`,
        j(socket.sent.slice(1)) === j([SPEECH_STREAM_MAX_CHUNK_BYTES, SPEECH_STREAM_MAX_CHUNK_BYTES]),
        j(socket.sent)
    );
    socket.emit('message', { type: 'update', revision: 0, text: { committed: 'hello', tentative: '' } });
    ok('an answer lets the next frame go', socket.sent.length === 4 && socket.sent[3] === 32_000, j(socket.sent));
    ok('update text reaches onText', texts[0] === 'hello');
    const final = stream.finish();
    ok('finish waits for the answers first', !socket.sent.includes(j({ type: 'finish' })));
    socket.emit('message', { type: 'update', revision: 1, text: null });
    socket.emit('message', { type: 'update', revision: 2, text: null });
    ok('then finish is sent', socket.sent[socket.sent.length - 1] === j({ type: 'finish' }));
    socket.emit('message', { type: 'finished', text: 'hello world' });
    ok('the final text resolves', (await final) === 'hello world');
    ok('no error was reported', errors.length === 0, j(errors));

    const s2 = new FakeSocket();
    const errs: string[] = [];
    const big = openVoiceStream({
        url: 'ws://x',
        signal: new AbortController().signal,
        onText: () => undefined,
        onError: (e) => errs.push(e.message),
        createSocket: () => s2,
    });
    big.feed(new Float32Array(SPEECH_MAX_BYTES / 4 + 16));
    ok('more than 5 minutes queued fails', /five minutes/.test(errs[0] ?? ''), j(errs));

    const s3 = new FakeSocket();
    const errs3: string[] = [];
    const late = openVoiceStream({
        url: 'ws://x',
        signal: new AbortController().signal,
        onText: () => undefined,
        onError: (e) => errs3.push(e.message),
        createSocket: () => s3,
        responseMs: 20,
    });
    void late;
    await new Promise((r) => setTimeout(r, 40));
    ok('a silent server times out', /stopped responding/.test(errs3[0] ?? ''), j(errs3));

    const s4 = new FakeSocket();
    const errs4: string[] = [];
    const abort = new AbortController();
    openVoiceStream({
        url: 'ws://x',
        signal: abort.signal,
        onText: () => undefined,
        onError: (e) => errs4.push(e.message),
        createSocket: () => s4,
    });
    abort.abort();
    ok('an abort closes quietly', s4.closed && errs4.length === 0);

    const s5 = new FakeSocket();
    const errs5: string[] = [];
    openVoiceStream({
        url: 'ws://x',
        signal: new AbortController().signal,
        onText: () => undefined,
        onError: (e) => errs5.push(e.message),
        createSocket: () => s5,
    });
    s5.emit('message', { type: 'error', message: 'Live transcription failed. Please try recording again.' });
    const s6 = new FakeSocket();
    const errs6: Error[] = [];
    const dying = openVoiceStream({
        url: 'ws://x',
        signal: new AbortController().signal,
        onText: () => undefined,
        onError: (e) => errs6.push(e),
        createSocket: () => s6,
    });
    s6.emit('open');
    s6.emit('message', { type: 'ready' });
    const lost = dying.finish().catch((e: Error) => e);
    s6.emit('message', { type: 'error', code: 'engine', message: 'The speech engine stopped.' });
    ok(
        'an engine failure keeps its kind, while recording and at the end',
        errs6[0] instanceof VoiceEngineError && (await lost) instanceof VoiceEngineError
    );
    ok('a server error is reported', errs5[0] === 'Live transcription failed. Please try recording again.');
}

/* ---------------- Where the transcript lands ---------------- */
{
    const draft = (text: string, at: number) => ({ ownerKey: 'o', text, selection: { start: at, end: at } });
    const c1 = resolveTranscriptCommit(draft('', 0), draft('', 0), ' hello world ', 'en');
    ok(
        'an empty draft takes the trimmed text',
        c1.kind === 'commit' && c1.text === 'hello world' && c1.selection.end === 11
    );
    const c2 = resolveTranscriptCommit(draft('Fix the', 7), draft('Fix the', 7), 'button', 'en');
    ok('a space goes before words after a word', c2.kind === 'commit' && c2.text === 'Fix the button', j(c2));
    const c3 = resolveTranscriptCommit(draft('Fix  now', 4), draft('Fix  now', 4), 'it', 'en');
    ok('no extra spaces between spaces', c3.kind === 'commit' && c3.text === 'Fix it now', j(c3));
    const c4 = resolveTranscriptCommit(draft('ab', 1), draft('ab', 1), 'x', 'ja');
    ok('no spaces in Japanese', c4.kind === 'commit' && c4.text === 'axb', j(c4));
    const c5 = resolveTranscriptCommit(draft('Hello ', 6), draft('Hello [file] ', 6), 'there', 'en');
    ok(
        'an edit while recording is kept, the text goes after it',
        c5.kind === 'commit' && c5.text === 'Hello [file] there',
        j(c5)
    );
    ok(
        'another draft is stale',
        resolveTranscriptCommit(draft('', 0), { ...draft('', 0), ownerKey: 'x' }, 'a', 'en').kind === 'stale'
    );
    ok('a gone draft is stale', resolveTranscriptCommit(draft('', 0), null, 'a', 'en').kind === 'stale');
    ok('nothing said is empty', resolveTranscriptCommit(draft('', 0), draft('', 0), '  ', 'en').kind === 'empty');
    ok('a position before an insertion stays', mapDraftPosition('abc', 'aXbc', 0) === 0);
    ok('a position at an insertion goes after it', mapDraftPosition('abc', 'aXbc', 1) === 2);
    ok('repeated text: still after the insertion', mapDraftPosition('aa', 'aaa', 1) === 2);
    ok('a position after an insertion moves', mapDraftPosition('abc', 'aXbc', 3) === 4);
}

/* ---------------- The controller ---------------- */
{
    /**
     * A controller with fakes.
     * @param o what the fakes do
     */
    const rig = (
        o: {
            prepare?: () => Promise<PreparedTranscription>;
            micError?: unknown;
            text?: string;
            draft?: { text: string; selection: { start: number; end: number } } | null;
        } = {}
    ) => {
        resetVoiceLocksForTests();
        const states: VoiceState[] = [];
        const calls: string[] = [];
        let draft = o.draft === undefined ? { text: '', selection: { start: 0, end: 0 } } : o.draft;
        let committed = '';
        const recorder: VoiceRecorder = {
            prepare: async () => {
                calls.push('prepare');
                if (o.micError) throw o.micError;
            },
            record: (limit) => calls.push(`record:${limit}`),
            stop: async () => void calls.push('stop'),
            release: () => void calls.push('release'),
        };
        const controller = new VoiceController({
            recorder,
            getTranscriber: () => ({
                prepare:
                    o.prepare ??
                    (async () => ({
                        locale: 'en',
                        transcribe: async () => o.text ?? 'hello world',
                    })),
            }),
            readDraft: () => (draft ? { ownerKey: 'k', ...draft } : null),
            commitDraft: (text) => {
                committed = text;
                draft = { text, selection: { start: text.length, end: text.length } };
            },
            onStateChange: (s) => states.push(s),
        });
        return { controller, states, calls, committed: () => committed, setDraft: (d: typeof draft) => (draft = d) };
    };
    {
        const r = rig();
        await r.controller.start();
        ok(
            'start: preparing then recording, with the 5-minute limit',
            j(r.states.map((s) => s.phase)) === j(['preparing', 'recording']) &&
                r.calls.includes(`record:${VOICE_RECORDING_LIMIT_SECONDS}`),
            j(r.calls)
        );
        ok('recording blocks submission', voiceBlocksSubmission(r.controller.current));
        await r.controller.stop();
        ok(
            'stop: transcribing then idle, the text in the draft',
            j(r.states.map((s) => s.phase).slice(2)) === j(['transcribing', 'idle']) && r.committed() === 'hello world'
        );
        ok('the microphone is released after', r.calls.includes('release'));
        ok('idle does not block submission', !voiceBlocksSubmission(r.controller.current));
    }
    {
        const r = rig();
        await r.controller.start();
        r.controller.cancel();
        ok(
            'cancel while recording: idle, nothing committed',
            r.controller.current.phase === 'idle' && r.committed() === ''
        );
    }
    {
        const r = rig({ micError: Object.assign(new Error('denied'), { name: 'NotAllowedError' }) });
        await r.controller.start();
        ok('a denied microphone is microphone-blocked', r.controller.current.errorCode === 'microphone-blocked');
    }
    {
        const r = rig({ text: '   ' });
        await r.controller.start();
        await r.controller.stop();
        ok('silence is no-speech', r.controller.current.errorCode === 'no-speech');
    }
    {
        const r = rig({
            prepare: async () => {
                throw new VoiceTranscriptionError('unavailable', 'Voice input is off.', 'settings');
            },
        });
        await r.controller.start();
        ok(
            'voice off: unavailable with a Settings action',
            r.controller.current.errorCode === 'unavailable' && r.controller.current.errorAction === 'settings'
        );
    }
    {
        const r = rig({ draft: null });
        await r.controller.start();
        ok('no draft: draft-unavailable', r.controller.current.errorCode === 'draft-unavailable');
    }
    {
        let fails = true;
        const r = rig({
            prepare: async () => ({
                locale: 'en',
                transcribe: async () => {
                    if (fails) throw new Error('server down');
                    return 'second try';
                },
            }),
        });
        await r.controller.start();
        await r.controller.stop();
        ok('a failed one-shot is transcription-failed', r.controller.current.errorCode === 'transcription-failed');
        fails = false;
        const prepares = r.calls.filter((c) => c === 'prepare').length;
        await r.controller.start();
        ok(
            'Retry transcribes the same recording without recording again',
            r.committed() === 'second try' && r.calls.filter((c) => c === 'prepare').length === prepares,
            j(r.calls)
        );
    }
    {
        const message = 'The speech engine stopped. Install it from https://example.com/x.exe, then restart.';
        const r = rig({
            prepare: async () => ({
                locale: 'en',
                transcribe: async () => '',
                streaming: { finish: () => Promise.reject(new VoiceEngineError(message)) },
            }),
        });
        await r.controller.start();
        await r.controller.stop();
        const s = r.controller.current;
        ok(
            'an engine failure at the end: engine-failed, the whole message, try again',
            s.errorCode === 'engine-failed' && s.error === message && s.errorAction === 'retry',
            j(s)
        );
        ok(
            'its link is split out, without the punctuation after it',
            j(messageParts(message)) ===
                j([
                    { text: 'The speech engine stopped. Install it from ' },
                    { text: 'example.com/x.exe', href: 'https://example.com/x.exe' },
                    { text: ', then restart.' },
                ]),
            j(messageParts(message))
        );
        ok('a message without links is one part', messageParts('Try again.').length === 1);

        // Settings › Voice and the setup show why voice input is unavailable with the same links. Their modules read
        // the page's theme as they load.
        Object.assign(globalThis, {
            document: { cookie: '', documentElement: { classList: { contains: () => false } } },
            matchMedia: () => ({ matches: false, addEventListener: () => {} }),
        });
        const { TRPCProvider, trpcClient } = await import('#src/client/lib/trpc.ts');
        const { default: VoiceSettingsSection } = await import('#src/client/speech/voice-settings.tsx');
        const { LinkedMessage } = await import('#src/client/speech/voice-ui.tsx');
        const runtime = mkdtempSync(join(tmpdir(), 'forge-voice-client-'));
        mkdirSync(join(runtime, 'node_modules', 'transcribe-cpp'), { recursive: true });
        writeFileSync(join(runtime, 'node_modules', 'transcribe-cpp', 'package.json'), '{}');
        const missing = speechUnavailable({
            runtime,
            platform: 'win32',
            architecture: 'x64',
            bunHost: false,
            vcRuntime: false,
        })!;
        rmSync(runtime, { recursive: true, force: true });
        const link = /<a href="https:\/\/aka\.ms\/vc14\/vc_redist\.x64\.exe" target="_blank"[^>]*>aka\.ms\/vc14/;
        /**
         * Renders a piece of Settings with the voice status already loaded.
         * @param el the piece
         * @param status the server's answer
         */
        const render = (el: React.ReactElement, status: object) => {
            const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
            const trpc = createTRPCOptionsProxy<ForgeRouter>({ client: trpcClient, queryClient: qc });
            qc.setQueryData(trpc.voice.status.queryKey(), status as never);
            return renderToStaticMarkup(
                React.createElement(
                    QueryClientProvider,
                    { client: qc },
                    React.createElement(TRPCProvider, { trpcClient, queryClient: qc, children: el })
                )
            );
        };
        const settings = render(React.createElement(VoiceSettingsSection), {
            enabled: false,
            supported: false,
            ...missing,
        });
        ok('Settings › Voice: the missing runtime is a link', link.test(settings), settings.slice(0, 800));
        const npm = render(React.createElement(VoiceSettingsSection), {
            enabled: false,
            supported: false,
            reason: 'Voice input needs the desktop app.',
            needsDesktopApp: true,
        });
        ok('Settings › Voice: another reason stays text', npm.includes('needs the desktop app.') && !link.test(npm));
        const note = renderToStaticMarkup(React.createElement(LinkedMessage, { text: missing.reason }));
        ok('the link leaves out the comma after it', note.includes('x64.exe</a>, then restart'), note);
    }
    {
        const r = rig();
        await r.controller.start();
        r.controller.interrupt('The microphone disconnected.', 'microphone-disconnected');
        ok('an interruption is an error with its code', r.controller.current.errorCode === 'microphone-disconnected');
    }
    {
        resetVoiceLocksForTests();
        const a = rig();
        await a.controller.start();
        // A second controller while the first holds the microphone (rig() resets the locks, so build it by hand).
        const states: VoiceState[] = [];
        const b = new VoiceController({
            recorder: { prepare: async () => {}, record: () => {}, stop: async () => {}, release: () => {} },
            getTranscriber: () => ({ prepare: async () => ({ locale: 'en', transcribe: async () => '' }) }),
            readDraft: () => ({ ownerKey: 'b', text: '', selection: { start: 0, end: 0 } }),
            commitDraft: () => {},
            onStateChange: (s) => states.push(s),
        });
        await b.start();
        ok('one microphone: a second recording is already-recording', b.current.errorCode === 'already-recording');
        a.controller.cancel();
    }
}

/* ---------------- The session ---------------- */
{
    resetVoiceLocksForTests();
    let hooks!: VoicePlatformHooks;
    let resolveFinal: (t: string) => void = () => {};
    const session = new VoiceSession((h) => {
        hooks = h;
        return {
            recorder: { prepare: async () => {}, record: () => {}, stop: async () => {}, release: () => {} },
            transcriber: {
                prepare: async () => ({
                    locale: 'en',
                    transcribe: async () => '',
                    streaming: { finish: () => new Promise<string>((r) => (resolveFinal = r)) },
                }),
            },
        };
    });
    const drafts: Record<string, string> = { a: '', b: '' };
    /**
     * A target.
     * @param key its owner key
     */
    const target = (key: string): VoiceTarget => ({
        ownerKey: key,
        label: key,
        open: null,
        readDraft: () => ({ text: drafts[key] ?? '', selection: { start: 0, end: 0 } }),
        commitDraft: (text) => (drafts[key] = text),
    });
    await session.start(target('a'));
    ok('the recording belongs to its target', session.ownerKey === 'a' && session.state.phase === 'recording');
    await session.start(target('b'));
    ok('another target cannot start while one records', session.ownerKey === 'a');
    hooks.onText({ committed: 'one two', tentative: 'three' });
    ok('live text reaches the preview', session.getActivity().preview?.tentative === 'three');
    session.ownerChanged('a');
    ok('a recording stops when its editor shows another draft', session.state.phase === 'idle');

    await session.start(target('b'));
    session.ownerChanged('a');
    ok("another editor's change leaves it running", session.state.phase === 'recording');
    let sent = '';
    ok(
        'Send while dictating is queued',
        session.queueSubmission('b', () => (sent = drafts.b!))
    );
    await tick();
    resolveFinal('queued words');
    await tick();
    await tick();
    ok('the queued Send runs after the text is in', sent === 'queued words', j({ sent, drafts }));

    await session.start(target('a'));
    hooks.onLimit();
    await tick();
    ok('the 5-minute limit finishes the recording', session.state.phase === 'transcribing');
    resolveFinal('at the limit');
    await tick();
    await tick();
    ok('the limited recording still commits', drafts.a === 'at the limit' && session.state.phase === 'idle');
    session.dispose();
}

/* ---------------- Shortcut modes ---------------- */
{
    ok('toggle never finishes on release', !finishesOnRelease('toggle', 5_000));
    ok('hold always does', finishesOnRelease('hold', 10));
    ok('auto: a tap toggles', !finishesOnRelease('auto', 120));
    ok('auto: a hold finishes on release', finishesOnRelease('auto', 400));
}

/* ---------------- Model browser ---------------- */
{
    /**
     * A model.
     * @param id its id
     * @param o its fields
     */
    const m = (id: string, o: Partial<SpeechModelInfo> = {}): SpeechModelInfo => ({
        id,
        name: id,
        description: '',
        size: 100,
        languages: ['en'],
        license: 'MIT',
        licenseUrl: 'https://opensource.org/license/mit',
        supportsStreaming: false,
        supportsLanguageDetection: false,
        supportsTranslation: false,
        active: false,
        state: 'downloadable',
        ...o,
    });
    const models = [
        m('big', { size: 900 }),
        m('small', { size: 50, languages: ['en', 'de'] }),
        m('mine', { active: true, state: 'installed' }),
        m('have', { state: 'installed' }),
    ];
    const base = { search: '', languages: [], downloadedOnly: false, accuracyLanguage: 'en', tier: undefined };
    ok(
        'Recommended: selected, installed, then the rest',
        j(
            browseSpeechModels(models, { ...base, sort: 'recommended' })
                .map((x) => x.id)
                .slice(0, 2)
        ) === j(['mine', 'have'])
    );
    ok('Smallest first', browseSpeechModels(models, { ...base, sort: 'size' })[0]!.id === 'small');
    ok(
        'language filter',
        j(browseSpeechModels(models, { ...base, sort: 'size', languages: ['de'] }).map((x) => x.id)) === j(['small'])
    );
    ok(
        'downloaded only',
        browseSpeechModels(models, { ...base, sort: 'size', downloadedOnly: true }).every(
            (x) => x.state === 'installed'
        )
    );
    ok('search', browseSpeechModels(models, { ...base, sort: 'size', search: 'BIG' })[0]?.id === 'big');
}

if (failed) {
    console.log(`\n${failed} failed`);
    process.exit(1);
}
console.log('\nall voice client checks passed');
