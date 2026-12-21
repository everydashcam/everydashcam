// Automatic playback level: the signal processing, free of Web Audio types so
// it runs in unit tests. leveler-worklet.ts hosts it on the audio thread.
//
// Two stages. The leveler measures perceived loudness and moves one gain towards
// a common target: quickly down, slowly up, so the change itself is not heard.
// The limiter behind it looks ahead and holds every sample under a fixed
// ceiling, whatever the leveler asked for, so a boost can never clip.
//
// One instance spans consecutive clips of a trip. The gain carries over a file
// boundary instead of starting again, which is what keeps clips even.

/** Loudness (LUFS) that playback settles at: below typical music mastering, so
 *  engine and wind noise stays comfortable. */
const TARGET_LUFS = -18;
const MAX_BOOST_DB = 20;
const MAX_CUT_DB = -20;
/** Below this there is nothing to level (pause, muted camera, no microphone):
 *  the gain holds, so silence is not boosted into noise. */
const GATE_LUFS = -60;
const LOUDNESS_WINDOW_SEC = 1.5;
/** A second, fast measurement catches a sudden loud sound, such as a loud clip
 *  after a boosted quiet one. It may exceed the target by this much, so a short
 *  horn or bump still stands out. */
const BURST_WINDOW_SEC = 0.1;
const BURST_HEADROOM_DB = 6;
const FALL_TIME_SEC = 0.08;
const RISE_DB_PER_SEC = 3;

/** Highest output sample: -1 dBFS leaves room for peaks between samples. */
export const CEILING = 10 ** (-1 / 20);
const LOOKAHEAD_SEC = 0.005;
const RELEASE_SEC = 0.15;

interface Biquad {
    b0: number;
    b1: number;
    b2: number;
    a1: number;
    a2: number;
}

/** K-weighting of ITU-R BS.1770 for any sample rate: a shelf for the ear's
 *  sensitivity, then a high-pass that keeps road rumble from dominating. */
function kWeighting(sampleRate: number): [Biquad, Biquad] {
    const shelfK = Math.tan((Math.PI * 1681.974450955533) / sampleRate);
    const shelfQ = 0.7071752369554196;
    const high = 10 ** (3.999843853973347 / 20);
    const band = high ** 0.4996667741545416;
    const shelfA0 = 1 + shelfK / shelfQ + shelfK ** 2;
    const passK = Math.tan((Math.PI * 38.13547087602444) / sampleRate);
    const passQ = 0.5003270373238773;
    const passA0 = 1 + passK / passQ + passK ** 2;
    return [
        {
            b0: (high + (band * shelfK) / shelfQ + shelfK ** 2) / shelfA0,
            b1: (2 * (shelfK ** 2 - high)) / shelfA0,
            b2: (high - (band * shelfK) / shelfQ + shelfK ** 2) / shelfA0,
            a1: (2 * (shelfK ** 2 - 1)) / shelfA0,
            a2: (1 - shelfK / shelfQ + shelfK ** 2) / shelfA0,
        },
        {
            b0: 1,
            b1: -2,
            b2: 1,
            a1: (2 * (passK ** 2 - 1)) / passA0,
            a2: (1 - passK / passQ + passK ** 2) / passA0,
        },
    ];
}

const toLufs = (power: number): number => -0.691 + 10 * Math.log10(power);
const toPower = (lufs: number): number => 10 ** ((lufs + 0.691) / 10);

export class Leveler {
    private readonly filters: [Biquad, Biquad];
    /** Two delay registers per filter, four per channel. */
    private readonly filterState: Float64Array;
    private loudnessPower = toPower(TARGET_LUFS);
    private burstPower = 0;
    private gainDb = 0;

    /** Look-ahead length in samples; also the added delay plus one. */
    private readonly span: number;
    private readonly releaseStep: number;
    private readonly delay: Float32Array[];
    /** Gain each sample in the look-ahead needs to stay under the ceiling, as a
     *  monotonic queue whose head is the smallest. */
    private readonly queueGain: Float64Array;
    private readonly queueIndex: Float64Array;
    private queueHead = 0;
    private queueSize = 0;
    private envelope = 1;
    /** Recent envelope values. Their average ramps the gain down in time for
     *  the peak, and never exceeds what that peak needs. */
    private readonly smoothing: Float64Array;
    private smoothingSum: number;
    private position = 0;
    private sampleIndex = 0;
    private silentSamples = 0;

    constructor(
        private readonly sampleRate: number,
        private readonly channels: number,
    ) {
        this.filters = kWeighting(sampleRate);
        this.filterState = new Float64Array(channels * 4);
        this.span = Math.max(1, Math.round(sampleRate * LOOKAHEAD_SEC));
        this.releaseStep = 1 - Math.exp(-1 / (sampleRate * RELEASE_SEC));
        this.delay = Array.from({ length: channels }, () => new Float32Array(this.span));
        this.queueGain = new Float64Array(this.span);
        this.queueIndex = new Float64Array(this.span);
        this.smoothing = new Float64Array(this.span).fill(1);
        this.smoothingSum = this.span;
    }

    get currentGainDb(): number {
        return this.gainDb;
    }

