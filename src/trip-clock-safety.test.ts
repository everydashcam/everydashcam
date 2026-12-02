import { describe, expect, it } from "vitest";
import type { GpsRecord } from "./parsers/types.js";
import { cameraFingerprint } from "./parsers/camera-fingerprint.js";
import { classifyFilenameTime, classifyFilenameRecordingKey } from "./parsers/filename/index.js";
import { buildProvisionalCandidate } from "./ui/ingest-candidate.js";
import { analyzeStaleGpsCandidates, findStaleGpsCandidates, usableCandidateRecords } from "./stale-gps.js";
import { groupTrips, rederiveStartUtcForCandidates, tripAllCandidates, type VideoCandidate } from "./trips.js";
import { tripHasRawGps } from "./gps-sync.js";
import { attachRecordsToCandidates } from "./gps-association.js";
import { mergeIntoGpsLog } from "./parser.js";

const NAME_START = Date.UTC(2026, 8, 26, 16, 8, 50) / 1000;
const ZONE = 19800;
const STALE_TIME = Date.UTC(2026, 8, 26, 9, 56, 50) / 1000;

function record(time: number): GpsRecord {
    return {
        unixSeconds: time,
        active: true,
        lat: 10,
        lon: 70,
        speedMs: 0,
        bearingDeg: 0,
        accelXg: 0,
        accelYg: 0,
        accelZg: 0,
        mp4Filename: "",
    };
}

function clip(index: number, channel: "F" | "I" | "R" = "F", isStale = true): VideoCandidate {
    const naive = NAME_START + index * 180;
    const iso = new Date(naive * 1000).toISOString();
    const name = `${iso.slice(0, 10).replaceAll("-", "")}_${iso.slice(11, 19).replaceAll(":", "")}${channel}.MP4`;
    const folder = { F: "Front", I: "Inside", R: "Rear" }[channel];
    const file = {
        file: new File([], name, { lastModified: 0 }),
        relativePath: `card/Video_${folder}/${name}`,
        sourceKey: "card",
    };
    const candidate = buildProvisionalCandidate({
        file,
        fingerprint: cameraFingerprint(file),
        startUtc: STALE_TIME,
        startSource: "gps",
        cameraTzSec: null,
        durationSec: 180,
        appliedExtractors: ["freegps"],
        records: isStale ? [record(STALE_TIME)] : [record(naive - ZONE + 3), record(naive - ZONE + 179)],
    });
    candidate.createdUtc = new Date((naive + 180) * 1000);
    candidate.metadataReady = true;
    return candidate;
}

function frameNames(candidates: VideoCandidate[]): string[][] {
    return groupTrips(candidates)
        .flatMap((trip) =>
            trip.frames.map((frame) =>
                Object.values(frame.channels)
                    .map((candidate) => candidate.file.name)
                    .sort(),
            ),
        )
        .sort((a, b) => a[0]!.localeCompare(b[0]!));
}

describe("colliding recording clocks", () => {
    it("pairs exact sibling recordings despite reordered and missing channels", () => {
        const candidates = [
            clip(0),
            clip(1),
            clip(2),
            clip(2, "I"),
            clip(0, "I"),
            clip(1, "I"),
            clip(2, "R"),
            clip(0, "R"),
        ];
        const expected = [
            [clip(0), clip(0, "I"), clip(0, "R")],
            [clip(1), clip(1, "I")],
            [clip(2), clip(2, "I"), clip(2, "R")],
        ].map((group) => group.map((candidate) => candidate.file.name).sort());
        expect(frameNames(candidates)).toEqual(expected);
        expect(frameNames([...candidates].reverse())).toEqual(expected);
        expect(frameNames(groupTrips(candidates).flatMap(tripAllCandidates))).toEqual(expected);
    });

    it("does not pair different named recordings when only one file per channel remains", () => {
        const candidates = [clip(0), clip(1, "I")];
        candidates[1]!.startUtc += 0.5;
        expect(groupTrips(candidates)).toHaveLength(2);
        expect(frameNames(candidates).every((names) => names.length === 1)).toBe(true);
    });

    it("protects sibling matching across the snap boundary", () => {
        const candidates = [clip(0), clip(1), clip(1, "I"), clip(0, "I")];
        for (const candidate of candidates) candidate.startUtc = candidate.channel === "front" ? 1004.8 : 1005.2;
        expect(frameNames(candidates)).toEqual([
            [clip(0).file.name, clip(0, "I").file.name],
            [clip(1).file.name, clip(1, "I").file.name],
        ]);
    });

    it("keeps different recordings separate across the snap boundary", () => {
        const candidates = [clip(0), clip(1, "I")];
        candidates[0]!.startUtc = 1004.8;
        candidates[1]!.startUtc = 1005.2;
        const expected = candidates.map((candidate) => [candidate.file.name]);
        expect(groupTrips(candidates)).toHaveLength(2);
        expect(frameNames(candidates)).toEqual(expected);
        expect(frameNames([...candidates].reverse())).toEqual(expected);
        expect(frameNames(groupTrips(candidates).flatMap(tripAllCandidates))).toEqual(expected);
    });

    it("keeps sequential recordings together outside the boundary rescue window", () => {
        const candidates = [clip(0), clip(0, "I"), clip(1), clip(1, "I")];
        for (const [i, candidate] of candidates.entries()) {
            candidate.startUtc = i < 2 ? 1000 : 1040;
            candidate.durationSec = 40;
        }
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(2);
        expect(trips[0]!.frames.every((frame) => Object.keys(frame.channels).length === 2)).toBe(true);
    });

    it("keeps ambiguous unnamed clips separate through interval normalization", () => {
        const candidates = [clip(0), clip(1), clip(0, "I")];
        candidates.forEach((candidate, i) => {
            candidate.file = new File([], `clip-${i}.mp4`);
        });
        candidates[2]!.durationSec = 60;
        expect(groupTrips(candidates)).toHaveLength(3);
        expect(frameNames(candidates).every((names) => names.length === 1)).toBe(true);
    });

    it("does not choose between duplicate versions of a sibling recording", () => {
        const candidates = [clip(0), clip(0), clip(0, "I")];
        expect(frameNames(candidates).every((names) => names.length === 1)).toBe(true);
    });

    it("keeps identical recording names from different sources apart", () => {
        const candidates = [clip(0), clip(1), clip(0, "I"), clip(1, "I")];
        candidates[2]!.sourceKey = "other";
        candidates[3]!.sourceKey = "other";
        expect(frameNames(candidates).every((names) => names.length === 1)).toBe(true);
    });

    it("requires the synchronized filename shape for a sibling identity", () => {
        const candidate = clip(0);
        expect(classifyFilenameRecordingKey(candidate)).toBe("20260926_160850");
        candidate.file = new File([], "20260926_160850.MP4");
        expect(classifyFilenameRecordingKey(candidate)).toBeNull();
        candidate.file = new File([], "arbitraryF.MP4");
        expect(classifyFilenameRecordingKey(candidate)).toBeNull();
    });
});

