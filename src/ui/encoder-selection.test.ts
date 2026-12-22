import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EncoderProbeResult } from "../transcode/encoder-probe-result.js";
import { makePairedEndpoints } from "../workers/_protocol/test-helpers.js";
import { createTypedWorkerServer } from "../workers/_protocol/worker-server.js";
import type { EncoderProbeWorkerContract } from "../workers/encoder-probe-protocol.js";
import { _resetForTests, selectAutoEncoder } from "./encoder-selection.js";

const config = { width: 1920, height: 1080, frameRate: 30, bitrate: 8_000_000 };
const probe = vi.fn(
    (): EncoderProbeResult => ({
        hardwareAcceleration: "prefer-software",
        reason: "confirmed",
        standard: null,
        software: null,
        response: null,
    }),
);

beforeEach(() => {
    _resetForTests();
    probe.mockClear();
    vi.stubGlobal("Worker", function Worker() {
        const pair = makePairedEndpoints();
        createTypedWorkerServer<EncoderProbeWorkerContract>(pair.workerEndpoint, {
            onRequest: { probe },
        });
        return pair.mainEndpoint;
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

it("reuses an encoder decision only for the same output settings", async () => {
    const { signal } = new AbortController();
    const result = await selectAutoEncoder(config, signal);
    expect(result.hardwareAcceleration).toBe("prefer-software");
    expect(await selectAutoEncoder({ ...config }, signal)).toEqual(result);
    expect(probe).toHaveBeenCalledTimes(1);
    await selectAutoEncoder({ ...config, frameRate: 60 }, signal);
    expect(probe).toHaveBeenCalledTimes(2);
});

it("honors cancellation even when an encoder decision is cached", async () => {
    const controller = new AbortController();
    await selectAutoEncoder(config, controller.signal);
    controller.abort();
    await expect(selectAutoEncoder(config, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
});
