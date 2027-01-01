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

    it("stops at an inner GPS-bearing drive instead of jumping over it across a wide GPS-less trip", () => {
        // Drive 1 [0..60] (spoofed tail [30..59]), wide GPS-less W [60..300],
        // Drive 2 [90..150] (enclosed inside W, real GPS [90..119] + spoofed tail [120..149]),
        // Drive 3 [150..210] (real GPS [150..209]).
        // Drive 1 must link to Drive 2 (never jump over Drive 2 to Drive 3), and Drive 2 links to Drive 3.
        const d1 = clip({
            name: "D1.MP4",
            startUtc: REAL_T0,
            seconds: [...realSeconds(REAL_T0, 30), ...spoofSeconds(SPOOF_T0, 30)],
        });
        const wide = clip({
            name: "W1.MP4",
            startUtc: REAL_T0 + 60,
            durationSec: 240,
            seconds: [],
        });
        wide.recordingMode = "parking";
        const d2 = clip({
            name: "D2.MP4",
            startUtc: REAL_T0 + 90,
            seconds: [...realSeconds(REAL_T0 + 90, 30), ...spoofSeconds(SPOOF_T0 + 90, 30)],
        });
        const d3 = clip({
            name: "D3.MP4",
            startUtc: REAL_T0 + 150,
            seconds: realSeconds(REAL_T0 + 150, 60),
        });
        setGpsSpoofRepair({ cutoffUnix: spoofCutoffUnix(NOW_MS), placements: new Map() });
        for (const c of [d1, d2, d3]) c.recordingMode = "normal";
        markGpsSpoofCandidates([d1, wide, d2, d3], () => null);
        const [t1] = groupTrips([d1]);
        const [tWide] = groupTrips([wide]);
        const [t2] = groupTrips([d2]);
        const [t3] = groupTrips([d3]);

        const links = spoofLinks([t1!, tWide!, t2!, t3!]);
        // Drive 1 ends at Drive 2's first fix (REAL_T0 + 90), NOT Drive 3's (REAL_T0 + 150).
        const d1After = links.get(t1!)?.after;
        expect(d1After).toBeTruthy();
        expect(worldToLon(d1After![1].x)).toBeCloseTo(realPosition(REAL_T0 + 90).lon, 6);
        expect(links.get(tWide!)).toBeUndefined();
        // Drive 2 links cleanly forward to Drive 3's first fix (REAL_T0 + 150).
        const d2After = links.get(t2!)?.after;
        expect(d2After).toBeTruthy();
        expect(worldToLon(d2After![1].x)).toBeCloseTo(realPosition(REAL_T0 + 150).lon, 6);

        // An excluded enclosing wide trip must NOT smuggle a >MAX_UNRECORDED_SEC gap.
        const farDrive = clip({
            name: "D_FAR.MP4",
            startUtc: REAL_T0 + 1800,
            seconds: realSeconds(REAL_T0 + 1800, 60),
        });
        // Keep coordinates nearby (<2 km) so only MAX_UNRECORDED_SEC rejects the 29-min gap.
        const nearPos = realPosition(REAL_T0 + 50);
        farDrive.records = farDrive.records.map((r) => ({ ...r, lat: nearPos.lat, lon: nearPos.lon }));
        farDrive.recordingMode = "normal";
        const hourWide = clip({
            name: "W_HOUR.MP4",
            startUtc: REAL_T0 + 60,
            durationSec: 3600,
            seconds: [],
        });
        hourWide.recordingMode = "parking";
        markGpsSpoofCandidates([d1, hourWide, farDrive], () => null);
        const [tD1] = groupTrips([d1]);
        const [tHourWide] = groupTrips([hourWide]);
        const [tFar] = groupTrips([farDrive]);
        expect(spoofLinks([tD1!, tHourWide!, tFar!]).size).toBe(0);
    });

    it("does not double-count overlapping GPS-less driving trips in totalSec", () => {
        // Two overlapping GPS-less driving trips [60..150] and [90..180] cover 120 s total,
        // not 180 s. Split proportions and speed check must reflect the non-overlapping 120 s.
        const from = real(0);
        const overlap1 = clip({
            name: "O1.MP4",
            startUtc: REAL_T0 + 60,
            durationSec: 90,
            seconds: spoofSeconds(SPOOF_T0, 90),
        });
        const overlap2 = clip({
            name: "O2.MP4",
            startUtc: REAL_T0 + 90,
            durationSec: 90,
            seconds: spoofSeconds(SPOOF_T0 + 30, 90),
        });
        const to = real(3);
        setGpsSpoofRepair({ cutoffUnix: spoofCutoffUnix(NOW_MS), placements: new Map() });
        for (const c of [from, overlap1, overlap2, to]) c.recordingMode = "normal";
        markGpsSpoofCandidates([from, overlap1, overlap2, to], () => null);
        const [tFrom] = groupTrips([from]);
        const [t1] = groupTrips([overlap1]);
        const [t2] = groupTrips([overlap2]);
        const [tTo] = groupTrips([to]);

        const links = spoofLinks([tFrom!, t1!, t2!, tTo!]);
        // `t1` claims [60..150] (90 s) and `t2` claims only the non-overlapping [150..180] (30 s).
        const leg1 = links.get(t1!)!.before!;
        const leg2 = links.get(t2!)!.before!;
        expect(shareOf(leg1[1], REAL_T0 + 59, REAL_T0 + 180)).toBeCloseTo(90 / 120, 4);
        expect(leg2[0]).toEqual(leg1[1]);
        expect(shareOf(leg2[1], REAL_T0 + 59, REAL_T0 + 180)).toBeCloseTo(1, 4);
    });

    it("breaks equal-startUtc ties deterministically in favor of the enclosing trip", () => {
        // Prev [0..100] followed by two same-startUtc trips: GPS-less Short [100..130]
        // and enclosing Long [100..200] whose first real GPS fix starts at 120.
        // Regardless of input order, Long owns the incoming [100..120] leg and Short is skipped.
        const prev = clip({
            name: "P1.MP4",
            startUtc: REAL_T0,
            durationSec: 100,
            seconds: realSeconds(REAL_T0, 100),
        });
        const shortTrip = clip({
            name: "S1.MP4",
            startUtc: REAL_T0 + 100,
            durationSec: 30,
            seconds: spoofSeconds(SPOOF_T0, 30),
        });
        const longTrip = clip({
            name: "L1.MP4",
            startUtc: REAL_T0 + 100,
            durationSec: 100,
            seconds: [...spoofSeconds(SPOOF_T0, 20), ...realSeconds(REAL_T0 + 120, 80)],
        });
        setGpsSpoofRepair({ cutoffUnix: spoofCutoffUnix(NOW_MS), placements: new Map() });
        for (const c of [prev, shortTrip, longTrip]) c.recordingMode = "normal";
        markGpsSpoofCandidates([prev, shortTrip, longTrip], () => null);
        const [tPrev] = groupTrips([prev]);
        const [tShort] = groupTrips([shortTrip]);
        const [tLong] = groupTrips([longTrip]);

        const linksLongFirst = spoofLinks([tPrev!, tLong!, tShort!]);
        const linksShortFirst = spoofLinks([tPrev!, tShort!, tLong!]);

        expect(linksLongFirst.get(tShort!)).toBeUndefined();
        expect(linksShortFirst.get(tShort!)).toBeUndefined();
        expect(linksLongFirst.get(tLong!)?.before).toEqual(linksShortFirst.get(tLong!)?.before);
        expect(linksLongFirst.get(tPrev!)?.after).toEqual(linksShortFirst.get(tPrev!)?.after);
        expect(linksShortFirst.get(tLong!)?.before).toBeTruthy();
    });

    it("finds nothing while the repair is off", () => {
        expect(spoofLinks(groupTrips([real(0), real(1)])).size).toBe(0);
    });
});
