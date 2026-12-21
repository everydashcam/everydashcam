import type { Page } from "@playwright/test";
import { resolve } from "node:path";
import { expect, loadTrip, pausePlayback } from "./_fixtures.js";

export const QUIET_THEN_LOUD = resolve("tests/testdata/auto-volume/__fixtures__");
/** -1 dBFS, the limiter's ceiling, with room for float rounding. */
const CEILING = 10 ** (-1 / 20) + 1e-4;

interface Reading {
    /** Trip clip that plays. */
    clip: number;
    peak: number;
}

interface AudioProbe {
    contexts: number;
    context?: AudioContext;
    readings: Reading[];
}

declare global {
    interface Window {
        __audioProbe: AudioProbe;
    }
}

/** Taps whatever the app sends to the speakers. Call before the app loads. */
export async function installAudioProbe(page: Page): Promise<void> {
    await page.addInitScript(() => {
        const probe: AudioProbe = { contexts: 0, readings: [] };
        window.__audioProbe = probe;
        const NativeContext = window.AudioContext;
        window.AudioContext = class extends NativeContext {
            constructor(options?: AudioContextOptions) {
                super(options);
                probe.contexts++;
                probe.context = this;
            }
        };
        const connect = AudioNode.prototype.connect as (this: AudioNode, ...args: unknown[]) => unknown;
        AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
            if (args[0] instanceof AudioDestinationNode) {
                // 8192 samples at 48 kHz cover the 100 ms between readings.
                const analyser = new AnalyserNode(this.context, { fftSize: 8192 });
                connect.call(this, analyser);
                const samples = new Float32Array(analyser.fftSize);
                setInterval(() => {
                    analyser.getFloatTimeDomainData(samples);
                    probe.readings.push({
                        clip: window.__everydashcam.state.active?.frame ?? -1,
                        peak: samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0),
                    });
                }, 100);
            }
            return connect.apply(this, args);
        } as typeof AudioNode.prototype.connect;
    });
}

export const audioContexts = (page: Page): Promise<number> => page.evaluate(() => window.__audioProbe.contexts);

export const audioState = (page: Page): Promise<AudioContextState | undefined> =>
    page.evaluate(() => window.__audioProbe.context?.state);

const readings = (page: Page): Promise<Reading[]> => page.evaluate(() => window.__audioProbe.readings);

export const latestPeak = async (page: Page): Promise<number> => (await readings(page)).at(-1)?.peak ?? 0;

export const highestPeak = async (page: Page): Promise<number> =>
    (await readings(page)).reduce((peak, sample) => Math.max(peak, sample.peak), 0);

/** Throw once on the audio thread. The browser supplies the real failure
 * event and permanently silences that processor. A retry runs normally. */
export async function failFirstProcessor(page: Page): Promise<void> {
    await page.addInitScript(() => {
        const addModule = AudioWorklet.prototype.addModule;
        AudioWorklet.prototype.addModule = async function (url, options) {
            const script = new Blob(
                [
                    `
                const register = globalThis.registerProcessor.bind(globalThis);
                let hasFailed = false;
                globalThis.registerProcessor = (name, Processor) => register(name, class extends Processor {
                    process(inputs, ...rest) {
                        if (!hasFailed && inputs[0][0]?.some(value => value !== 0)) {
                            hasFailed = true;
                            throw new Error("injected audio failure");
                        }
                        return super.process(inputs, ...rest);
                    }
                });`,
                ],
                { type: "text/javascript" },
            );
            const hook = URL.createObjectURL(script);
            try {
                await addModule.call(this, hook);
            } finally {
                URL.revokeObjectURL(hook);
            }
            await addModule.call(this, url, options);
        };
    });
}

/** Turns the switch on through the popover, as a mouse user does. */
export async function toggleAutoVolume(page: Page): Promise<void> {
    await page.locator("#player-mute").hover();
    await page.locator("#player-volume-popover [data-auto-volume-toggle]").click();
}

export async function play(page: Page): Promise<void> {
    await page.locator("#player-play").click();
    await expect(page.locator("#player-play")).toHaveAttribute("data-paused", "false");
}

export async function checkAutoVolume(page: Page): Promise<void> {
    await loadTrip(page, QUIET_THEN_LOUD);
    await expect
        .poll(() => page.evaluate(() => window.__everydashcam.state.trips[0]?.frames.length), "both clips join")
        .toBe(2);
    const status = page.locator("#auto-volume-status");
    await expect(status).toBeHidden();
    await pausePlayback(page);
    expect(await audioContexts(page), "native playback until the user opts in").toBe(0);

    await toggleAutoVolume(page);
    await expect(page.locator("#player-volume-popover [data-auto-volume-toggle]")).toHaveAttribute(
        "aria-pressed",
        "true",
    );
    await expect(status).toBeVisible();
    await page.evaluate(() => {
        window.__everydashcam.dom.player.currentTime = 0;
    });
    await play(page);
    await expect
        .poll(() => page.evaluate(() => window.__everydashcam.state.active?.frame), { timeout: 20_000 })
        .toBe(1);
    // The trip ends with the second clip.
    await expect
        .poll(() => page.evaluate(() => window.__everydashcam.dom.player.ended), { timeout: 20_000 })
        .toBe(true);

    const all = await readings(page);
    const quiet = all.filter((r) => r.clip === 0 && r.peak > 0).map((r) => r.peak);
    const loud = all.filter((r) => r.clip === 1 && r.peak > 0).map((r) => r.peak);
    expect(quiet.length, "the quiet clip is heard").toBeGreaterThan(40);
    expect(loud.length, "the loud clip is heard").toBeGreaterThan(40);
    expect(Math.max(...quiet), "a -32 dBFS clip is boosted").toBeGreaterThan(0.06);
    expect(Math.max(...all.map((r) => r.peak)), "nothing passes the ceiling").toBeLessThanOrEqual(CEILING);
    expect(loud[7], "and quickly").toBeLessThan(0.5);
    const settled = loud.slice(-20, -5);
    expect(Math.max(...settled), "a full-scale clip is turned down").toBeLessThan(0.3);
    expect(Math.min(...settled)).toBeGreaterThan(0.06);
}
