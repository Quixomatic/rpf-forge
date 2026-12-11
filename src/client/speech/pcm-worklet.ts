import { PCM_TARGET_RATE, PcmResampler } from './pcm-resampler';

/**
 * The capture AudioWorklet: mixes the microphone to mono, resamples it to 16 kHz Float32
 * (pcm-resampler.ts) and posts it in half-second blocks, plus a smoothed level every 50 ms for the waveform. It stops
 * itself at 5 minutes of audio (the limit everywhere) and says `limit`. Loaded by capture.ts as its own module
 * (Vite's `?worker&url`), so it has no imports beyond the resampler.
 *
 * Messages in: `start`, `stop`. Out: Float32Array blocks, numbers (the level, 0…1), `stopped`, `limit`.
 */

declare const sampleRate: number;
declare class AudioWorkletProcessor {
    readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: unknown): void;

/** The processor's registered name (capture.ts creates nodes by it). */
const NAME = 'forge-pcm-capture';
/** Samples per posted block: half a second at 16 kHz. */
const BLOCK = PCM_TARGET_RATE / 2;
/** 5 minutes of 16 kHz samples. */
const LIMIT = PCM_TARGET_RATE * 300;

/** Mono 16 kHz capture with a level meter. */
class PcmCapture extends AudioWorkletProcessor {
    private readonly resampler = new PcmResampler(sampleRate);
    private block = new Float32Array(BLOCK);
    private filled = 0;
    private total = 0;
    private on = false;
    private drained = false;
    private meterEnergy = 0;
    private meterCount = 0;
    private level = 0;

    constructor() {
        super();
        this.port.onmessage = ({ data }: MessageEvent) => {
            if (data === 'start') this.on = true;
            if (data === 'stop') {
                this.on = false;
                if (!this.drained) this.keep(this.resampler.flush());
                this.drained = true;
                if (this.filled) this.post();
                this.port.postMessage('stopped');
            }
        };
    }

    /** Posts the filled part of the block (transferred, not copied). */
    private post(): void {
        const out = this.block.slice(0, this.filled);
        this.port.postMessage(out, [out.buffer]);
        this.filled = 0;
    }

    /**
     * Adds 16 kHz samples to the block, stopping at the 5-minute limit.
     * @param samples the resampled samples
     */
    private keep(samples: Float32Array): void {
        for (let i = 0; i < samples.length; i++) {
            if (this.total >= LIMIT) {
                this.on = false;
                this.port.postMessage('limit');
                return;
            }
            this.block[this.filled++] = samples[i]!;
            this.total += 1;
            if (this.filled === BLOCK) this.post();
        }
    }

    /**
     * One render quantum.
     * @param inputs the node's inputs (the microphone's channels)
     * @returns true: keep the processor alive
     */
    process(inputs: Float32Array[][]): boolean {
        const channels = inputs[0];
        if (!this.on || !channels?.length || !channels[0]) return true;
        const mono = new Float32Array(channels[0].length);
        for (const channel of channels) for (let i = 0; i < mono.length; i++) mono[i]! += channel[i]! / channels.length;
        // The meter reports every 50 ms on its own, so the waveform doesn't wait for half-second blocks.
        for (let i = 0; i < mono.length; i++) {
            this.meterEnergy += mono[i]! * mono[i]!;
            this.meterCount += 1;
            if (this.meterCount >= sampleRate / 20) {
                const target = Math.min(1, Math.sqrt(this.meterEnergy / this.meterCount) * 4);
                // Rises quickly, falls slowly: brief peaks read as speech without a jumpy meter.
                const tau = target > this.level ? 0.075 : 0.2;
                this.level = target + (this.level - target) * Math.exp(-this.meterCount / sampleRate / tau);
                this.port.postMessage(this.level);
                this.meterEnergy = 0;
                this.meterCount = 0;
            }
        }
        this.keep(this.resampler.push(mono));
        return true;
    }
}

registerProcessor(NAME, PcmCapture);
