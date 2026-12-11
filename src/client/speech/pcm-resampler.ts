/**
 * Microphone audio to the engine's format: any rate of 16 kHz or more, down to 16 kHz mono. A windowed-sinc low-pass filter runs before the
 * samples are picked, so speech above 8 kHz doesn't fold back as noise; the filter's history and the pick position
 * carry over from one capture block to the next, so blocks of any size give the same output as one long block.
 */

/** The engine's rate. */
export const PCM_TARGET_RATE = 16_000;

/** Filter length at rates above 16 kHz (odd: a symmetric filter with a center tap). */
const TAPS = 63;
/** Where the filter starts to roll off, in Hz (below the 8 kHz Nyquist limit of the output). */
const CUTOFF_HZ = 7_200;

/**
 * The low-pass filter's coefficients: a sinc at the cutoff, shaped by a Hamming window, normalized to unity gain.
 * @param inputRate the microphone's rate
 * @returns the coefficients (one tap of 1 when no resampling is needed)
 */
export function lowPassTaps(inputRate: number): Float64Array {
    if (inputRate === PCM_TARGET_RATE) return Float64Array.of(1);
    const taps = new Float64Array(TAPS);
    const center = (TAPS - 1) / 2;
    const fc = CUTOFF_HZ / inputRate;
    let total = 0;
    for (let i = 0; i < TAPS; i++) {
        const n = i - center;
        const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
        const hamming = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (TAPS - 1));
        taps[i] = sinc * hamming;
        total += taps[i]!;
    }
    for (let i = 0; i < TAPS; i++) taps[i] = taps[i]! / total;
    return taps;
}

/** Resamples a stream of mono blocks to 16 kHz, keeping its state between blocks. */
export class PcmResampler {
    /** Input samples per output sample (3 for 48 kHz). */
    readonly step: number;
    private readonly taps: Float64Array;
    /** The last `taps.length` input samples, as a ring. */
    private readonly ring: Float32Array;
    private head = 0;
    /** Input samples since the last picked one (fractional steps carry over). */
    private due = 0;

    /**
     * @param inputRate the microphone's rate (16 kHz or more)
     * @throws when the rate is below 16 kHz
     */
    constructor(inputRate: number) {
        if (!(inputRate >= PCM_TARGET_RATE)) throw new Error('The microphone must record at 16 kHz or more.');
        this.step = inputRate / PCM_TARGET_RATE;
        this.taps = lowPassTaps(inputRate);
        this.ring = new Float32Array(this.taps.length);
    }

    /**
     * Feeds one block.
     * @param block mono samples at the input rate
     * @returns the 16 kHz samples it completes (clamped to -1…1)
     */
    push(block: Float32Array): Float32Array {
        const out = new Float32Array(Math.ceil((block.length + this.due + 1) / this.step));
        let produced = 0;
        const size = this.ring.length;
        for (let s = 0; s < block.length; s++) {
            this.ring[this.head] = block[s]!;
            this.due += 1;
            if (this.due >= this.step) {
                this.due -= this.step;
                let sum = 0;
                // Newest sample first: tap k weighs the sample k places back.
                for (let k = 0, at = this.head; k < size; k++, at = at === 0 ? size - 1 : at - 1)
                    sum += this.ring[at]! * this.taps[k]!;
                out[produced++] = sum > 1 ? 1 : sum < -1 ? -1 : sum;
            }
            this.head = this.head + 1 === size ? 0 : this.head + 1;
        }
        return out.subarray(0, produced).slice();
    }

    /**
     * Drains the filter at the end of a recording (its delay holds the last few milliseconds).
     * @returns the remaining samples
     */
    flush(): Float32Array {
        return this.ring.length === 1 ? new Float32Array(0) : this.push(new Float32Array(this.ring.length - 1));
    }
}
