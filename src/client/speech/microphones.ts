/**
 * Which microphone voice input records from: the person keeps an
 * ordered list in Settings › Voice and a recording uses the first one that is plugged in. "System default" is always
 * in the list and always counts as plugged in. Devices seen for the first time join right below System default. The
 * list is saved with the Voice settings (forge.json `voice.microphones`).
 *
 * The pure order functions come first (unit tested); the browser calls after them.
 */

/** One entry of the order: System default, or one device by its id (with the label it had when last seen). */
export type MicrophoneEntry = { kind: 'default' } | { kind: 'device'; deviceId: string; label: string };

/** A device as the browser lists it (labels stay empty until microphone permission). */
export interface BrowserMicrophone {
    deviceId: string;
    label: string;
}

/** The System default entry. */
export const SYSTEM_DEFAULT: MicrophoneEntry = { kind: 'default' };

/** Ids Chromium uses for the default and the Windows communications device: both mean System default here. */
const DEFAULT_ALIASES = new Set(['', 'default', 'communications']);

/**
 * Whether a device id stands for the system default (including the empty id shown before permission).
 * @param deviceId the id
 */
export function isDefaultDeviceId(deviceId: string): boolean {
    return DEFAULT_ALIASES.has(deviceId);
}

/**
 * An entry's key (`default` or `device:<id>`).
 * @param entry the entry
 */
export function microphoneKey(entry: MicrophoneEntry): string {
    return entry.kind === 'default' ? 'default' : `device:${entry.deviceId}`;
}

/**
 * The saved order, cleaned: no duplicates, exactly one System default (added last when missing).
 * @param saved the saved list (may be empty)
 */
export function microphoneOrder(saved: readonly MicrophoneEntry[]): MicrophoneEntry[] {
    const seen = new Set<string>();
    const order = saved.filter((entry) => {
        const key = microphoneKey(entry);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
    return seen.has('default') ? order : [...order, SYSTEM_DEFAULT];
}

/**
 * Adds devices seen for the first time directly below System default and refreshes the labels of known ones.
 * @param order the current order
 * @param devices what the browser lists now
 * @returns the same array when nothing changed (callers skip the save), else a new one
 */
export function rememberMicrophones(
    order: readonly MicrophoneEntry[],
    devices: readonly BrowserMicrophone[]
): readonly MicrophoneEntry[] {
    let next: MicrophoneEntry[] | null = null;
    let insertAt = order.findIndex((entry) => entry.kind === 'default') + 1;
    for (const device of devices) {
        if (!device.label || isDefaultDeviceId(device.deviceId)) continue;
        const list = next ?? order;
        const index = list.findIndex((entry) => entry.kind === 'device' && entry.deviceId === device.deviceId);
        const known = list[index];
        if (known?.kind === 'device' && known.label === device.label) continue;
        next ??= [...order];
        const entry: MicrophoneEntry = { kind: 'device', deviceId: device.deviceId, label: device.label };
        if (index >= 0) next[index] = entry;
        else next.splice(insertAt++, 0, entry);
    }
    return next ?? order;
}

/**
 * The first entry that is plugged in right now (System default always is). Before permission the browser hides
 * device ids, so the first saved entry is used as it is.
 * @param order the order
 * @param devices what the browser lists now
 */
export function preferredMicrophone(
    order: readonly MicrophoneEntry[],
    devices: readonly BrowserMicrophone[]
): MicrophoneEntry {
    if (devices.every((device) => !device.deviceId)) return order[0] ?? SYSTEM_DEFAULT;
    return (
        order.find(
            (entry) => entry.kind === 'default' || devices.some((device) => device.deviceId === entry.deviceId)
        ) ?? SYSTEM_DEFAULT
    );
}

/**
 * The device id to record from ('' for System default).
 * @param order the order
 * @param devices what the browser lists now
 */
export function preferredMicrophoneId(order: readonly MicrophoneEntry[], devices: readonly BrowserMicrophone[]) {
    const entry = preferredMicrophone(order, devices);
    return entry.kind === 'device' ? entry.deviceId : '';
}

/**
 * Moves an entry up (negative) or down (positive).
 * @param order the order
 * @param key the entry's key
 * @param steps how far
 */
export function moveMicrophone(order: readonly MicrophoneEntry[], key: string, steps: number): MicrophoneEntry[] {
    const from = order.findIndex((entry) => microphoneKey(entry) === key);
    const to = Math.max(0, Math.min(order.length - 1, from + steps));
    if (from < 0 || from === to) return [...order];
    const next = [...order];
    const [entry] = next.splice(from, 1);
    next.splice(to, 0, entry!);
    return next;
}

/**
 * Puts an entry first, adding it when it isn't listed yet (setup's microphone pick).
 * @param order the order
 * @param entry the entry
 */
export function preferMicrophone(order: readonly MicrophoneEntry[], entry: MicrophoneEntry): MicrophoneEntry[] {
    const key = microphoneKey(entry);
    const known = order.find((candidate) => microphoneKey(candidate) === key);
    return [known ?? entry, ...order.filter((candidate) => microphoneKey(candidate) !== key)];
}

/**
 * Removes a named device; System default stays.
 * @param order the order
 * @param key the entry's key
 */
export function forgetMicrophone(order: readonly MicrophoneEntry[], key: string): MicrophoneEntry[] {
    return key === 'default' ? [...order] : order.filter((entry) => microphoneKey(entry) !== key);
}

/* ---------------- Browser ---------------- */

/**
 * The audio inputs as the browser reports them (labels empty before permission).
 * @returns the devices; empty where there are no media devices
 */
export async function listAudioInputs(): Promise<BrowserMicrophone[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'audioinput').map(({ deviceId, label }) => ({ deviceId, label }));
}

/**
 * The audio inputs with a label each ("Microphone 2" before permission).
 * @returns the devices
 */
export async function listMicrophones(): Promise<BrowserMicrophone[]> {
    return (await listAudioInputs()).map(({ deviceId, label }, i) => ({
        deviceId,
        label: label || `Microphone ${i + 1}`,
    }));
}

/**
 * Opens the microphone: the chosen device, falling back to the default when it is gone.
 * @param deviceId the device ('' for System default)
 * @param signal aborts the request (the stream is stopped if it arrives late)
 * @returns the media stream
 */
export async function requestMicrophone(deviceId: string, signal?: AbortSignal): Promise<MediaStream> {
    let stream: MediaStream;
    try {
        stream = await navigator.mediaDevices.getUserMedia({
            audio: deviceId ? { deviceId: { exact: deviceId } } : true,
        });
    } catch (e) {
        const name = (e as { name?: string })?.name;
        if (!deviceId || (name !== 'OverconstrainedError' && name !== 'NotFoundError')) throw e;
        signal?.throwIfAborted();
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    }
    if (signal?.aborted) {
        for (const track of stream.getTracks()) track.stop();
        signal.throwIfAborted();
    }
    return stream;
}
