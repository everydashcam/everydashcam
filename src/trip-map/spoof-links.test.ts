import { afterEach, describe, expect, it } from "vitest";
import { NOW_MS, REAL_T0, clip, realPosition, realSeconds, spoofSeconds, SPOOF_T0 } from "../__fixtures__/gps-spoof.js";
import { _resetForTests, markGpsSpoofCandidates, setGpsSpoofRepair, spoofCutoffUnix } from "../gps-spoof.js";
import { applyGpsSyncToTrip, groupTrips, type Trip, type VideoCandidate } from "../trips.js";
import { spoofLinks } from "./spoof-links.js";
import { worldToLat, worldToLon } from "./world.js";

const MIN = 60;

afterEach(() => _resetForTests());

const real = (minute: number) =>
    clip({ name: `A${minute}.MP4`, startUtc: REAL_T0 + minute * MIN, seconds: realSeconds(REAL_T0 + minute * MIN) });

/** A spoofed clip whose file name kept the real start. */
const spoofed = (minute: number, mode: "normal" | "parking" = "normal") => {
    const candidate = clip({
        name: `S${minute}.MP4`,
        startUtc: REAL_T0 + minute * MIN,
        seconds: spoofSeconds(SPOOF_T0 + minute * MIN),
    });
    candidate.recordingMode = mode;
    return candidate;
};

function repaired(candidates: VideoCandidate[]): Trip[] {
    setGpsSpoofRepair({ cutoffUnix: spoofCutoffUnix(NOW_MS), placements: new Map() });
    for (const candidate of candidates) candidate.recordingMode ??= "normal";
    markGpsSpoofCandidates(candidates, () => null);
    return groupTrips(candidates);
}

/** Share of the way from the fix at `fromUnix` to the one at `toUnix`. */
function shareOf(point: { x: number; y: number }, fromUnix: number, toUnix: number): number {
    const from = realPosition(fromUnix).lon;
    return (worldToLon(point.x) - from) / (realPosition(toUnix).lon - from);
}