describe("repeated GPS clock recovery", () => {
    it("recovers incomplete sibling channels using their confirmed recording twins", () => {
        const candidates = [
            clip(0),
            clip(1),
            clip(2),
            clip(0, "I"),
            clip(2, "R"),
            clip(3, "F", false),
            clip(4, "F", false),
        ];
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
        expect(candidates.slice(0, 5).every((candidate) => candidate.hasStaleGps)).toBe(true);
        expect(candidates[3]!.startUtc).toBe(candidates[0]!.startUtc);
        expect(candidates[4]!.startUtc).toBe(candidates[2]!.startUtc);
        expect(groupTrips(candidates)).toHaveLength(1);
    });

    it("recovers filenames from healthy recordings and withholds stale fixes without altering them", () => {
        const stale = [clip(0), clip(1), clip(2)];
        const raw = stale.map((candidate) => structuredClone(candidate.records));
        const healthy = [clip(3, "F", false), clip(4, "F", false)];
        const candidates = [...stale, ...healthy];
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
        for (const [i, candidate] of stale.entries()) {
            expect(candidate.hasStaleGps).toBe(true);
            expect(candidate.startUtc, candidate.file.name).toBe(NAME_START + i * 180 - ZONE);
            expect(candidate.startSource).toBe("name");
            expect(candidate.hasUncalibratedClock).toBe(false);
            expect(candidate.cameraTzSec).toBe(ZONE);
            expect(candidate.records).toEqual(raw[i]);
        }
        expect(healthy.every((candidate) => !candidate.hasStaleGps)).toBe(true);
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.records).toHaveLength(4);
        expect(trips[0]!.records.every((point) => point.unixSeconds !== STALE_TIME)).toBe(true);
        rederiveStartUtcForCandidates([...candidates].reverse(), classifyFilenameTime);
        expect(groupTrips(candidates)).toEqual(trips);
        expect(stale.map((candidate) => candidate.records)).toEqual(raw);
    });

    it("uses the local filename clock without claiming UTC calibration when no healthy run exists", () => {
        const candidates = [clip(0), clip(1), clip(2)];
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
        expect(candidates.map((candidate) => candidate.startUtc)).toEqual([
            NAME_START,
            NAME_START + 180,
            NAME_START + 360,
        ]);
        expect(candidates.every((candidate) => candidate.hasUncalibratedClock && candidate.cameraTzSec === null)).toBe(
            true,
        );
        const trip = groupTrips(candidates)[0]!;
        expect(trip.records).toEqual([]);
        expect(tripHasRawGps(trip)).toBe(false);
    });

    it("does not count simultaneous healthy channels as independent clock calibration", () => {
        const candidates = [clip(0), clip(1), clip(2), clip(3, "F", false), clip(3, "I", false), clip(3, "R", false)];
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
        expect(candidates.slice(0, 3).every((candidate) => candidate.hasUncalibratedClock)).toBe(true);
    });

    it("does not borrow healthy clocks from another source or beyond the inheritance window", () => {
        for (const otherSource of [true, false]) {
            const stale = [clip(0), clip(1), clip(2)];
            const healthy = [clip(otherSource ? 3 : 2000, "F", false), clip(otherSource ? 4 : 2001, "F", false)];
            if (otherSource) for (const candidate of healthy) candidate.sourceKey = "other";
            rederiveStartUtcForCandidates([...stale, ...healthy], classifyFilenameTime);
            expect(stale.every((candidate) => candidate.hasUncalibratedClock)).toBe(true);
        }
    });

    it("rejects a nearby calibration run whose recording clocks disagree", () => {
        const stale = [clip(0), clip(1), clip(2)];
        const healthy = [clip(3, "F", false), clip(4, "F", false)];
        for (const point of healthy[1]!.records) point.unixSeconds -= 900;
        rederiveStartUtcForCandidates([...stale, ...healthy], classifyFilenameTime);
        expect(stale.every((candidate) => candidate.hasUncalibratedClock)).toBe(true);
    });

    it("recomputes the verdict when GPS is replaced and permits an attached external track", () => {
        const candidates = [clip(0), clip(1), clip(2)];
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
        candidates[0]!.records = [record(NAME_START - ZONE), record(NAME_START - ZONE + 179)];
        candidates[1]!.records = [{ ...record(NAME_START - ZONE + 180), externalTrack: true }];
        expect(usableCandidateRecords(candidates[1]!)).toEqual(candidates[1]!.records);
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
        expect(candidates.every((candidate) => !candidate.hasStaleGps && !candidate.hasUncalibratedClock)).toBe(true);
    });

    it("preserves recovered clocks and external tracks when GPX is added to stale GPS", () => {
        const candidates = [clip(0), clip(1), clip(2)];
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
        const starts = candidates.map((candidate) => candidate.startUtc);
        const raw = candidates.map((candidate) => structuredClone(candidate.records));
        const external = [
            { ...record(STALE_TIME - 1), externalTrack: true },
            { ...record(NAME_START), externalTrack: true },
            { ...record(NAME_START + 500), externalTrack: true },
        ];
        candidates[0]!.records = [...external.slice(0, 1), ...candidates[0]!.records, ...external.slice(1)];

        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
        expect(candidates.every((candidate) => candidate.hasStaleGps && candidate.hasUncalibratedClock)).toBe(true);
        expect(candidates.map((candidate) => candidate.startUtc)).toEqual(starts);
        expect(candidates.map((candidate) => candidate.records.filter((point) => !point.externalTrack))).toEqual(raw);
        expect(candidates.flatMap(usableCandidateRecords)).toEqual(external);
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.records).toEqual(external);
        expect(tripHasRawGps(trips[0]!)).toBe(true);
        rederiveStartUtcForCandidates([...candidates].reverse(), classifyFilenameTime);
        expect(groupTrips(candidates)).toEqual(trips);
    });

    it("recognizes raw duplicate fixes and both container timestamp conventions", () => {
        const candidates = [clip(0), clip(1), clip(2)];
        for (const candidate of candidates) {
            candidate.records.push({ ...candidate.records[0]! });
            candidate.createdUtc = new Date(candidate.createdUtc!.getTime() - 180000);
        }
        expect(findStaleGpsCandidates(candidates, classifyFilenameTime).size).toBe(3);
    });

    it.each([
        "single",
        "two",
        "siblings",
        "copies",
        "overlapping",
        "event",
        "timelapse",
        "pending",
        "container",
        "source",
        "progressing",
        "unsynced",
        "external",
    ])("does not infer a stale GPS clock from %s evidence", (kind) => {
        let candidates = [clip(0), clip(1), clip(2)];
        if (kind === "single") candidates = [clip(0)];
        if (kind === "two") candidates = [clip(0), clip(1)];
        if (kind === "siblings") candidates = [clip(0), clip(0, "I"), clip(0, "R")];
        if (kind === "copies") candidates = [clip(0), clip(0), clip(0)];
        for (const [i, candidate] of candidates.entries()) {
            if (kind === "overlapping") candidate.durationSec = 600;
            if (kind === "event") candidate.recordingMode = "event";
            if (kind === "timelapse") candidate.isTimelapse = true;
            if (kind === "pending") candidate.metadataReady = false;
            if (kind === "container") candidate.createdUtc = candidates[0]!.createdUtc;
            if (kind === "source") candidate.sourceKey = `source-${i}`;
            if (kind === "progressing") candidate.records.push(record(STALE_TIME + 1));
            if (kind === "unsynced") candidate.records[0]!.timeUnsynced = true;
            if (kind === "external") candidate.records[0]!.externalTrack = true;
        }
        expect(findStaleGpsCandidates(candidates, classifyFilenameTime).size).toBe(0);
    });
});