    /** Levels one block. Both arrays hold `channels` buffers of equal length. */
    process(input: readonly Float32Array[], output: readonly Float32Array[]): void {
        const frames = output[0]!.length;
        let isSilent = true;
        for (const samples of input) {
            for (let i = 0; i < frames && isSilent; i++) isSilent = samples[i] === 0;
        }
        this.silentSamples = isSilent ? this.silentSamples + frames : 0;
        if (this.silentSamples > this.span + frames) {
            // Paused: the look-ahead has drained, so there is nothing to compute.
            this.resetSignal();
            for (const samples of output) samples.fill(0);
            return;
        }
        const startGain = 10 ** (this.gainDb / 20);
        this.updateGain(this.measure(input, frames), frames / this.sampleRate);
        const step = (10 ** (this.gainDb / 20) - startGain) / frames;
        this.limit(input, output, frames, startGain, step);
    }

    private resetSignal(): void {
        this.filterState.fill(0);
        this.burstPower = 0;
        this.envelope = 1;
        this.smoothing.fill(1);
        this.smoothingSum = this.span;
        this.queueSize = 0;
    }

    /** K-weighted power of the block, summed over the channels. */
    private measure(input: readonly Float32Array[], frames: number): number {
        const [shelf, pass] = this.filters;
        const state = this.filterState;
        let sum = 0;
        for (let ch = 0; ch < this.channels; ch++) {
            const samples = input[ch]!;
            const at = ch * 4;
            let s1 = state[at]!;
            let s2 = state[at + 1]!;
            let p1 = state[at + 2]!;
            let p2 = state[at + 3]!;
            for (let i = 0; i < frames; i++) {
                const x = samples[i]!;
                const shelved = shelf.b0 * x + s1;
                s1 = shelf.b1 * x - shelf.a1 * shelved + s2;
                s2 = shelf.b2 * x - shelf.a2 * shelved;
                const weighted = pass.b0 * shelved + p1;
                p1 = pass.b1 * shelved - pass.a1 * weighted + p2;
                p2 = pass.b2 * shelved - pass.a2 * weighted;
                sum += weighted * weighted;
            }
            state[at] = s1;
            state[at + 1] = s2;
            state[at + 2] = p1;
            state[at + 3] = p2;
        }
        return sum / frames;
    }

    private updateGain(blockPower: number, seconds: number): void {
        if (!(blockPower > toPower(GATE_LUFS))) return;
        this.loudnessPower += (blockPower - this.loudnessPower) * (1 - Math.exp(-seconds / LOUDNESS_WINDOW_SEC));
        this.burstPower += (blockPower - this.burstPower) * (1 - Math.exp(-seconds / BURST_WINDOW_SEC));
        const loudness = Math.max(toLufs(this.loudnessPower), toLufs(this.burstPower) - BURST_HEADROOM_DB);
        const wanted = Math.max(MAX_CUT_DB, Math.min(MAX_BOOST_DB, TARGET_LUFS - loudness));
        const change = wanted - this.gainDb;
        this.gainDb +=
            change < 0
                ? change * (1 - Math.exp(-seconds / FALL_TIME_SEC))
                : Math.min(change, RISE_DB_PER_SEC * seconds);
    }

    private limit(
        input: readonly Float32Array[],
        output: readonly Float32Array[],
        frames: number,
        startGain: number,
        gainStep: number,
    ): void {
        const { span, delay, queueGain, queueIndex, smoothing } = this;
        for (let i = 0; i < frames; i++) {
            const gain = startGain + gainStep * (i + 1);
            let peak = 0;
            for (let ch = 0; ch < this.channels; ch++) {
                const value = input[ch]![i]! * gain;
                delay[ch]![this.position] = value;
                peak = Math.max(peak, Math.abs(value));
            }
            const needed = peak > CEILING ? CEILING / peak : 1;

            if (this.queueSize > 0 && queueIndex[this.queueHead]! <= this.sampleIndex - span) {
                this.queueHead = (this.queueHead + 1) % span;
                this.queueSize--;
            }
            while (this.queueSize > 0 && queueGain[(this.queueHead + this.queueSize - 1) % span]! >= needed) {
                this.queueSize--;
            }
            const tail = (this.queueHead + this.queueSize) % span;
            queueGain[tail] = needed;
            queueIndex[tail] = this.sampleIndex;
            this.queueSize++;

            const released = this.envelope + (1 - this.envelope) * this.releaseStep;
            this.envelope = Math.min(queueGain[this.queueHead]!, released);
            this.smoothingSum += this.envelope - smoothing[this.position]!;
            smoothing[this.position] = this.envelope;

            this.position = (this.position + 1) % span;
            this.sampleIndex++;
            // `position` now points at the oldest sample in the look-ahead.
            const reduction = Math.min(1, this.smoothingSum / span);
            for (let ch = 0; ch < this.channels; ch++) {
                const value = delay[ch]![this.position]! * reduction;
                // The average already keeps the peak under the ceiling; the clamp
                // only absorbs rounding.
                output[ch]![i] = Math.max(-CEILING, Math.min(CEILING, value));
            }
        }
    }
}