describe("spoofLinks", () => {
    it("shares the way between two drives by driving time and puts the parking stop between them", () => {
        // Three silent driving minutes, two parked, one silent driving minute.
        const trips = repaired([
            real(0),
            spoofed(1),
            spoofed(2),
            spoofed(3),
            spoofed(4, "parking"),
            spoofed(5, "parking"),
            spoofed(6),
            real(7),
        ]);
        expect(trips.map((trip) => trip.isParking)).toEqual([false, true, false]);
        const [drive, parking, next] = trips;
        const links = spoofLinks(trips);
        const fromUnix = REAL_T0 + 59;
        const toUnix = REAL_T0 + 7 * MIN;

        const stop = links.get(parking!)!.stop!;
        // The last fix is a second before its clip ends: 181 s against 60 s.
        expect(shareOf(stop, fromUnix, toUnix)).toBeCloseTo(181 / 241, 6);
        expect(worldToLat(stop.y)).toBeCloseTo(realPosition(fromUnix).lat, 6);
        const [leaves, arrives] = links.get(drive!)!.after!;
        expect(shareOf(leaves, fromUnix, toUnix)).toBeCloseTo(0, 6);
        expect(arrives, "the first drive ends at the stop").toEqual(stop);
        const [starts, meets] = links.get(next!)!.before!;
        expect(starts, "the second drive starts at the stop").toEqual(stop);
        expect(shareOf(meets, fromUnix, toUnix)).toBeCloseTo(1, 6);
    });

    describe("with the recording mode in the camera key", () => {
        const withKey = (candidate: VideoCandidate, fingerprint: string) => Object.assign(candidate, { fingerprint });
        const drive = "viofo|DCIM/Movie|#_F.MP4";
        const parked = "viofo|DCIM/Movie/Parking|#_PF.MP4";
        const day = () => [
            withKey(real(0), drive),
            withKey(spoofed(1), drive),
            withKey(spoofed(2, "parking"), parked),
            withKey(spoofed(3), drive),
            withKey(real(4), drive),
        ];

        it("places the parking stop of the only camera", () => {
            const trips = repaired(day());
            const parking = trips.find((trip) => trip.isParking)!;
            expect(spoofLinks(trips).get(parking)?.stop).toBeTruthy();
        });

        it("does not guess between two cameras", () => {
            const trips = repaired([...day(), withKey(real(2), "viofo|OTHER/Movie|#_F.MP4")]);
            const parking = trips.find((trip) => trip.isParking)!;
            expect(spoofLinks(trips).has(parking)).toBe(false);
        });
    });

    it("leaves trips apart after a long unrecorded pause", () => {
        const trips = repaired([real(0), spoofed(1), spoofed(20), real(21)]);
        expect(trips).toHaveLength(2);
        expect(spoofLinks(trips).size).toBe(0);
    });

    it("leaves trips apart when the link needs an impossible speed", () => {
        const far = real(4);
        for (const record of far.records) record.lon += 10;
        const trips = repaired([real(0), spoofed(1), spoofed(2, "parking"), spoofed(3), far]);
        expect(trips).toHaveLength(3);
        expect(spoofLinks(trips).size).toBe(0);
    });

    it("leaves an ordinary gap around a parking stop open", () => {
        const silent = (minute: number, mode: "normal" | "parking") => {
            const candidate = clip({ name: `N${minute}.MP4`, startUtc: REAL_T0 + minute * MIN, seconds: [] });
            candidate.recordingMode = mode;
            return candidate;
        };
        // Spoofing elsewhere on the card keeps the repair on.
        const elsewhere = spoofed(600);
        const trips = repaired([real(0), silent(1, "normal"), silent(2, "parking"), real(3), elsewhere]);
        expect(spoofLinks(trips).size).toBe(0);
    });

    it("recomputes cached links when a trip slot is replaced in place", () => {
        const trips = repaired([real(0), spoofed(1), spoofed(2, "parking"), spoofed(3), real(4)]);
        const first = spoofLinks(trips);
        expect(first.size).toBe(3);
        expect(spoofLinks(trips), "reuses cached links for unchanged slots").toBe(first);

        // Replacing a slot in place (like refreshRecordingTrip) invalidates the cache.
        const replacement = groupTrips([real(0)])[0]!;
        trips[0] = replacement;
        const second = spoofLinks(trips);
        expect(second).not.toBe(first);

        // Mutating a trip's records in place (applyGpsSyncToTrip) also invalidates the cache.
        applyGpsSyncToTrip(trips[0]!, 30, false);
        const third = spoofLinks(trips);
        expect(third).not.toBe(second);
    });

    it("ignores unplaced clock-spoofed trips even when manual external GPX tracks are attached", () => {
        setGpsSpoofRepair({ cutoffUnix: spoofCutoffUnix(NOW_MS), placements: new Map() });
        const c1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const c2 = clip({ name: "S2.MP4", startUtc: SPOOF_T0 + 120, seconds: spoofSeconds(SPOOF_T0 + 120) });
        const c3 = clip({ name: "S3.MP4", startUtc: SPOOF_T0 + 240, seconds: spoofSeconds(SPOOF_T0 + 240) });
        markGpsSpoofCandidates([c1, c2, c3], (c) => new Date(c.startUtc * 1000));
        const trips = groupTrips([c1, c2, c3]);
        expect(trips).toHaveLength(3);
        // Attach manual 2026 GPX tracks to the first and third unplaced 2028 trips.
        const posA = realPosition(REAL_T0);
        const posB = realPosition(REAL_T0 + 60);
        trips[0]!.records = [
            {
                unixSeconds: REAL_T0,
                active: true,
                lat: posA.lat,
                lon: posA.lon,
                speedMs: 10,
                bearingDeg: 90,
                accelXg: 0,
                accelYg: 0,
                accelZg: 0,
                mp4Filename: "S1.MP4",
                externalTrack: true,
                externalTrackKey: "track:a.gpx",
            },
        ];
        trips[2]!.records = [
            {
                unixSeconds: REAL_T0 + 60,
                active: true,
                lat: posB.lat,
                lon: posB.lon,
                speedMs: 10,
                bearingDeg: 90,
                accelXg: 0,
                accelYg: 0,
                accelZg: 0,
                mp4Filename: "S3.MP4",
                externalTrack: true,
                externalTrackKey: "track:b.gpx",
            },
        ];
        expect(spoofLinks(trips).size, "never mixes 2028 fake clocks with 2026 manual GPX").toBe(0);
    });

    it("places a stationary spoofed parking stop between standard 1 Hz drives even with 80 m parking drift", () => {
        // Standard 60 s 1 Hz drive (fixes at 0..59, endUtc = 60 -> 1 s trailing cadence).
        const first = clip({
            name: "A1.MP4",
            startUtc: REAL_T0,
            seconds: realSeconds(REAL_T0, 60),
        });
        const parked = spoofed(2, "parking");
        const secondStart = REAL_T0 + 4 * MIN;
        // Departs smoothly 80 m east (exceeds 70 m/s * 1 s, within 100 m stationary drift).
        const second = clip({
            name: "B1.MP4",
            startUtc: secondStart,
            seconds: realSeconds(secondStart, 60),
        });
        const parkEnd = first.records.at(-1)!;
        const driftLon = 80 / (111_320 * Math.cos((parkEnd.lat * Math.PI) / 180));
        second.records = second.records.map((record, index) => {
            const pos = realPosition(REAL_T0 + 59 + index);
            return { ...record, lat: pos.lat, lon: pos.lon + driftLon };
        });
        const trips = repaired([first, parked, second]);
        expect(trips).toHaveLength(3);

        const links = spoofLinks(trips);
        expect(links.get(trips[0]!)?.after ?? null, "1 s cadence does not draw a driving leg").toBeNull();
        const stop = links.get(trips[1]!)?.stop;
        expect(stop).toBeTruthy();
        expect(worldToLon(stop!.x)).toBeCloseTo(parkEnd.lon + driftLon / 2, 6);
    });

    it("does not let an enclosing GPS-less trip hide an inner GPS-bearing trip from linking", () => {
        // Wide GPS-less trip [0..300] encloses a real drive [60..120] whose tail is spoofed,
        // followed immediately by a real drive [120..180]. The GPS-less trip must not advance
        // `end` past [60..120] and hide `innerDrive` from initiating its outgoing link.
        const wideGpsLess = clip({
            name: "W0.MP4",
            startUtc: REAL_T0,
            durationSec: 300,
            seconds: [],
        });
        wideGpsLess.recordingMode = "parking";
        const innerDrive = clip({
            name: "D1.MP4",
            startUtc: REAL_T0 + 60,
            seconds: [...realSeconds(REAL_T0 + 60, 30), ...spoofSeconds(SPOOF_T0, 30)],
        });
        const nextDrive = clip({
            name: "D2.MP4",
            startUtc: REAL_T0 + 120,
            seconds: realSeconds(REAL_T0 + 120, 60),
        });
        setGpsSpoofRepair({ cutoffUnix: spoofCutoffUnix(NOW_MS), placements: new Map() });
        for (const candidate of [innerDrive, nextDrive]) candidate.recordingMode = "normal";
        markGpsSpoofCandidates([wideGpsLess, innerDrive, nextDrive], () => null);
        const [wideTrip] = groupTrips([wideGpsLess]);
        const [innerTrip] = groupTrips([innerDrive]);
        const [nextTrip] = groupTrips([nextDrive]);

        const links = spoofLinks([wideTrip!, innerTrip!, nextTrip!]);
        expect(links.get(innerTrip!)?.after).toBeTruthy();
        expect(links.get(nextTrip!)?.before).toBeFalsy();
    });

    it("finds nothing while the repair is off", () => {
        expect(spoofLinks(groupTrips([real(0), real(1)])).size).toBe(0);
    });
});