describe("stale GPS carryover from an advancing predecessor", () => {
    const DRIVE_START = Date.UTC(2026, 10, 30, 17, 28, 0) / 1000;
    const CET = 3600;

    function fix(time: number, lat = 45, lon = 9): GpsRecord {
        return {
            unixSeconds: time,
            active: true,
            lat,
            lon,
            speedMs: 0,
            bearingDeg: 0,
            accelXg: 0,
            accelYg: 0,
            accelZg: 0,
            mp4Filename: "",
        };
    }

    function novatekClip(
        offsetSec: number,
        seq: number,
        durationSec: number,
        records: GpsRecord[],
        channel: "F" | "R" = "F",
        createdUtc: Date | null = null,
    ): VideoCandidate {
        const naive = DRIVE_START + offsetSec;
        const iso = new Date(naive * 1000).toISOString();
        const name = `${iso.slice(0, 4)}_${iso.slice(5, 7)}${iso.slice(8, 10)}_${iso.slice(11, 19).replaceAll(":", "")}_${String(seq).padStart(6, "0")}${channel}.MP4`;
        const file = {
            file: new File([], name, { lastModified: 0 }),
            relativePath: `DCIM/Movie/${name}`,
            sourceKey: "card",
        };
        const candidate = buildProvisionalCandidate({
            file,
            fingerprint: cameraFingerprint(file),
            startUtc: 0,
            startSource: "name",
            cameraTzSec: null,
            durationSec,
            appliedExtractors: ["freegps"],
            records,
        });
        candidate.createdUtc = createdUtc;
        candidate.metadataReady = true;
        return candidate;
    }

    function liveTrack(startUtc: number, seconds: number, baseLat = 45, baseLon = 9): GpsRecord[] {
        return Array.from({ length: seconds }, (_, i) => fix(startUtc + i, baseLat + i * 0.0001, baseLon + i * 0.0001));
    }

    it("keeps a garage-entry frozen tail clip in one trip when mvhd.creation_time is absent", () => {
        const utc0 = DRIVE_START - CET;
        const c0 = novatekClip(0, 1, 60, liveTrack(utc0, 60, 45.0, 9.0));
        const c1 = novatekClip(60, 2, 60, liveTrack(utc0 + 60, 60, 45.01, 9.01));
        // Enters garage at 0:29: 30 live fixes followed by 30 frozen copies of the last fix.
        const garageLive = liveTrack(utc0 + 120, 30, 45.02, 9.02);
        const frozenFix = garageLive[garageLive.length - 1]!;
        const c2 = novatekClip(120, 3, 60, [...garageLive, ...Array.from({ length: 30 }, () => ({ ...frozenFix }))]);
        // Short 10s tail before ignition off repeats the same frozen fix 31s old.
        const tailRaw = Array.from({ length: 10 }, () => ({ ...frozenFix }));
        const c3 = novatekClip(180, 4, 10, tailRaw);
        const tailSnapshot = structuredClone(tailRaw);

        const candidates = [c0, c1, c2, c3];
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);

        expect(c0.hasStaleGps, "healthy clip 0").toBe(false);
        expect(c1.hasStaleGps, "healthy clip 1").toBe(false);
        expect(c2.hasStaleGps, "clip that freezes mid-way stays live").toBe(false);
        expect(c3.hasStaleGps, "frozen tail clip flagged stale").toBe(true);
        expect(c3.hasUncalibratedClock, "tail clip recovers calibrated UTC").toBe(false);
        expect(c3.records, "raw records preserved for diagnostics").toEqual(tailSnapshot);

        expect(candidates.map((c) => c.startUtc)).toEqual([utc0, utc0 + 60, utc0 + 120, utc0 + 180]);
        const trips = groupTrips(candidates);
        expect(trips, "no phantom split at garage entry").toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(4);
        expect(trips[0]!.durationSec).toBe(190);

        // Idempotent across reversed order and repeated sweeps.
        rederiveStartUtcForCandidates([...candidates].reverse(), classifyFilenameTime);
        expect(candidates.map((c) => c.startUtc)).toEqual([utc0, utc0 + 60, utc0 + 120, utc0 + 180]);
        expect(groupTrips(candidates)).toHaveLength(1);
    });

    it("prevents a subtle 4s frozen tail from shifting an entire drive early", () => {
        const utc0 = DRIVE_START - CET;
        const c0 = novatekClip(0, 1, 60, liveTrack(utc0, 60, 45.0, 9.0));
        const c1 = novatekClip(60, 2, 60, liveTrack(utc0 + 60, 60, 45.01, 9.01));
        const live2 = liveTrack(utc0 + 120, 56, 45.02, 9.02);
        const frozenFix = live2[live2.length - 1]!;
        const c2 = novatekClip(120, 3, 60, [...live2, ...Array.from({ length: 4 }, () => ({ ...frozenFix }))]);
        const c3 = novatekClip(
            180,
            4,
            7,
            Array.from({ length: 7 }, () => ({ ...frozenFix })),
        );

        const candidates = [c0, c1, c2, c3];
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);

        expect(c3.hasStaleGps).toBe(true);
        expect(candidates.map((c) => c.startUtc)).toEqual([utc0, utc0 + 60, utc0 + 120, utc0 + 180]);
    });

    it("recovers multiple consecutive frozen clips inside an underground garage", () => {
        const utc0 = DRIVE_START - CET;
        const c0 = novatekClip(0, 1, 60, liveTrack(utc0, 60, 45.0, 9.0));
        const live1 = liveTrack(utc0 + 60, 25, 45.01, 9.01);
        const frozenFix = live1[live1.length - 1]!;
        const c1 = novatekClip(60, 2, 60, [...live1, ...Array.from({ length: 35 }, () => ({ ...frozenFix }))]);
        const c2 = novatekClip(
            120,
            3,
            60,
            Array.from({ length: 60 }, () => ({ ...frozenFix })),
        );
        const c3 = novatekClip(
            180,
            4,
            35,
            Array.from({ length: 35 }, () => ({ ...frozenFix })),
        );

        const candidates = [c0, c1, c2, c3];
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);

        expect(c2.hasStaleGps).toBe(true);
        expect(c3.hasStaleGps).toBe(true);
        expect(candidates.map((c) => c.startUtc)).toEqual([utc0, utc0 + 60, utc0 + 120, utc0 + 180]);
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.durationSec).toBe(215);
    });

    it("withholds only the carried-over leading fix when GPS recovers mid-clip after a tunnel", () => {
        const utc0 = DRIVE_START - CET;
        const c0 = novatekClip(0, 1, 60, liveTrack(utc0, 60, 45.0, 9.0));
        // Enters tunnel at 0:40 of clip 1.
        const live1 = liveTrack(utc0 + 60, 40, 45.01, 9.01);
        const frozenFix = live1[live1.length - 1]!;
        const c1 = novatekClip(60, 2, 60, [...live1, ...Array.from({ length: 20 }, () => ({ ...frozenFix }))]);
        // Clip 2 is entirely inside the tunnel.
        const c2 = novatekClip(
            120,
            3,
            60,
            Array.from({ length: 60 }, () => ({ ...frozenFix })),
        );
        // Clip 3 opens with 15 frozen copies, then exits the tunnel with live fixes.
        const liveAfterTunnel = liveTrack(utc0 + 195, 45, 45.03, 9.03);
        const externalPoint: GpsRecord = { ...fix(utc0 + 185, 45.025, 9.025), externalTrack: true };
        const exitRaw = [...Array.from({ length: 15 }, () => ({ ...frozenFix })), externalPoint, ...liveAfterTunnel];
        const c3 = novatekClip(180, 4, 60, exitRaw);
        const exitSnapshot = structuredClone(exitRaw);

        const candidates = [c0, c1, c2, c3];
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);

        expect(c2.hasStaleGps, "fully frozen tunnel clip").toBe(true);
        expect(c2.staleLeadingFix).toBeUndefined();
        expect(c3.hasStaleGps, "tunnel-exit clip keeps live half").toBe(false);
        expect(c3.staleLeadingFix).toEqual({
            unixSeconds: frozenFix.unixSeconds,
            lat: frozenFix.lat,
            lon: frozenFix.lon,
        });
        expect(c3.records, "raw records stay unmutated").toEqual(exitSnapshot);
        expect(usableCandidateRecords(c3), "withholds leading frozen rows but keeps external and live rows").toEqual([
            externalPoint,
            ...liveAfterTunnel,
        ]);
        expect(candidates.map((c) => c.startUtc)).toEqual([utc0, utc0 + 60, utc0 + 120, utc0 + 180]);
        expect(groupTrips(candidates)).toHaveLength(1);

        // Idempotent on reversed re-sweep.
        rederiveStartUtcForCandidates([...candidates].reverse(), classifyFilenameTime);
        expect(candidates.map((c) => c.startUtc)).toEqual([utc0, utc0 + 60, utc0 + 120, utc0 + 180]);
        expect(groupTrips(candidates)).toHaveLength(1);
    });

    it("propagates carryover verdicts to simultaneous rear channels even without container timestamps", () => {
        const utc0 = DRIVE_START - CET;
        const c0 = novatekClip(0, 1, 60, liveTrack(utc0, 60, 45.0, 9.0), "F");
        const live1 = liveTrack(utc0 + 60, 30, 45.01, 9.01);
        const frozenFix = live1[live1.length - 1]!;
        const c1 = novatekClip(60, 2, 60, [...live1, ...Array.from({ length: 30 }, () => ({ ...frozenFix }))], "F");
        const c2F = novatekClip(
            120,
            3,
            20,
            Array.from({ length: 20 }, () => ({ ...frozenFix })),
            "F",
        );
        const c2R = novatekClip(
            120,
            3,
            20,
            Array.from({ length: 20 }, () => ({ ...frozenFix })),
            "R",
        );
        const live3 = liveTrack(utc0 + 200, 40, 45.03, 9.03);
        const c3F = novatekClip(180, 4, 60, [{ ...frozenFix }, ...live3], "F");
        const c3R = novatekClip(180, 4, 60, [{ ...frozenFix }, ...live3], "R");

        const analysis = analyzeStaleGpsCandidates([c0, c1, c2F, c2R, c3F, c3R], classifyFilenameTime);
        expect(analysis.stale.has(c2F)).toBe(true);
        expect(analysis.stale.has(c2R)).toBe(true);
        expect(analysis.staleLeadingFix.get(c3F)).toEqual({
            unixSeconds: frozenFix.unixSeconds,
            lat: frozenFix.lat,
            lon: frozenFix.lon,
        });
        expect(analysis.staleLeadingFix.get(c3R)).toEqual(analysis.staleLeadingFix.get(c3F));
    });

    it("does not flag overlapping copies, moving multi-Hz boundary fixes, or contradictory container timestamps", () => {
        const utc0 = DRIVE_START - CET;
        const live0 = liveTrack(utc0, 60, 45.0, 9.0);
        const tail = live0[live0.length - 1]!;
        const pred = novatekClip(0, 1, 60, live0, "F", new Date((DRIVE_START + 60) * 1000));

        // Same nameTime (overlapping copy, not a later recording).
        const sameName = novatekClip(0, 2, 10, [{ ...tail }], "F", new Date((DRIVE_START + 10) * 1000));
        // Moving multi-Hz boundary: same second as tail, but coordinates already moved within that second.
        const movingMultiHz = novatekClip(
            60,
            3,
            60,
            [
                { ...tail },
                fix(tail.unixSeconds, tail.lat + 0.0002, tail.lon + 0.0002),
                ...liveTrack(utc0 + 60, 59, 45.02, 9.02),
            ],
            "F",
            new Date((DRIVE_START + 120) * 1000),
        );
        // Contradictory container timestamp: createdUtc did not advance with nameTime.
        const staleContainer = novatekClip(120, 4, 60, [{ ...tail }], "F", new Date((DRIVE_START + 60) * 1000));

        const analysis = analyzeStaleGpsCandidates(
            [pred, sameName, movingMultiHz, staleContainer],
            classifyFilenameTime,
        );
        expect(analysis.stale.size).toBe(0);
        expect(analysis.staleLeadingFix.size).toBe(0);
    });

    it("preserves a shared live boundary fix on inclusive [0..60] + [60] clips", () => {
        const utc0 = DRIVE_START - CET;
        // Stationary car at boundary second 60: pred covers [0..60] inclusive,
        // next clip has only that boundary point or continues ticking [60..120].
        const predWarm = novatekClip(0, 1, 60, [...liveTrack(utc0, 60, 45.0, 9.0), fix(utc0 + 60, 45.01, 9.01)]);
        const boundaryFix = fix(utc0 + 60, 45.01, 9.01);
        const nextSingle = novatekClip(60, 2, 10, [{ ...boundaryFix }]);
        const nextAdvancing = novatekClip(60, 3, 60, [{ ...boundaryFix }, ...liveTrack(utc0 + 61, 59, 45.01, 9.01)]);

        const singleAnalysis = analyzeStaleGpsCandidates([predWarm, nextSingle], classifyFilenameTime);
        expect(singleAnalysis.stale.size, "inclusive boundary single-point clip stays healthy").toBe(0);
        expect(singleAnalysis.staleLeadingFix.size).toBe(0);

        const advAnalysis = analyzeStaleGpsCandidates([predWarm, nextAdvancing], classifyFilenameTime);
        expect(advAnalysis.stale.size).toBe(0);
        expect(advAnalysis.staleLeadingFix.size, "inclusive boundary advancing clip keeps t=0 fix").toBe(0);

        // Also check when pred itself had 10s cold-start lag ([10..60] inclusive):
        // advancing next clip keeps its t=0 fix, and a single-point next clip is
        // preserved when any warm clip in the run corroborates the offset.
        const predCold = novatekClip(0, 4, 60, [...liveTrack(utc0 + 10, 50, 45.0, 9.0), { ...boundaryFix }]);
        const warmAfter = novatekClip(120, 5, 60, liveTrack(utc0 + 120, 60, 45.02, 9.02));
        expect(analyzeStaleGpsCandidates([predCold, nextSingle, warmAfter], classifyFilenameTime).stale.size).toBe(0);
        expect(analyzeStaleGpsCandidates([predCold, nextAdvancing], classifyFilenameTime).staleLeadingFix.size).toBe(0);
    });

    it("detects a 2-clip frozen tail even after mergeIntoGpsLog deduplicates repeated records", () => {
        const utc0 = DRIVE_START - CET;
        const garageLive = liveTrack(utc0, 30, 45.02, 9.02);
        const frozenFix = garageLive[garageLive.length - 1]!;
        const c0 = novatekClip(0, 1, 60, []);
        const c1 = novatekClip(60, 2, 60, []);

        const c0Raw = [
            ...garageLive.map((r) => ({ ...r, mp4Filename: c0.file.name })),
            ...Array.from({ length: 30 }, () => ({ ...frozenFix, mp4Filename: c0.file.name })),
        ];
        const c1Raw = Array.from({ length: 60 }, () => ({ ...frozenFix, mp4Filename: c1.file.name }));
        // Run through the real ingest log pipeline (dedupRecords + thinDenseRecords).
        const log = mergeIntoGpsLog(null, {
            records: [...c0Raw, ...c1Raw],
            appliedExtractors: ["freegps"],
            skipped: [],
        });
        attachRecordsToCandidates(log, [c0, c1], [c0, c1]);

        expect(c0.records, "dedupRecords collapsed 30 trailing duplicates to 1").toHaveLength(30);
        expect(c1.records, "dedupRecords collapsed 60 frozen duplicates to 1").toHaveLength(1);
        rederiveStartUtcForCandidates([c0, c1], classifyFilenameTime);
        expect(c0.hasStaleGps).toBe(false);
        expect(c1.hasStaleGps, "2-clip frozen tail is still detected after dedup").toBe(true);
        expect(c1.hasUncalibratedClock, "carryover witness recovers camera clock without browser TZ fallback").toBe(
            false,
        );
        expect([c0.startUtc, c1.startUtc]).toEqual([utc0, utc0 + 60]);
        expect(groupTrips([c0, c1]), "2-clip pair stays one trip regardless of browser timezone").toHaveLength(1);
    });

    it("recovers a 2-clip subtle freeze and transitive carryover chain on the witness clock", () => {
        const utc0 = DRIVE_START - CET;
        // Clip 0 freezes at 0:56 (4s before end); clip 1 repeats that fix; clip 2R
        // is an orphan rear continuation via clip 1R. Only 1 healthy clip exists.
        const live0 = liveTrack(utc0, 57, 45.0, 9.0);
        const frozenFix = live0[live0.length - 1]!;
        const c0F = novatekClip(0, 1, 60, live0, "F");
        const c1F = novatekClip(60, 2, 60, [{ ...frozenFix }], "F");
        const c1R = novatekClip(60, 2, 60, [{ ...frozenFix }], "R");
        const c2R = novatekClip(120, 3, 60, [{ ...frozenFix }], "R");

        // Pure 2-clip pair first.
        rederiveStartUtcForCandidates([c0F, c1F], classifyFilenameTime);
        expect(c1F.hasStaleGps).toBe(true);
        expect(c1F.hasUncalibratedClock).toBe(false);
        expect([c0F.startUtc, c1F.startUtc]).toEqual([utc0, utc0 + 60]);
        expect(groupTrips([c0F, c1F])).toHaveLength(1);

        // Full chain with sibling and orphan rear continuation.
        const all = [c0F, c1F, c1R, c2R];
        rederiveStartUtcForCandidates(all, classifyFilenameTime);
        expect(c1F.hasStaleGps && c1R.hasStaleGps && c2R.hasStaleGps).toBe(true);
        expect(all.every((c) => !c.hasUncalibratedClock)).toBe(true);
        expect(all.map((c) => c.startUtc)).toEqual([utc0, utc0 + 60, utc0 + 60, utc0 + 120]);
        expect(groupTrips(all)).toHaveLength(1);
    });

    it("uses a tunnel-exit clip's first usable live fix when checking a subsequent frozen tail", () => {
        const utc0 = DRIVE_START - CET;
        // Clip 0 freezes at 0:40; clip 1 opens on 0:40 (staleLeadingFix), exits
        // at 1:20..1:50, then freezes at 1:50; clip 2 repeats 1:50 (10s stale).
        const live0 = liveTrack(utc0, 41, 45.0, 9.0);
        const tunnelFix = live0[live0.length - 1]!;
        const c0 = novatekClip(0, 1, 60, live0);

        const live1 = liveTrack(utc0 + 80, 31, 45.01, 9.01);
        const garageFix = live1[live1.length - 1]!;
        const c1 = novatekClip(60, 2, 60, [{ ...tunnelFix }, ...live1]);
        const c2 = novatekClip(120, 3, 20, [{ ...garageFix }]);

        const candidates = [c0, c1, c2];
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);

        expect(c1.staleLeadingFix).toEqual({
            unixSeconds: tunnelFix.unixSeconds,
            lat: tunnelFix.lat,
            lon: tunnelFix.lon,
        });
        expect(c2.hasStaleGps, "clip 2 caught using clip 1's live secondUnix, not rejected firstUnix").toBe(true);
        expect(candidates.map((c) => c.startUtc)).toEqual([utc0, utc0 + 60, utc0 + 120]);
        expect(groupTrips(candidates)).toHaveLength(1);
    });

    it("cascades sibling stale confirmation to a subsequent orphan rear clip", () => {
        const utc0 = DRIVE_START - CET;
        const c0F = novatekClip(0, 1, 60, liveTrack(utc0, 60, 45.0, 9.0), "F");
        const live1 = liveTrack(utc0 + 60, 30, 45.01, 9.01);
        const frozenFix = live1[live1.length - 1]!;
        const c1F = novatekClip(60, 2, 60, live1, "F");
        const c2F = novatekClip(120, 3, 60, [{ ...frozenFix }], "F");
        const c2R = novatekClip(120, 3, 60, [{ ...frozenFix }], "R");
        // Clip 3 exists only on the rear channel (front 3F missing).
        const c3R = novatekClip(180, 4, 60, [{ ...frozenFix }], "R");

        const analysis = analyzeStaleGpsCandidates([c0F, c1F, c2F, c2R, c3R], classifyFilenameTime);
        expect(analysis.stale.has(c2F)).toBe(true);
        expect(analysis.stale.has(c2R)).toBe(true);
        expect(analysis.stale.has(c3R), "orphan rear clip inherits confirmation via 2R").toBe(true);
    });

    it("lets independent single-point clips with distinct timestamps vote in date-slip correction", () => {
        const DAY = 86_400;
        const base = Date.UTC(2026, 0, 15, 10, 50, 0) / 1000;
        const makeClip = (offsetSec: number, seq: number, records: GpsRecord[]): VideoCandidate => {
            const naive = base + offsetSec;
            const iso = new Date(naive * 1000).toISOString();
            const name = `${iso.slice(0, 4)}_${iso.slice(5, 7)}${iso.slice(8, 10)}_${iso.slice(11, 19).replaceAll(":", "")}_${String(seq).padStart(6, "0")}F.MP4`;
            const file = {
                file: new File([], name, { lastModified: 0 }),
                relativePath: `DCIM/Movie/${name}`,
                sourceKey: "single-pt-slip",
            };
            const candidate = buildProvisionalCandidate({
                file,
                fingerprint: cameraFingerprint(file),
                startUtc: 0,
                startSource: "name",
                cameraTzSec: null,
                durationSec: 60,
                appliedExtractors: ["freegps"],
                records,
            });
            candidate.createdUtc = null;
            candidate.metadataReady = true;
            return candidate;
        };

        // Three healthy 1-point clips on date D + one multi-point clip slipped to D - 1.
        const c0 = makeClip(0, 1, [fix(base, 45.0, 9.0)]);
        const c1 = makeClip(60, 2, [fix(base + 60, 45.01, 9.01)]);
        const c2 = makeClip(120, 3, [fix(base + 120, 45.02, 9.02)]);
        const slipped = makeClip(180, 4, liveTrack(base + 180 - DAY, 30, 45.03, 9.03));

        rederiveStartUtcForCandidates([c0, c1, c2, slipped], classifyFilenameTime);
        expect(c0.records[0]!.unixSeconds, "healthy 1-point clips stay on date D").toBe(base);
        expect(c1.records[0]!.unixSeconds).toBe(base + 60);
        expect(c2.records[0]!.unixSeconds).toBe(base + 120);
        expect(slipped.records[0]!.unixSeconds, "slipped clip moves to date D").toBe(base + 180);
    });

    it("withholds a stale leading prefix after a Rule-1 confirmed repeated-GPS run", () => {
        // Clips 0..2 are stuck on STALE_TIME (confirmed by Rule 1 via advancing mvhd).
        // Clip 3 opens on STALE_TIME then acquires live GPS 20s in.
        const c0 = clip(0);
        const c1 = clip(1);
        const c2 = clip(2);
        const liveStart = NAME_START + 3 * 180 - ZONE;
        const c3 = clip(3, "F", false);
        c3.records = [record(STALE_TIME), record(STALE_TIME), record(liveStart + 20), record(liveStart + 179)];
        const c4 = clip(4, "F", false);

        const candidates = [c0, c1, c2, c3, c4];
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);

        expect(c0.hasStaleGps && c1.hasStaleGps && c2.hasStaleGps).toBe(true);
        expect(c3.hasStaleGps, "clip 3 keeps its live GPS after recovery").toBe(false);
        expect(c3.staleLeadingFix).toEqual({ unixSeconds: STALE_TIME, lat: 10, lon: 70 });
        expect(usableCandidateRecords(c3).map((r) => r.unixSeconds)).toEqual([liveStart + 20, liveStart + 179]);
        expect(c3.startUtc).toBe(liveStart);
        expect(groupTrips(candidates)).toHaveLength(1);
    });

    it("propagates confirmed stale fixes across asymmetric front/rear channels in both directions", () => {
        const utc0 = DRIVE_START - CET;
        const c0F = novatekClip(0, 1, 60, liveTrack(utc0, 60, 45.0, 9.0), "F");
        const live1 = liveTrack(utc0 + 60, 30, 45.01, 9.01);
        const frozenFix = live1[live1.length - 1]!;
        const c1F = novatekClip(60, 2, 60, [...live1, ...Array.from({ length: 30 }, () => ({ ...frozenFix }))], "F");

        // Direction 1: front is all-stale, rear at the same moment catches live GPS after a gap.
        const c2FStale = novatekClip(
            120,
            3,
            60,
            Array.from({ length: 60 }, () => ({ ...frozenFix })),
            "F",
        );
        const c2RRecover = novatekClip(120, 3, 60, [{ ...frozenFix }, ...liveTrack(utc0 + 170, 10, 45.02, 9.02)], "R");

        const dir1 = analyzeStaleGpsCandidates([c0F, c1F, c2FStale, c2RRecover], classifyFilenameTime);
        expect(dir1.stale.has(c2FStale)).toBe(true);
        expect(dir1.stale.has(c2RRecover)).toBe(false);
        expect(dir1.staleLeadingFix.get(c2RRecover)).toEqual({
            unixSeconds: frozenFix.unixSeconds,
            lat: frozenFix.lat,
            lon: frozenFix.lon,
        });

        // Direction 2: front recovers mid-clip (staleLeadingFix), rear stays all-stale.
        const c2FRecover = novatekClip(120, 4, 60, [{ ...frozenFix }, ...liveTrack(utc0 + 170, 10, 45.02, 9.02)], "F");
        const c2RStale = novatekClip(
            120,
            4,
            60,
            Array.from({ length: 60 }, () => ({ ...frozenFix })),
            "R",
        );

        const dir2 = analyzeStaleGpsCandidates([c0F, c1F, c2FRecover, c2RStale], classifyFilenameTime);
        expect(dir2.staleLeadingFix.get(c2FRecover)).toEqual({
            unixSeconds: frozenFix.unixSeconds,
            lat: frozenFix.lat,
            lon: frozenFix.lon,
        });
        expect(dir2.stale.has(c2RStale)).toBe(true);
    });

    it("keeps frozen tail detection order-independent when progressive batches flip a date-slip majority", () => {
        const DAY = 86_400;
        const base = Date.UTC(2026, 0, 15, 10, 50, 0) / 1000;
        const makeSlipClip = (offsetSec: number, seq: number, rawRecords: GpsRecord[]): VideoCandidate => {
            const naive = base + offsetSec;
            const iso = new Date(naive * 1000).toISOString();
            const name = `${iso.slice(0, 4)}_${iso.slice(5, 7)}${iso.slice(8, 10)}_${iso.slice(11, 19).replaceAll(":", "")}_${String(seq).padStart(6, "0")}F.MP4`;
            const file = {
                file: new File([], name, { lastModified: 0 }),
                relativePath: `DCIM/Movie/${name}`,
                sourceKey: "slip-card",
            };
            const candidate = buildProvisionalCandidate({
                file,
                fingerprint: cameraFingerprint(file),
                startUtc: 0,
                startSource: "name",
                cameraTzSec: null,
                durationSec: 60,
                appliedExtractors: ["freegps"],
                records: rawRecords,
            });
            candidate.createdUtc = null;
            candidate.metadataReady = true;
            return candidate;
        };

        // Predecessor + frozen tail sit on raw UTC date D; later clips wrap past
        // firmware midnight so their raw timestamps sit a day earlier (D - 1).
        const buildSet = () => {
            const predLive = liveTrack(base, 30, 45.0, 9.0);
            const tailFix = predLive[predLive.length - 1]!;
            const pred = makeSlipClip(0, 1, [...predLive, ...Array.from({ length: 30 }, () => ({ ...tailFix }))]);
            const frozen = makeSlipClip(
                60,
                2,
                Array.from({ length: 10 }, () => ({ ...tailFix })),
            );
            frozen.durationSec = 10;
            const later1 = makeSlipClip(3600, 3, liveTrack(base + 3600 - DAY, 60, 45.01, 9.01));
            const later2 = makeSlipClip(3660, 4, liveTrack(base + 3660 - DAY, 60, 45.02, 9.02));
            const later3 = makeSlipClip(3720, 5, liveTrack(base + 3720 - DAY, 60, 45.03, 9.03));
            return { pred, frozen, later: [later1, later2, later3] };
        };

        // Progressive load: batch 1 marks frozen stale; batch 2 flips the date-slip majority.
        const progressive = buildSet();
        rederiveStartUtcForCandidates([progressive.pred, progressive.frozen], classifyFilenameTime);
        expect(progressive.frozen.hasStaleGps).toBe(true);
        const progAll = [progressive.pred, progressive.frozen, ...progressive.later];
        rederiveStartUtcForCandidates(progAll, classifyFilenameTime);

        // Single-batch load of the exact same clips.
        const single = buildSet();
        const singleAll = [single.pred, single.frozen, ...single.later];
        rederiveStartUtcForCandidates(singleAll, classifyFilenameTime);

        expect(progressive.frozen.hasStaleGps, "progressive load retains stale verdict").toBe(true);
        expect(single.frozen.hasStaleGps, "single-batch load detects stale verdict").toBe(true);
        expect(progAll.map((c) => c.startUtc)).toEqual(singleAll.map((c) => c.startUtc));
    });

    it("keeps the carryover witness when a third stamped frozen clip also proves repetition", () => {
        const utc0 = DRIVE_START - CET;
        // Container stamps are true UTC, so repetition alone is provable (Rule 1).
        const stamp = (offsetSec: number) => new Date((utc0 + offsetSec) * 1000);
        const live0 = liveTrack(utc0, 30, 45.0, 9.0);
        const frozenFix = live0[live0.length - 1]!;
        const c0 = novatekClip(0, 1, 60, live0, "F", stamp(0));
        const frozen = [60, 120, 180].map((offsetSec, i) =>
            novatekClip(offsetSec, i + 2, 60, [{ ...frozenFix }], "F", stamp(offsetSec)),
        );
        const candidates = [c0, ...frozen];

        const analysis = analyzeStaleGpsCandidates(candidates, classifyFilenameTime);
        expect(analysis.stale.size, "repetition rule flags every frozen clip").toBe(3);
        for (const clip of frozen) {
            expect(analysis.stale.has(clip), clip.file.name).toBe(true);
            expect(analysis.carryoverWitness.get(clip), clip.file.name).toBe(c0);
        }

        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
        expect(frozen.map((c) => c.hasUncalibratedClock)).toEqual([false, false, false]);
        expect(candidates.map((c) => c.startUtc)).toEqual([utc0, utc0 + 60, utc0 + 120, utc0 + 180]);
        expect(groupTrips(candidates)).toHaveLength(1);
    });

    it("keeps a live boundary fix shared after a cold-start predecessor", () => {
        const utc0 = DRIVE_START - CET;
        // Clip 0 locks GPS at +10s; both clips carry the +60s fix, then clip 1
        // drops GPS for four seconds. Only clip 0 calibrates the reference, so
        // its cold-start lag must not read as a 10s freeze.
        const live0 = liveTrack(utc0 + 10, 51, 45.0, 9.0);
        const boundaryFix = live0[live0.length - 1]!;
        const c0 = novatekClip(0, 1, 60, live0);
        const c1 = novatekClip(60, 2, 60, [{ ...boundaryFix }, ...liveTrack(utc0 + 65, 55, 45.01, 9.01)]);
        const candidates = [c0, c1];

        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);

        expect(c1.staleLeadingFix).toBeUndefined();
        expect(c1.hasStaleGps).toBe(false);
        expect(candidates.map((c) => c.startUtc)).toEqual([utc0, utc0 + 60]);
    });
});
