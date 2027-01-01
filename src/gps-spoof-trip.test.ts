import { afterEach, describe, expect, it } from "vitest";
import {
    NOW_MS,
    REAL_T0,
    SPEED_MS,
    SPOOF_T0,
    clip,
    realPosition,
    realSeconds,
    reportedTime,
    spoofSeconds,
} from "./__fixtures__/gps-spoof.js";
import {
    _resetForTests,
    markGpsSpoofCandidates,
    placeGpsSpoofCandidates,
    setGpsSpoofRepair,
    spoofCutoffUnix,
} from "./gps-spoof.js";
import { planGpsSpoofRepair, type FrameContinuity } from "./gps-spoof-plan.js";
import { isTripClockSpoofed, isTripFullySpoofed, spoofSpanAt, tripGpsSpoofInfo } from "./gps-spoof-trip.js";
import { applyGpsSyncToTrip, groupTrips, type VideoCandidate } from "./trips.js";
import { vendorFileKey } from "./vendor-file-key.js";

const CUTOFF = spoofCutoffUnix(NOW_MS);
const at = (realOffsetSec: number) => REAL_T0 + realOffsetSec;

afterEach(() => _resetForTests());

async function repairedTrips(candidates: VideoCandidate[], order: readonly VideoCandidate[]) {
    const continuity: FrameContinuity = async (previous, next) =>
        order[order.indexOf(previous) + 1] === next ? 0.97 : 0.6;
    setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
    markGpsSpoofCandidates(candidates, reportedTime);
    placeGpsSpoofCandidates(candidates);
    const plan = await planGpsSpoofRepair(candidates, { cutoffUnix: CUTOFF, continuity });
    setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: plan.placements });
    placeGpsSpoofCandidates(candidates);
    return groupTrips(candidates);
}

