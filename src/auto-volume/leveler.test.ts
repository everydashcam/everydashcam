import { describe, expect, it } from "vitest";
import { CEILING, Leveler } from "./leveler.js";

const RATE = 48_000;
const BLOCK = 128;

interface Section {
    seconds: number;
    amplitude: number;
    hz?: number;
}

/** Plays stereo sine sections through one leveler, like consecutive clips. */
function play(sections: Section[], rate = RATE) {
    const leveler = new Leveler(rate, 2);
    const samples: number[] = [];
    const gains: number[] = [];
    let n = 0;
    for (const { seconds, amplitude, hz = 1000 } of sections) {
        for (let block = 0; block < Math.round((seconds * rate) / BLOCK); block++) {
            const input = Float32Array.from(
                { length: BLOCK },
                () => amplitude * Math.sin((2 * Math.PI * hz * n++) / rate),
            );
            const output = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
            leveler.process([input, input], output);
            for (const value of output[0]!) samples.push(value);
            gains.push(leveler.currentGainDb);
        }
    }
    return { samples, gains };
}

const peakOf = (samples: readonly number[]): number => samples.reduce((max, v) => Math.max(max, Math.abs(v)), 0);
const lastSecondPeak = (samples: readonly number[]): number => peakOf(samples.slice(-RATE));

describe("Leveler", () => {
    it("brings a quiet and a loud recording to the same level", () => {
        const quiet = lastSecondPeak(play([{ seconds: 15, amplitude: 0.03 }]).samples);
        const loud = lastSecondPeak(play([{ seconds: 15, amplitude: 0.8 }]).samples);
        expect(quiet).toBeGreaterThan(0.06);
        expect(loud).toBeLessThan(0.3);
        expect(20 * Math.log10(loud / quiet)).toBeCloseTo(0, 0);
    });

    it("never passes the ceiling when a full-scale sound follows a boosted quiet one", () => {
        const { samples, gains } = play([
            { seconds: 15, amplitude: 0.005 },
            { seconds: 2, amplitude: 1, hz: 997 },
            { seconds: 2, amplitude: 1, hz: 60 },
        ]);
        expect(Math.max(...gains), "the quiet part is boosted to the limit").toBeCloseTo(20, 1);
        expect(peakOf(samples)).toBeLessThanOrEqual(CEILING + 1e-6);
    });

    it("turns a loud clip after a boosted quiet one down within a quarter of a second", () => {
        const { samples } = play([
            { seconds: 15, amplitude: 0.025 },
            { seconds: 3, amplitude: 1 },
        ]);
        const settled = lastSecondPeak(samples);
        const soon = peakOf(samples.slice(15.25 * RATE, 15.35 * RATE));
        expect(20 * Math.log10(soon / settled), "dB above the settled level").toBeLessThan(7);
    });

    it("keeps the ceiling for input above full scale and single-sample peaks", () => {
        const leveler = new Leveler(RATE, 2);
        for (let block = 0; block < 400; block++) {
            const left = new Float32Array(BLOCK);
            const right = new Float32Array(BLOCK);
            left[(block * 37) % BLOCK] = block % 2 ? 3 : -3;
            right[(block * 11) % BLOCK] = 0.2;
            const output = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
            leveler.process([left, right], output);
            for (const channel of output) {
                expect(peakOf(Array.from(channel)), `block ${block}`).toBeLessThanOrEqual(CEILING + 1e-6);
            }
        }
    });

    it("carries the gain over a clip boundary and changes it without steps", () => {
        const { gains } = play([
            { seconds: 10, amplitude: 0.03 },
            { seconds: 0.3, amplitude: 0 },
            { seconds: 10, amplitude: 0.5 },
            { seconds: 10, amplitude: 0.05 },
        ]);
        const boundary = Math.round((10 * RATE) / BLOCK);
        const afterGap = boundary + Math.round((0.3 * RATE) / BLOCK);
        expect(gains[afterGap - 1], "the gap between files holds the gain").toBeCloseTo(gains[boundary]!, 1);
        for (let i = 1; i < gains.length; i++) {
            expect(Math.abs(gains[i]! - gains[i - 1]!), `gain step at block ${i}`).toBeLessThan(1);
        }
    });

    it("leaves silence and near-silent noise unboosted", () => {
        expect(play([{ seconds: 5, amplitude: 0 }]).gains.at(-1)).toBe(0);
        expect(play([{ seconds: 5, amplitude: 0.0005 }]).gains.at(-1)).toBe(0);
    });

    it("stops boosting at the maximum", () => {
        expect(play([{ seconds: 20, amplitude: 0.003 }]).gains.at(-1)).toBeCloseTo(20, 1);
    });

    it("measures the same loudness at another sample rate", () => {
        const at48 = play([{ seconds: 15, amplitude: 0.1 }]).gains.at(-1)!;
        const at44 = play([{ seconds: 15, amplitude: 0.1 }], 44_100).gains.at(-1)!;
        expect(at44).toBeCloseTo(at48, 1);
    });

    it("plays again after a pause has drained the look-ahead", () => {
        const { samples } = play([
            { seconds: 8, amplitude: 0.1 },
            { seconds: 1, amplitude: 0 },
            { seconds: 1, amplitude: 0.1 },
        ]);
        expect(samples.slice(8.5 * RATE, 9 * RATE).every((v) => v === 0)).toBe(true);
        expect(lastSecondPeak(samples)).toBeGreaterThan(0.1);
    });
});
