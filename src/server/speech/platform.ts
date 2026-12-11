import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The platforms the desktop app ships the speech engine for. */
const SUPPORTED_PLATFORMS = new Set(['win32-x64', 'darwin-arm64']);

/** Where Microsoft keeps the newest Visual C++ runtime. */
const VC_RUNTIME_URL = 'https://aka.ms/vc14/vc_redist.x64.exe';
/**
 * The toolset the engine's Windows libraries were linked with (transcribe-cpp 0.4.1). The installed runtime must be at
 * least as new; an older one often works, and otherwise crashes the engine with nothing that points at the cause.
 */
const ENGINE_TOOLSET = [14, 44] as const;

/** Why voice input can't run here. */
export interface SpeechUnavailable {
    /** A sentence for Settings. */
    reason: string;
    /** The desktop app would have it (this Forge was started by the npm command). */
    needsDesktopApp: boolean;
}

/**
 * Whether the speech engine exists for a platform.
 * @param platform `process.platform`
 * @param architecture `process.arch`
 */
export function isSpeechPlatformSupported(platform: string, architecture: string): boolean {
    return SUPPORTED_PLATFORMS.has(`${platform}-${architecture}`);
}

/**
 * Whether the Visual C++ runtime is installed. Most Windows machines have it; a clean one may not, and the engine's
 * libraries then fail to load with an error that names no file.
 */
function hasVcRuntime(): boolean {
    return ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'].every((f) => existsSync(systemFile(f)));
}

/**
 * A file of the Windows system folder.
 * @param name the file name
 */
function systemFile(name: string): string {
    return join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);
}

/**
 * The file version in a Windows executable or library, from its fixed version block (VS_FIXEDFILEINFO).
 * @param bytes the file
 * @returns `14.44.35211.0`, or null when it has none
 */
export function fileVersion(bytes: Buffer): string | null {
    // The block starts with its signature (0xFEEF04BD) and structure version (1.0), both little-endian.
    const at = bytes.indexOf(Buffer.from([0xbd, 0x04, 0xef, 0xfe, 0x00, 0x00, 0x01, 0x00]));
    if (at < 0 || at + 16 > bytes.length) return null;
    // The version's four numbers: the high word comes second in each half.
    return [at + 10, at + 8, at + 14, at + 12].map((i) => bytes.readUInt16LE(i)).join('.');
}

/**
 * The installed Visual C++ runtime's version, read from its library.
 * @returns the version, or null when it can't be read (or outside Windows)
 */
export function vcRuntimeVersion(): string | null {
    if (process.platform !== 'win32') return null;
    try {
        return fileVersion(readFileSync(systemFile('msvcp140.dll')));
    } catch {
        return null;
    }
}

/**
 * What to tell the person when the engine's process died or couldn't load the engine. An old Visual C++ runtime is
 * named as the likely cause only here, after a failure: voice input isn't refused for it.
 * @param vcVersion the installed Visual C++ runtime's version (null: unknown, or not Windows)
 */
export function engineFailureMessage(vcVersion: string | null): string {
    const [major = 0, minor = 0] = (vcVersion ?? '').split('.').map(Number);
    const old = major < ENGINE_TOOLSET[0] || (major === ENGINE_TOOLSET[0] && minor < ENGINE_TOOLSET[1]);
    if (vcVersion && old)
        return `The speech engine stopped. This PC’s Microsoft Visual C++ runtime (version ${vcVersion}) is older than the engine needs (${ENGINE_TOOLSET.join('.')} or newer). Install the current one from ${VC_RUNTIME_URL}, then restart React Portal Forge.`;
    return 'The speech engine stopped unexpectedly. Try again, or set Settings › Voice › Hardware to CPU.';
}

/**
 * Why voice input isn't available here, or null when it is: the platform has no engine, this Forge runs without the
 * desktop app (which carries the engine), or the app's engine files are gone.
 * @param o.runtime the engine's folder as the desktop app passed it (none: `rpf forge` from npm)
 * @param o.platform `process.platform`
 * @param o.architecture `process.arch`
 * @param o.bunHost whether this server runs on Bun: the worker's IPC carries audio with advanced serialization, which a
 *     Bun host doesn't speak (development only; the desktop app's server runs on Electron as Node)
 * @param o.vcRuntime whether Windows has the Visual C++ runtime the engine's libraries link to
 */
export function speechUnavailable(o: {
    runtime: string | undefined;
    platform?: string;
    architecture?: string;
    bunHost?: boolean;
    vcRuntime?: boolean;
}): SpeechUnavailable | null {
    const platform = o.platform ?? process.platform;
    const architecture = o.architecture ?? process.arch;
    if (!isSpeechPlatformSupported(platform, architecture))
        return {
            reason: `Voice input isn’t available on this system (${platform}-${architecture}): the speech engine runs on 64-bit Windows and on Macs with Apple silicon.`,
            needsDesktopApp: false,
        };
    if (!o.runtime)
        return {
            reason: 'Voice input needs the React Portal Forge desktop app. This Forge was started with rpf forge, which doesn’t include the speech engine.',
            needsDesktopApp: true,
        };
    if (o.bunHost ?? !!process.versions.bun)
        return { reason: 'Voice input can’t run while the Forge server runs on Bun.', needsDesktopApp: false };
    if (!existsSync(join(o.runtime, 'node_modules', 'transcribe-cpp', 'package.json')))
        return {
            reason: 'This installation’s speech engine files are missing. Reinstall React Portal Forge.',
            needsDesktopApp: false,
        };
    if (platform === 'win32' && !(o.vcRuntime ?? hasVcRuntime()))
        return {
            reason: `Voice input needs the Microsoft Visual C++ Redistributable (x64), which this computer doesn’t have. Install it from ${VC_RUNTIME_URL}, then restart React Portal Forge.`,
            needsDesktopApp: false,
        };
    return null;
}