describe("tripGpsSpoofInfo", () => {
    it("estimates the average speed across a spoofed middle", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const s2 = clip({ name: "S2.MP4", startUtc: SPOOF_T0 + 60, seconds: spoofSeconds(SPOOF_T0 + 60) });
        const b1 = clip({ name: "B1.MP4", startUtc: at(180), seconds: realSeconds(at(180)) });
        const [trip, ...rest] = await repairedTrips([a1, s1, s2, b1], [a1, s1, s2, b1]);
        expect(rest).toHaveLength(0);

        const info = tripGpsSpoofInfo(trip!)!;
        expect(info.isFullySpoofed).toBe(false);
        expect(info.spans).toHaveLength(1);
        const span = info.spans[0]!;
        expect(span.kind).toBe("middle");
        expect([span.startUnix, span.endUnix]).toEqual([at(59), at(180)]);
        expect(span.speedMs!).toBeCloseTo(SPEED_MS, 1);
        expect(info.continuations).toEqual([]);
        expect(spoofSpanAt(info, at(120))).toBe(span);
        expect(spoofSpanAt(info, at(59)), "exact leading real fix stays real").toBeNull();
        expect(spoofSpanAt(info, at(180)), "exact trailing real fix stays real").toBeNull();
        expect(spoofSpanAt(info, at(30))).toBeNull();

        applyGpsSyncToTrip(trip!, 10, false);
        const shifted = tripGpsSpoofInfo(trip!)!;
        expect(shifted).not.toBe(info);
        expect([shifted.spans[0]!.startUnix, shifted.spans[0]!.endUnix]).toEqual([at(69), at(190)]);
    });

    it("estimates across clips without any fix around the spoofed one", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        const silent = [60, 120, 240, 300].map((offset) =>
            clip({ name: `N${offset}.MP4`, startUtc: at(offset), seconds: [] }),
        );
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const b1 = clip({ name: "B1.MP4", startUtc: at(360), seconds: realSeconds(at(360)) });
        const candidates = [a1, ...silent, s1, b1];
        setGpsSpoofRepair({
            cutoffUnix: CUTOFF,
            placements: new Map([
                [vendorFileKey(s1), { anchorKey: vendorFileKey(a1), anchorEdge: "end", offsetSec: 120 }],
            ]),
        });
        markGpsSpoofCandidates(candidates, reportedTime);
        placeGpsSpoofCandidates(candidates);
        const [trip, ...rest] = groupTrips(candidates);
        expect(rest).toHaveLength(0);

        const info = tripGpsSpoofInfo(trip!)!;
        expect(info.spans.map((span) => [span.kind, span.startUnix, span.endUnix])).toEqual([
            ["middle", at(59), at(360)],
        ]);
        expect(info.spans[0]!.speedMs!).toBeCloseTo(SPEED_MS, 1);
        expect(info.continuations, "the route goes on, so nothing fades out").toEqual([]);
    });

    it("has no speed and continues the route forward past a spoofed end", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const [trip] = await repairedTrips([a1, s1], [a1, s1]);

        const info = tripGpsSpoofInfo(trip!)!;
        expect(info.spans.map((span) => [span.kind, span.speedMs])).toEqual([["end", null]]);
        const [line] = info.continuations;
        const last = realPosition(at(59));
        expect(line!.edge).toBe("end");
        expect(line!.from[0]).toBeCloseTo(last.lon, 9);
        // Due east, at the last speed for the spoofed minute.
        expect(line!.to[1]).toBeCloseTo(last.lat, 3);
        expect(line!.to[0]).toBeCloseTo(realPosition(at(120)).lon, 3);
    });

    it("continues the route backward before a spoofed start", async () => {
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const b1 = clip({ name: "B1.MP4", startUtc: at(60), seconds: realSeconds(at(60)) });
        const [trip] = await repairedTrips([s1, b1], [s1, b1]);

        const info = tripGpsSpoofInfo(trip!)!;
        expect(info.spans.map((span) => span.kind)).toEqual(["start"]);
        expect(info.continuations[0]!.edge).toBe("start");
        expect(info.continuations[0]!.to[0]).toBeLessThan(realPosition(at(60)).lon);
    });

    it.each([
        [
            "in the middle of",
            [...realSeconds(at(0), 20), ...spoofSeconds(SPOOF_T0, 20), ...realSeconds(at(40), 20)],
            "middle",
            19,
            40,
        ],
        ["at the start of", [...spoofSeconds(SPOOF_T0, 30), ...realSeconds(at(30), 30)], "start", 0, 30],
        ["at the end of", [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0, 30)], "end", 29, 60],
    ] as const)("finds spoofing %s one file", (_where, seconds, kind, from, to) => {
        const only = clip({ name: "M.MP4", startUtc: at(0), seconds });
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([only], reportedTime);
        placeGpsSpoofCandidates([only]);

        const info = tripGpsSpoofInfo(groupTrips([only])[0]!)!;
        expect(info.spans.map((span) => [span.kind, span.startUnix, span.endUnix])).toEqual([[kind, at(from), at(to)]]);
    });

    it("distinguishes fake-dated spoofed trips from real-dated trips without real fixes", async () => {
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const s2 = clip({ name: "S2.MP4", startUtc: SPOOF_T0 + 60, seconds: spoofSeconds(SPOOF_T0 + 60) });
        const realDated = clip({ name: "D1.MP4", startUtc: at(0), seconds: spoofSeconds(SPOOF_T0 + 3600) });
        const trips = await repairedTrips([realDated, s1, s2], []);

        expect(trips).toHaveLength(2);
        expect(isTripFullySpoofed(trips[0]!)).toBe(true);
        expect(isTripClockSpoofed(trips[0]!), "real filename keeps its date").toBe(false);
        expect(isTripFullySpoofed(trips[1]!)).toBe(true);
        expect(isTripClockSpoofed(trips[1]!), "unplaced spoofed clock hides fake date").toBe(true);
        expect(trips[1]!.records).toEqual([]);
    });

    it("merges multiple trailing spoofed clips into one clean end span", () => {
        const a1 = clip({
            name: "A1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 20), ...spoofSeconds(SPOOF_T0, 20)],
        });
        const s1 = clip({ name: "S1.MP4", startUtc: at(50), seconds: spoofSeconds(SPOOF_T0 + 50, 30) });
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([a1, s1], reportedTime);
        placeGpsSpoofCandidates([a1, s1]);
        const [trip] = groupTrips([a1, s1]);

        const info = tripGpsSpoofInfo(trip!)!;
        expect(info.spans).toHaveLength(1);
        expect(info.spans[0]!.kind).toBe("end");
        expect(info.spans[0]!.speedMs).toBeNull();
        expect([info.spans[0]!.startUnix, info.spans[0]!.endUnix]).toEqual([at(19), at(110)]);
    });

    it("does not fabricate a start span or overflow clip bounds when GPS Sync shifts a mixed clip", () => {
        const mixed = clip({
            name: "M1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0, 30)],
        });
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([mixed], reportedTime);
        placeGpsSpoofCandidates([mixed]);
        const [trip] = groupTrips([mixed]);

        applyGpsSyncToTrip(trip!, 10, false);
        const shifted = tripGpsSpoofInfo(trip!)!;
        expect(shifted.spans.map((span) => [span.kind, span.startUnix, span.endUnix])).toEqual([
            ["end", at(39), at(60)],
        ]);

        applyGpsSyncToTrip(trip!, 120, false);
        const farShifted = tripGpsSpoofInfo(trip!)!;
        expect(farShifted.spans).toEqual([]);

        // Lagged GPS (+30 s): negative GPS Sync (-30 s) restores the trailing spoofed stretch.
        const lagged = clip({
            name: "L1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(30), 30), ...spoofSeconds(SPOOF_T0, 30)],
        });
        markGpsSpoofCandidates([lagged], reportedTime);
        placeGpsSpoofCandidates([lagged]);
        const [laggedTrip] = groupTrips([lagged]);
        applyGpsSyncToTrip(laggedTrip!, -30, false);
        expect(tripGpsSpoofInfo(laggedTrip!)!.spans.map((span) => [span.kind, span.startUnix, span.endUnix])).toEqual([
            ["end", at(29), at(60)],
        ]);
    });

    it("keeps hasSpoofedClock true on an unplaced spoofed trip even after attaching an external GPX track", () => {
        const spoofed = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([spoofed], reportedTime);
        placeGpsSpoofCandidates([spoofed]);
        const [trip] = groupTrips([spoofed]);
        const pos = realPosition(at(0));
        trip!.records = [
            {
                unixSeconds: at(0),
                active: true,
                lat: pos.lat,
                lon: pos.lon,
                speedMs: SPEED_MS,
                bearingDeg: 90,
                accelXg: 0,
                accelYg: 0,
                accelZg: 0,
                mp4Filename: "S1.MP4",
                externalTrack: true,
                externalTrackKey: "track:manual.gpx",
            },
        ];

        const info = tripGpsSpoofInfo(trip!)!;
        expect(isTripFullySpoofed(trip!)).toBe(false);
        expect(isTripClockSpoofed(trip!), "fake 2028 date stays hidden in the undated bucket").toBe(true);
        expect(info.spans, "no 2-year fake span mixing 2026 GPX with 2028 clock").toEqual([]);
        expect(info.continuations, "no 2 km fake continuation on an unplaced spoofed clock").toEqual([]);
    });

    it("keeps a middle spoof span when a short completely-spoofed clip bridges a wider real-GPS gap", () => {
        const a1 = clip({ name: "A1.MP4", startUtc: at(0), durationSec: 2, seconds: realSeconds(at(0), 2) });
        const shortSpoof = clip({
            name: "S1.MP4",
            startUtc: at(20),
            durationSec: 2,
            seconds: spoofSeconds(SPOOF_T0, 2),
        });
        const b1 = clip({ name: "B1.MP4", startUtc: at(40), durationSec: 2, seconds: realSeconds(at(40), 2) });
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([a1, shortSpoof, b1], reportedTime);
        placeGpsSpoofCandidates([a1, shortSpoof, b1]);
        const [trip] = groupTrips([a1, shortSpoof, b1]);

        const info = tripGpsSpoofInfo(trip!)!;
        expect(info.spans.map((span) => [span.kind, span.startUnix, span.endUnix])).toEqual([
            ["middle", at(1), at(40)],
        ]);
    });

    it("includes a real-named zero-GPS clip whose container stamp was spoofed", () => {
        const a1 = clip({ name: "A1.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        const containerSpoof = clip({ name: "A2.MP4", startUtc: at(60), seconds: [] });
        containerSpoof.createdUtc = new Date((SPOOF_T0 + 60) * 1000);
        const b1 = clip({ name: "A3.MP4", startUtc: at(120), seconds: realSeconds(at(120)) });
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([a1, containerSpoof, b1], reportedTime);
        placeGpsSpoofCandidates([a1, containerSpoof, b1]);
        const [trip] = groupTrips([a1, containerSpoof, b1]);

        const info = tripGpsSpoofInfo(trip!)!;
        expect(info.spans.map((span) => [span.kind, span.startUnix, span.endUnix])).toEqual([
            ["middle", at(59), at(120)],
        ]);
    });

    it("keeps a spoof span on a directory-log clip whose real fixes are timeAssociation records", () => {
        const a1 = clip({ name: "A1.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        // Real filename, first 20 s of real timeAssociation GPS from a directory log,
        // then spoofing hits at the tail (spoofed createdUtc on close, no tail fixes bound).
        const dirClip = clip({ name: "A2.MP4", startUtc: at(60), seconds: realSeconds(at(60), 20) });
        for (const record of dirClip.records) {
            record.timeAssociation = { sourcePath: "GPSData000001.txt", extractorId: "70mai-gps" };
        }
        dirClip.createdUtc = new Date((SPOOF_T0 + 60) * 1000);
        const b1 = clip({ name: "A3.MP4", startUtc: at(120), seconds: realSeconds(at(120)) });
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([a1, dirClip, b1], reportedTime);
        placeGpsSpoofCandidates([a1, dirClip, b1]);
        const [trip] = groupTrips([a1, dirClip, b1]);

        const info = tripGpsSpoofInfo(trip!)!;
        expect(info.spans.map((span) => [span.kind, span.startUnix, span.endUnix])).toEqual([
            ["middle", at(79), at(120)],
        ]);
    });

    it("keeps spoof spans on clock-only spoofed clips with partial real own GPS and skips fully covered ones", () => {
        // Opening signal loss (30 s) + real GPS (30 s) + spoofed opening filename.
        const openingLoss = clip({
            name: "2028_0309_120000_F.MP4",
            startUtc: at(0),
            seconds: realSeconds(at(30), 30),
        });
        // Real filename + real GPS (30 s) + tail signal loss (30 s) + spoofed finalize mvhd.
        const tailLoss = clip({
            name: "2026_1020_100100_F.MP4",
            startUtc: at(60),
            seconds: realSeconds(at(60), 30),
        });
        tailLoss.createdUtc = new Date((SPOOF_T0 + 60) * 1000);
        // Real filename + full real GPS (60 s) + spoofed finalize mvhd -> no missing stretch.
        const fullReal = clip({
            name: "2026_1020_100200_F.MP4",
            startUtc: at(120),
            seconds: realSeconds(at(120), 60),
        });
        fullReal.createdUtc = new Date((SPOOF_T0 + 120) * 1000);

        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([openingLoss, tailLoss, fullReal], (c) =>
            c === openingLoss ? new Date(SPOOF_T0 * 1000) : new Date(c.startUtc * 1000),
        );
        placeGpsSpoofCandidates([openingLoss, tailLoss, fullReal]);
        const [trip] = groupTrips([openingLoss, tailLoss, fullReal]);

        const info = tripGpsSpoofInfo(trip!)!;
        expect(info.spans.map((span) => [span.kind, span.startUnix, span.endUnix])).toEqual([
            ["start", at(0), at(30)],
            ["middle", at(89), at(120)],
        ]);
    });

    it("keeps spoof spans and route continuations when invalid V-status or accel-only rows fill the spoofed tail", () => {
        const mixed = clip({
            name: "2026_1020_100000_F.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 + 30, 30)],
        });
        const accelOnlyTail = Array.from({ length: 30 }, (_, i) => ({
            unixSeconds: at(30 + i),
            active: false,
            lat: 0,
            lon: 0,
            speedMs: Number.NaN,
            bearingDeg: Number.NaN,
            accelXg: 0,
            accelYg: 0,
            accelZg: 1,
            mp4Filename: mixed.file.name,
        }));
        mixed.records = [...mixed.records.slice(0, 30), ...accelOnlyTail, ...mixed.records.slice(30)];
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([mixed], () => new Date(at(0) * 1000));
        placeGpsSpoofCandidates([mixed]);
        const [trip] = groupTrips([mixed]);

        const info = tripGpsSpoofInfo(trip!)!;
        expect(info.spans.map((span) => [span.kind, span.startUnix, span.endUnix])).toEqual([["end", at(29), at(60)]]);
        expect(info.continuations).toHaveLength(1);
        expect(info.continuations[0]!.edge).toBe("end");
    });

    it("invalidates its cache when repair state or candidate spoof marks change in place", () => {
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: [] });
        const [trip] = groupTrips([s1]);
        expect(tripGpsSpoofInfo(trip!)).toBeNull();

        // Mutate candidate spoof marks in place without replacing `trip` or `trip.records`.
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([s1], reportedTime);
        placeGpsSpoofCandidates([s1]);
        expect(isTripClockSpoofed(trip!)).toBe(true);
        expect(isTripFullySpoofed(trip!)).toBe(true);

        // Clearing repair and marks in place clears the cached spoof view too.
        setGpsSpoofRepair(null);
        markGpsSpoofCandidates([s1], reportedTime);
        expect(tripGpsSpoofInfo(trip!)).toBeNull();
    });

    it("says nothing about a trip without spoofed recordings", () => {
        const a1 = clip({ name: "A1.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        expect(tripGpsSpoofInfo(groupTrips([a1])[0]!)).toBeNull();
    });
});
