import { join, resolve } from 'node:path';
import { TRPCError } from '@trpc/server';
import type { WebSocket } from 'ws';
import { decodeSpeechPcmRequest, type SpeechStreamCommand } from '#src/shared/speech.ts';
import type { ForgeContext } from '../context.ts';
import { speechUnavailable } from './platform.ts';
import { SpeechError, SpeechService, type SpeechServiceOptions, type VoiceSettingsAccess } from './service.ts';
import { transcriptionOptions, VoiceSettings, type VoiceSettingsPatch } from './settings.ts';
import { SpeechModelStore } from './store.ts';
import { runSpeechSocket } from './stream.ts';

/**
 * Voice input's wiring into the local server: where the engine and the models live, the
 * service created on first use, the `/ws/voice` socket, the one-shot route and the switch.
 */

/**
 * Set by the desktop app: the folder whose `node_modules` holds the speech engine (`transcribe-cpp`, its platform
 * libraries and `koffi`). This package has none of them, so without it voice input says it needs the desktop app.
 */
export const RUNTIME_ENV = 'RPFORGE_SPEECH_RUNTIME';

/** Set by the desktop app: its Electron `userData` folder, where models are installed. */
export const USER_DATA_ENV = 'RPFORGE_USER_DATA';

/**
 * The speech engine's folder, or undefined outside the desktop app.
 * @param env the environment
 */
export function speechRuntimeDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const given = env[RUNTIME_ENV]?.trim();
    return given ? resolve(given) : undefined;
}

/**
 * Where voice models are installed: `speech/models` in the desktop app's userData (never %TEMP%; partial files sit
 * beside the final ones). The rpf home stands in when the app didn't say, though nothing downloads there without it.
 * @param home the rpf home
 * @param env the environment
 */
export function speechModelsDir(home: string, env: NodeJS.ProcessEnv = process.env): string {
    const userData = env[USER_DATA_ENV]?.trim();
    return join(userData ? resolve(userData) : home, 'speech', 'models');
}

/** The service of each server run, created on first use. */
const services = new WeakMap<ForgeContext, SpeechService>();

/**
 * The Voice settings through the server's settings store (forge.json `voice`).
 * @param ctx the server context
 */
export function voiceSettingsAccess(ctx: ForgeContext): VoiceSettingsAccess {
    return {
        read: () => ctx.settings.read().voice,
        update: (fn) => {
            const next = ctx.settings.update((s) => fn(s.voice));
            ctx.bus.emit({ type: 'settings' });
            return next.voice;
        },
    };
}

/**
 * The context's speech service, created on first use. Creating it opens the model store (stale partial files are
 * removed) and nothing else: workers start only for recordings, model loads and GPU discovery, and those refuse while
 * voice is off.
 * @param ctx the server context
 * @param parts parts to swap on creation (tests: a store, a fake worker)
 */
export function speechFor(ctx: ForgeContext, parts: Partial<SpeechServiceOptions> = {}): SpeechService {
    let service = services.get(ctx);
    if (!service) {
        const runtime = speechRuntimeDir();
        service = new SpeechService({
            settings: voiceSettingsAccess(ctx),
            store: parts.store ?? new SpeechModelStore({ directory: speechModelsDir(ctx.core.home) }),
            unavailable: speechUnavailable({ runtime }),
            worker: { runtime },
            log: (line) => process.stdout.write(`${line}\n`),
            ...parts,
        });
        services.set(ctx, service);
    }
    return service;
}

/**
 * The Voice settings as the browser reads them: off when voice input can't run in this Forge, so `rpf forge` from npm
 * shows no mic although the desktop app, which shares forge.json, has it on.
 * @param ctx the server context
 */
export function clientVoiceSettings(ctx: ForgeContext): VoiceSettings {
    const settings = voiceSettingsAccess(ctx).read();
    return { ...settings, enabled: settings.enabled && speechFor(ctx).available };
}

/**
 * Stops the context's speech service if it was ever created (server close).
 * @param ctx the server context
 */
export async function closeSpeech(ctx: ForgeContext): Promise<void> {
    const service = services.get(ctx);
    services.delete(ctx);
    await service?.close();
}

