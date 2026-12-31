import { afterEach, describe, expect, it } from "vitest";

import { NOW_MS, REAL_T0, SPOOF_T0, clip, realSeconds, spoofSeconds } from "../__fixtures__/gps-spoof.js";
import { _resetForTests as resetGpsSpoof, setGpsSpoofRepair, spoofCutoffUnix } from "../gps-spoof.js";
import { classifyFilenameTime } from "../parsers/filename/index.js";
import {
    groupTrips,
    localUnixFromNaiveClock,
    rederiveStartUtcForCandidates,
    type Trip,
    type VideoCandidate,
} from "../trips.js";
import { getTripCameraTimezoneState } from "./camera-timezone.js";

function makeTripWithFilename(name: string): Trip {
    const candidate: VideoCandidate = {
        file: new File(["video"], name, { lastModified: 1234 }),
        relativePath: name,
        fingerprint: "fp:test",
        appliedExtractors: [],
        classifierMatches: { time: null, channel: null, mode: null, sequence: null },
        channel: "front",
        channelConfident: true,
        sequence: null,
        recordingMode: null,
        isTimelapse: false,
        startUtc: 0,
        durationSec: 60,
        wallDurationSec: null,
        driftLeadSec: null,
        startSource: "name",
        cameraTzSec: null,
        createdUtc: null,
        records: [],
        codec: null,
        codecParam: null,
        videoCodecString: null,
        rotation: 0,
        width: null,
        height: null,
        fps: null,
        audio: null,
        canPlay: true,
        needsHevcRemux: false,
        isTransportStream: false,
        isMatroska: false,
        audioNeedsTranscode: false,
        embeddedStartUtcHint: null,
        localClockOffsetHintSec: null,
    };
    rederiveStartUtcForCandidates([candidate], classifyFilenameTime);
    return groupTrips([candidate])[0]!;
}

describe("getTripCameraTimezoneState DST agreement with trips", () => {
    const originalTz = process.env.TZ;

    afterEach(() => {
        resetGpsSpoof();
        if (originalTz === undefined) {
            delete process.env.TZ;
        } else {
            process.env.TZ = originalTz;
        }
    });

    it("agrees with trip startUtc inside the spring-forward DST gap", () => {
        process.env.TZ = "America/New_York";
        const trip = makeTripWithFilename("20260308_023000_F.MP4");
        const state = getTripCameraTimezoneState(trip);
        expect(state).not.toBeNull();
        const naiveUnix = Date.UTC(2026, 2, 8, 2, 30, 0) / 1000;
        const expectedUtc = Date.UTC(2026, 2, 8, 7, 30, 0) / 1000;
        expect(localUnixFromNaiveClock(naiveUnix)).toBe(expectedUtc);
        expect(trip.startUtc).toBe(expectedUtc);
        expect(state!.fromDevice).toBe(true);
        expect(state!.cameraUnix).toBe(naiveUnix);
        expect(state!.utcUnix).toBe(trip.startUtc);
        expect(state!.cameraUnix - state!.effectiveSec).toBe(state!.utcUnix);
    });

    it("agrees with trip startUtc during the fall-back hour", () => {
        process.env.TZ = "America/New_York";
        const trip = makeTripWithFilename("20261101_013000_F.MP4");
        const state = getTripCameraTimezoneState(trip);
        expect(state).not.toBeNull();
        const naiveUnix = Date.UTC(2026, 10, 1, 1, 30, 0) / 1000;
        const expectedUtc = Date.UTC(2026, 10, 1, 5, 30, 0) / 1000;
        expect(localUnixFromNaiveClock(naiveUnix)).toBe(expectedUtc);
        expect(trip.startUtc).toBe(expectedUtc);
        expect(state!.utcUnix).toBe(trip.startUtc);
        expect(state!.cameraUnix - state!.effectiveSec).toBe(state!.utcUnix);
    });

    it("skips spoofed-filename clips when reading camera timezone state", () => {
        setGpsSpoofRepair({ cutoffUnix: spoofCutoffUnix(NOW_MS), placements: new Map() });
        const spoofedOnly = clip({
            name: "2028_0308_140000_F.MP4",
            startUtc: SPOOF_T0,
            seconds: spoofSeconds(SPOOF_T0),
        });
        rederiveStartUtcForCandidates([spoofedOnly], classifyFilenameTime);
        expect(getTripCameraTimezoneState(groupTrips([spoofedOnly])[0]!)).toBeNull();

        const spoofedLead = clip({
            name: "2028_0308_140000_F.MP4",
            startUtc: REAL_T0,
            seconds: [...spoofSeconds(SPOOF_T0, 30), ...realSeconds(REAL_T0 + 30, 30)],
        });
        const realSecond = clip({
            name: "2026_1020_100100_F.MP4",
            startUtc: REAL_T0 + 60,
            seconds: realSeconds(REAL_T0 + 60),
        });
        rederiveStartUtcForCandidates([spoofedLead, realSecond], classifyFilenameTime);
        const [trip] = groupTrips([spoofedLead, realSecond]);
        const tzState = getTripCameraTimezoneState(trip!);
        expect(tzState).not.toBeNull();
        expect(tzState!.cameraUnix).toBe(Date.UTC(2026, 9, 20, 10, 1, 0) / 1000);
    });
});