/**
 * Serves an accepted `/ws/voice` socket (index.ts checked the origin and the run cookie, as for the terminals).
 * @param ctx the server context
 * @param socket the socket
 */
export function handleVoiceSocket(ctx: ForgeContext, socket: WebSocket): Promise<void> {
    return runSpeechSocket(socket, {
        startStream: (command: Extract<SpeechStreamCommand, { type: 'start' }>) =>
            speechFor(ctx).startStream(transcriptionOptions(voiceSettingsAccess(ctx).read(), command.options)),
        log: (line) => process.stdout.write(`${line}\n`),
    });
}

/**
 * The one-shot route (`POST /api/voice/transcribe`): a whole recording in one body (decodeSpeechPcmRequest).
 * @param ctx the server context
 * @param body the request body
 * @returns the HTTP status and JSON body (`{ text }`, or `{ code, message }`)
 */
export async function transcribeRequest(
    ctx: ForgeContext,
    body: Uint8Array
): Promise<{ status: 200 | 400 | 409 | 412 | 500; json: Record<string, unknown> }> {
    let decoded: ReturnType<typeof decodeSpeechPcmRequest>;
    try {
        decoded = decodeSpeechPcmRequest(body);
    } catch {
        return { status: 400, json: { code: 'invalid_audio', message: 'Invalid speech request.' } };
    }
    try {
        const options = transcriptionOptions(voiceSettingsAccess(ctx).read(), decoded.options);
        return { status: 200, json: { text: await speechFor(ctx).transcribe(decoded.pcm, options) } };
    } catch (e) {
        if (!(e instanceof SpeechError)) return { status: 500, json: { code: 'failed', message: String(e) } };
        const status =
            e.code === 'busy'
                ? 409
                : e.code === 'invalid-audio'
                  ? 400
                  : e.code === 'failed' || e.code === 'engine'
                    ? 500
                    : 412;
        return { status, json: { code: e.code, message: e.message } };
    }
}

/**
 * Turns voice input on: only once the pack (the selected model and Silero) is installed and verified.
 * @param ctx the server context
 * @throws PRECONDITION_FAILED naming what is missing
 */
export async function enableVoice(ctx: ForgeContext): Promise<void> {
    const problem = await speechFor(ctx).packProblem();
    if (problem) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: problem });
    voiceSettingsAccess(ctx).update((v) => {
        v.enabled = true;
    });
}

/**
 * Turns voice input off: the model unloads, the files stay.
 * @param ctx the server context
 */
export async function disableVoice(ctx: ForgeContext): Promise<void> {
    voiceSettingsAccess(ctx).update((v) => {
        v.enabled = false;
    });
    await services.get(ctx)?.unload();
}

/**
 * Removes the voice pack (every model file and Silero) and turns voice off.
 * @param ctx the server context
 */
export async function removeVoicePack(ctx: ForgeContext): Promise<void> {
    await disableVoice(ctx);
    await speechFor(ctx).removePack();
}

/**
 * Saves Settings › Voice changes (not the switch or the model: those have their own procedures).
 * @param ctx the server context
 * @param patch the changes
 * @returns the settings
 */
export function updateVoiceSettings(ctx: ForgeContext, patch: VoiceSettingsPatch): VoiceSettings {
    voiceSettingsAccess(ctx).update((v) => {
        Object.assign(v, patch);
    });
    return clientVoiceSettings(ctx);
}

/**
 * Runs a voice call, turning speech errors into readable tRPC errors.
 * @param fn the call
 */
export async function voiceCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (e) {
        if (e instanceof TRPCError || !(e instanceof SpeechError)) throw e;
        const code =
            e.code === 'busy'
                ? 'CONFLICT'
                : e.code === 'invalid-audio'
                  ? 'BAD_REQUEST'
                  : e.code === 'model-not-found'
                    ? 'NOT_FOUND'
                    : e.code === 'failed' || e.code === 'engine'
                      ? 'INTERNAL_SERVER_ERROR'
                      : 'PRECONDITION_FAILED';
        throw new TRPCError({ code, message: e.message, cause: e });
    }
}
