// Unit tests for the two-pass grouper in trips.ts. Covers three key Phase 20
// scenarios:
//   - single-channel files (pre-mc) - one frame per file, trips split on gaps;
//   - synchronized F/B pairs - one frame with two channels;
//   - orphan files (rear or interior only) - frame without front, trip stays valid.
// Also: a mixed folder (1ch + 2ch files) does not crash and trips stay separate.

import { afterEach, describe, it, expect } from "vitest";
import { _resetForTests as resetClockCorrectionForTests, setClockCorrectionMin } from "./clock-correction-pref.js";
import { UNKNOWN_FILE_MTIME } from "./file-mtime.js";
import { matchesTripFilters, tripFilterFacts } from "./trip-filters.js";
import {
    applyTimelapseCadenceWallSpans,
    buildTripTimeline,
    deriveStartUtc,
    deriveWallDurationSec,
    displayClockDate,
    displayTzSec,
    estimatePreciseClockOffsetByFingerprint,
    estimateProvisionalDurationByFingerprint,
    estimateTzByFingerprint,
    frameMediaOffset,
    finalizeFrameTiming,
    groupTrips,
    pickFrameChannel,
    reanchorUnsyncedTimes,
    rederiveStartUtcForCandidates,
    resolvePreciseClockOffsetForFile,
    tripChannels,
    tripCandidatesByChannel,
    tripAllCandidates,
    wallToContentSec,
    wallToContentSecIfCovered,
    contentToWallUtc,
    contentToFrame,
    type Trip,
    type TzSample,
    type VideoCandidate,
} from "./trips.js";
import { haversineKm, interpolatePosition } from "./parser.js";
import { cameraFingerprint } from "./parsers/camera-fingerprint.js";
import {
    classifyFilenameChannel,
    classifyFilenameClockTimelapse,
    classifyFilenameMode,
    classifyFilenameSequence,
    classifyFilenameTime,
    classifyFilenameTimelapse,
} from "./parsers/filename/index.js";
import type { Channel, GpsRecord, RecordingMode, VendorFile } from "./parsers/types.js";

// Default fingerprint: a shared constant, NOT per-name. groupTrips partitions
// trips by fingerprint (one camera = one trip), so most tests - which model a
// single camera - must share it. Tests that model distinct cameras pass an
// explicit fingerprint. (Real same-camera clips share a fingerprint too: the
// camera-key library strips the channel/sequence, returning a stable per-camera
// key.)
const DEFAULT_FP = "fp:default-cam";

// Minimal VideoCandidate constructor for tests. Fields the grouper doesn't
// use are filled with stubs.
function makeCandidate(opts: {
    name: string;
    startUtc: number;
    durationSec?: number;
    channel?: Channel | null;
    channelConfident?: boolean;
    sequence?: number | null;
    fingerprint?: string;
    bytes?: number;
    records?: GpsRecord[];
    recordingMode?: RecordingMode | null;
    relativePath?: string;
    wallDurationSec?: number | null;
    isTimelapse?: boolean;
    lastModifiedMs?: number;
}): VideoCandidate {
    const file = new File(
        [new Uint8Array(opts.bytes ?? 1024)],
        opts.name,
        opts.lastModifiedMs !== undefined ? { lastModified: opts.lastModifiedMs } : undefined,
    );
    return {
        file,
        relativePath: opts.relativePath ?? opts.name,
        fingerprint: opts.fingerprint ?? DEFAULT_FP,
        appliedExtractors: [],
        classifierMatches: { time: null, channel: null, mode: null, sequence: null },
        channel: opts.channel ?? null,
        channelConfident: opts.channelConfident ?? true,
        sequence: opts.sequence ?? null,
        recordingMode: opts.recordingMode ?? null,
        isTimelapse: opts.isTimelapse ?? false,
        startUtc: opts.startUtc,
        durationSec: opts.durationSec ?? 60,
        wallDurationSec: opts.wallDurationSec ?? null,
        driftLeadSec: null,
        startSource: "mp4",
        cameraTzSec: null,
        createdUtc: null,
        records: opts.records ?? [],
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
}

describe("trip recording filters", () => {
    const noAnnotations = { notes: false, favorites: false };
    const noMapFilters = { mapArea: false, place: false };
    const noMapFacts = { hasTrack: false, inMapArea: false, passesPlace: false };
    it("finds event recordings on another camera without changing the trip kind", () => {
        const trips = groupTrips([
            makeCandidate({ name: "front.mp4", startUtc: 1000, channel: "front", recordingMode: "normal" }),
            makeCandidate({ name: "rear.mp4", startUtc: 1000, channel: "rear", recordingMode: "event" }),
        ]);
        expect(trips).toHaveLength(1);
        expect(tripFilterFacts(trips[0]!)).toEqual({
            ...noAnnotations,
            ...noMapFacts,
            searchText: "",
            kind: "normal",
            event: true,
            manual: false,
        });
    });

    it("keeps protected recordings inside a parking trip", () => {
        const trips = groupTrips([
            makeCandidate({ name: "parking.mp4", startUtc: 1000, recordingMode: "parking", isTimelapse: true }),
            makeCandidate({ name: "event.mp4", startUtc: 1060, recordingMode: "event" }),
            makeCandidate({ name: "manual.mp4", startUtc: 1120, recordingMode: "manual" }),
        ]);
        expect(trips).toHaveLength(1);
        const facts = tripFilterFacts(trips[0]!);
        expect(facts).toEqual({
            ...noAnnotations,
            ...noMapFacts,
            searchText: "",
            kind: "parking",
            event: true,
            manual: true,
        });
        expect(
            matchesTripFilters(facts, {
                ...noAnnotations,
                ...noMapFilters,
                query: "",
                kind: "parking",
                event: true,
                manual: false,
            }),
        ).toBe(true);
        expect(
            matchesTripFilters(facts, {
                ...noAnnotations,
                ...noMapFilters,
                query: "",
                kind: "normal",
                event: true,
                manual: false,
            }),
        ).toBe(false);
    });

    it.each(["event", "manual"] as const)("includes %s-only recordings without inventing a trip type", (mode) => {
        const trip = groupTrips([makeCandidate({ name: "clip.mp4", startUtc: 1000, recordingMode: mode })])[0]!;
        const facts = tripFilterFacts(trip);
        expect(facts.kind).toBeNull();
        expect(
            matchesTripFilters(facts, {
                ...noAnnotations,
                ...noMapFilters,
                query: "",
                kind: "normal",
                event: false,
                manual: false,
            }),
        ).toBe(false);
        expect(
            matchesTripFilters(facts, {
                ...noAnnotations,
                ...noMapFilters,
                query: "",
                kind: "all",
                event: false,
                manual: false,
            }),
        ).toBe(true);
        expect(
            matchesTripFilters(facts, {
                ...noAnnotations,
                ...noMapFilters,
                query: "",
                kind: "all",
                event: mode === "event",
                manual: mode === "manual",
            }),
        ).toBe(true);
    });

    it("includes recordings without a recognized mode in all trips", () => {
        const trip = groupTrips([makeCandidate({ name: "clip.mp4", startUtc: 1000 })])[0]!;
        const facts = tripFilterFacts(trip);
        expect(facts.kind).toBeNull();
        expect(
            matchesTripFilters(facts, {
                ...noAnnotations,
                ...noMapFilters,
                query: "",
                kind: "all",
                event: false,
                manual: false,
            }),
        ).toBe(true);
    });

    it("does not treat a detected brake as an event recording", () => {
        const trip = groupTrips([makeCandidate({ name: "normal.mp4", startUtc: 1000, recordingMode: "normal" })])[0]!;
        trip.events = [{ kind: "brake", unixSeconds: 1001, relSec: 1, severity: 1, recordIndex: 0 }];
        expect(
            matchesTripFilters(tripFilterFacts(trip), {
                ...noAnnotations,
                ...noMapFilters,
                query: "",
                kind: "all",
                event: true,
                manual: false,
            }),
        ).toBe(false);
    });

    it("includes either selected recording type and excludes ordinary-only trips", () => {
        const filters = {
            ...noAnnotations,
            ...noMapFilters,
            query: "",
            kind: "all",
            event: true,
            manual: true,
        } as const;
        const facts = { ...noAnnotations, ...noMapFacts, searchText: "" };
        expect(matchesTripFilters({ ...facts, kind: "normal", event: false, manual: true }, filters)).toBe(true);
        expect(matchesTripFilters({ ...facts, kind: "parking", event: true, manual: false }, filters)).toBe(true);
        expect(matchesTripFilters({ ...facts, kind: "normal", event: false, manual: false }, filters)).toBe(false);
    });

    it("combines notes and favorites while ignoring blank notes", () => {
        const trip = groupTrips([makeCandidate({ name: "normal.mp4", startUtc: 1000, recordingMode: "normal" })])[0]!;
        const filters = {
            kind: "all",
            event: false,
            manual: false,
            notes: true,
            favorites: true,
            query: "",
            mapArea: false,
            place: false,
        } as const;
        expect(matchesTripFilters(tripFilterFacts(trip, { note: "  ", isFavorite: true }), filters)).toBe(false);
        expect(matchesTripFilters(tripFilterFacts(trip, { note: "Roadworks", isFavorite: false }), filters)).toBe(
            false,
        );
        expect(matchesTripFilters(tripFilterFacts(trip, { note: "Roadworks", isFavorite: true }), filters)).toBe(true);
    });
});

describe("groupTrips: single-channel (legacy x800)", () => {
    it("two adjacent files → one trip with two single-channel frames", () => {
        const a = makeCandidate({ name: "a.mp4", startUtc: 1000, channel: null });
        const b = makeCandidate({ name: "b.mp4", startUtc: 1060, channel: null });
        const trips = groupTrips([a, b]);
        expect(trips).toHaveLength(1);
        const trip = trips[0]!;
        expect(trip.frames).toHaveLength(2);
        // channel=null is treated as front (DEFAULT_CHANNEL).
        expect(Object.keys(trip.frames[0]!.channels)).toEqual(["front"]);
        expect(trip.frames[0]!.channels.front?.file.name).toBe("a.mp4");
        expect(trip.frames[1]!.channels.front?.file.name).toBe("b.mp4");
    });

    it("gap > threshold splits into two trips", () => {
        const a = makeCandidate({ name: "a.mp4", startUtc: 1000 });
        // 60 + 60 = end of a at 1120; b at 2000 - gap 880 > threshold 30.
        const b = makeCandidate({ name: "b.mp4", startUtc: 2000 });
        const trips = groupTrips([a, b]);
        expect(trips).toHaveLength(2);
        expect(trips[0]!.frames).toHaveLength(1);
        expect(trips[1]!.frames).toHaveLength(1);
    });
});

describe("groupTrips: 70mai T800 cabin files", () => {
    it.each(["flat", "folders"])("joins front, rear and cabin across normal/event clips in %s drops", (layout) => {
        const candidates = [
            { prefix: "NO", folder: "Normal", time: "120000", sequence: "000042" },
            { prefix: "EV", folder: "Event", time: "120300", sequence: "000043" },
        ].flatMap(({ prefix, folder, time, sequence }) =>
            [
                { suffix: "F", folder: "Front" },
                { suffix: "R", folder: "Rear" },
                { suffix: "C", folder: "Cabin" },
            ].map(({ suffix, folder: channelFolder }) => {
                const name = `${prefix}20260101-${time}-${sequence}${suffix}.MP4`;
                const relativePath = layout === "flat" ? name : `card/${folder}/${channelFolder}/${name}`;
                const file = { file: new File([], name), relativePath };
                const channel = classifyFilenameChannel(file);
                return makeCandidate({
                    name,
                    relativePath,
                    startUtc: classifyFilenameTime(file)!.getTime() / 1000,
                    durationSec: 180,
                    channel: channel?.channel,
                    channelConfident: channel?.confident,
                    fingerprint: cameraFingerprint(file),
                    sequence: classifyFilenameSequence(file),
                    recordingMode: classifyFilenameMode(file),
                });
            }),
        );
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(2);
        expect(tripAllCandidates(trips[0]!)).toHaveLength(6);
        for (const frame of trips[0]!.frames) {
            expect(Object.keys(frame.channels).sort()).toEqual(["front", "interior", "rear"]);
            expect(frame.channels.interior?.file.name).toMatch(/C\.MP4$/);
        }
        if (layout === "folders") {
            const cabin = candidates[2]!;
            expect(
                cameraFingerprint({ ...cabin, relativePath: cabin.relativePath.replace("card/", "other-card/") }),
            ).not.toBe(cabin.fingerprint);
        }
    });
});

// Names and cut times from a U3000 Pro diagnostic report: the interior loop
// (incabin_rec/EXT) starts a few seconds after the REC pair and keeps its own
// minute boundaries when REC restarts after an event.
describe("groupTrips: Thinkware U3000 Pro interior camera", () => {
    function cardCandidate(folder: string, name: string, durationSec = 60): VideoCandidate {
        const relativePath = `0000-0000/${folder}/${name}`;
        const file = { file: new File([], name), relativePath };
        const channel = classifyFilenameChannel(file);
        return makeCandidate({
            name,
            relativePath,
            startUtc: classifyFilenameTime(file)!.getTime() / 1000,
            durationSec,
            channel: channel?.channel,
            channelConfident: channel?.confident,
            fingerprint: cameraFingerprint(file),
            recordingMode: classifyFilenameMode(file),
        });
    }
    const loopPair = (time: string, durationSec = 60): VideoCandidate[] =>
        ["F", "R"].map((channel) => cardCandidate("cont_rec", `REC_20261116_${time}_${channel}.MP4`, durationSec));
    const interiorLoop = (time: string): VideoCandidate => cardCandidate("incabin_rec", `EXT_20261116_${time}_I.MP4`);

    function expectWallAligned(trip: Trip): void {
        for (const frame of trip.frames) {
            for (const channel of tripChannels(trip)) {
                const candidate = frame.channels[channel];
                if (!candidate) continue;
                expect(frame.startUtc - frameMediaOffset(frame, channel), `${channel} at ${frame.startUtc}`).toBe(
                    candidate.startUtc,
                );
            }
        }
    }

    it("plays the interior at its own start instead of pairing it with REC", () => {
        const candidates = [
            ...["172637", "172737", "172837"].flatMap((time) => loopPair(time)),
            ...["172640", "172740", "172840"].map(interiorLoop),
        ];
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        const trip = trips[0]!;
        expect(tripChannels(trip)).toEqual(["front", "rear", "interior"]);
        expect(tripAllCandidates(trip)).toHaveLength(candidates.length);
        expectWallAligned(trip);
        const shared = trip.frames.find((frame) => frame.channels.interior && frame.channels.front)!;
        expect(frameMediaOffset(shared, "front") - frameMediaOffset(shared, "interior")).toBe(3);
        expect(trip.timeline.contentDurationSec).toBe(183);
    });

    it("keeps the interior aligned when REC restarts on a different second", () => {
        const candidates = [
            ...loopPair("175237"),
            ...loopPair("175337", 31),
            ...loopPair("175408"),
            ...["175240", "175340", "175440"].map(interiorLoop),
        ];
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        const trip = trips[0]!;
        expectWallAligned(trip);
        const restart = trip.frames.find(
            (frame) => frame.channels.front?.file.name === "REC_20261116_175408_F.MP4" && frame.channels.interior,
        )!;
        expect(restart.channels.interior!.file.name).toBe("EXT_20261116_175340_I.MP4");
        expect(trip.timeline.contentDurationSec).toBe(183);
    });

    it("leaves a REC pair without the interior on one media origin", () => {
        const [front, rear] = loopPair("172637");
        rear!.startUtc += 0.5;
        const trip = groupTrips([front!, rear!])[0]!;
        expect(trip.frames.every((frame) => frameMediaOffset(frame, "rear") === 0)).toBe(true);
    });

    it("keeps the REC pair on one media origin next to the interior", () => {
        const [front, rear] = loopPair("172637");
        rear!.startUtc += 0.5;
        const interior = interiorLoop("172640");
        const trips = groupTrips([front!, rear!, interior]);
        expect(trips).toHaveLength(1);
        const trip = trips[0]!;
        expect(
            trip.frames.every((frame) => !frame.channels.front === !frame.channels.rear),
            "neither REC channel plays alone",
        ).toBe(true);
        for (const frame of trip.frames.filter((frame) => frame.channels.rear)) {
            expect(frameMediaOffset(frame, "rear"), `rear at ${frame.startUtc}`).toBe(frameMediaOffset(frame, "front"));
        }
        for (const frame of trip.frames.filter((frame) => frame.channels.interior)) {
            expect(frame.startUtc - frameMediaOffset(frame, "interior"), `interior at ${frame.startUtc}`).toBe(
                interior.startUtc,
            );
        }
        expect(trip.timeline.contentDurationSec).toBe(63);
    });
});

// Card file times from a U3000 PRO diagnostic report (Android reads the card's
// zone-less times as UTC). PAK names mark the trigger; the first GPS fix and
// the OSD put each clip's first frame at mtime minus its 20 s length.
describe("rederiveStartUtcForCandidates: Thinkware trigger-named clips", () => {
    const CARD_TIMES: [folder: string, stem: string, mtimeIso: string, durationSec: number][] = [
        ["cont_rec", "REC_20261115_165449", "2026-11-15T16:55:49Z", 60],
        ["cont_rec", "REC_20261115_165549", "2026-11-15T16:56:49Z", 60],
        ["parking_rec", "PAK_20261116_104313", "2026-11-16T10:43:24Z", 20],
        ["parking_rec", "PAK_20261116_104336", "2026-11-16T10:43:46Z", 20],
        ["parking_rec", "PAK_20261116_104349", "2026-11-16T10:44:00Z", 20],
    ];
    function cardClips(mtimeMs: (cardMtimeMs: number, index: number) => number): VideoCandidate[] {
        return CARD_TIMES.flatMap(([folder, stem, mtimeIso, durationSec], index) =>
            ["F", "R"].map((letter) => {
                const name = `${stem}_${letter}.MP4`;
                const relativePath = `0000-0000/${folder}/${name}`;
                const vendorFile = { file: new File([], name), relativePath };
                return makeCandidate({
                    name,
                    relativePath,
                    startUtc: 0,
                    durationSec,
                    channel: classifyFilenameChannel(vendorFile)?.channel,
                    fingerprint: cameraFingerprint(vendorFile),
                    recordingMode: classifyFilenameMode(vendorFile),
                    lastModifiedMs: mtimeMs(Date.parse(mtimeIso), index),
                });
            }),
        );
    }
    const startsByName = (candidates: readonly VideoCandidate[]): Record<string, string> =>
        Object.fromEntries(candidates.map((c) => [c.file.name, new Date(c.startUtc * 1000).toISOString()]));

    it("starts parking clips at their first frame from the card's file times", () => {
        const candidates = cardClips((cardMtimeMs) => cardMtimeMs);
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
        const starts = startsByName(candidates);
        expect(starts["REC_20261115_165449_F.MP4"], "loop clips keep their names").toBe("2026-11-15T16:54:49.000Z");
        expect(starts["PAK_20261116_104313_F.MP4"]).toBe("2026-11-16T10:43:04.000Z");
        expect(starts["PAK_20261116_104313_R.MP4"]).toBe("2026-11-16T10:43:04.000Z");
        expect(starts["PAK_20261116_104336_F.MP4"]).toBe("2026-11-16T10:43:26.000Z");
        expect(starts["PAK_20261116_104349_F.MP4"]).toBe("2026-11-16T10:43:40.000Z");
        expect(candidates.every((c) => c.startSource === "name")).toBe(true);
    });

    it("keeps the GPS-measured parking starts when the card times agree", () => {
        const candidates = cardClips((cardMtimeMs) => cardMtimeMs);
        // First fixes of the three sample PAK clips, in true UTC (camera zone UTC-6).
        const firstFixes: Record<string, number> = {
            PAK_20261116_104313: Date.parse("2026-11-16T16:43:05Z") / 1000,
            PAK_20261116_104336: Date.parse("2026-11-16T16:43:26Z") / 1000,
            PAK_20261116_104349: Date.parse("2026-11-16T16:43:40Z") / 1000,
        };
        for (const candidate of candidates) {
            const firstFix = firstFixes[candidate.file.name.slice(0, 19)];
            if (firstFix === undefined) continue;
            candidate.records = Array.from({ length: 19 }, (_, i) => makeRecord(firstFix + i));
        }
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
        const starts = startsByName(candidates);
        expect(starts["PAK_20261116_104313_F.MP4"]).toBe("2026-11-16T16:43:04.000Z");
        expect(starts["PAK_20261116_104336_F.MP4"]).toBe("2026-11-16T16:43:26.000Z");
        expect(starts["PAK_20261116_104349_F.MP4"]).toBe("2026-11-16T16:43:40.000Z");
    });

    it("places parking clips by their trigger when the card times are copy times", () => {
        // A same-day copy keeps mtimes within a zone's reach of the names, so
        // only the loop clips' disagreement rejects them.
        const copyStartMs = Date.parse("2026-11-16T06:00:00Z");
        const candidates = cardClips((_, index) => copyStartMs + index * 7_000);
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
        const starts = startsByName(candidates);
        expect(starts["PAK_20261116_104313_F.MP4"]).toBe("2026-11-16T10:43:13.000Z");
        expect(starts["PAK_20261116_104349_F.MP4"]).toBe("2026-11-16T10:43:49.000Z");
    });
});

describe("groupTrips: dual-channel pairs", () => {
    it("pairs TS folder channels with independent counters and clock skew, keeping cards separate", () => {
        const candidates = ["Front", "Rear"].flatMap((root) =>
            ["120014", "120114", "120214"].flatMap((time, index) =>
                ["Front", "Rear"].map((folder) => {
                    const seconds = Number(time) + (folder === "Rear" ? 1 + (index % 2) : 0);
                    const sequence = index * 2 + (folder === "Front" ? 1 : 2);
                    const name = `20260101${seconds}_${String(sequence).padStart(6, "0")}.TS`;
                    const relativePath = `${root}/MOVIE/${folder}/${name}`;
                    const source = { file: new File([], name), relativePath };
                    const channel = classifyFilenameChannel(source);
                    const start = classifyFilenameTime(source);
                    if (!channel || !start) throw new Error(`unclassified filename: ${name}`);
                    return makeCandidate({
                        name,
                        relativePath,
                        startUtc: start.getTime() / 1000,
                        channel: channel.channel,
                        fingerprint: cameraFingerprint(source),
                        sequence: classifyFilenameSequence(source),
                    });
                }),
            ),
        );
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(2);
        for (const trip of trips) {
            expect(tripChannels(trip)).toEqual(["front", "rear"]);
            expect(tripAllCandidates(trip)).toHaveLength(6);
            expect(trip.frames).toHaveLength(3);
            const roots = new Set(tripAllCandidates(trip).map((candidate) => candidate.relativePath.split("/")[0]));
            expect(roots.size).toBe(1);
            for (const frame of trip.frames) {
                expect(Object.keys(frame.channels).sort()).toEqual(["front", "rear"]);
            }
        }
    });

    // F/B pairs of one physical camera share a cameraFingerprint (the
    // camera-key library strips channel letter / folder). Tests inject the
    // same `fingerprint` to mirror real-world behavior; without it the
    // grouper correctly keeps them in separate frames.
    const SAME_CAM = "cam-x";

    it("F/B pair with same startUtc and sequence → one frame with two channels", () => {
        const f = makeCandidate({
            name: "NO20260101-120000-000001F.MP4",
            startUtc: 1000,
            channel: "front",
            sequence: 1,
            fingerprint: SAME_CAM,
        });
        const b = makeCandidate({
            name: "NO20260101-120000-000001B.MP4",
            startUtc: 1000,
            channel: "rear",
            sequence: 1,
            fingerprint: SAME_CAM,
        });
        const trips = groupTrips([f, b]);
        expect(trips).toHaveLength(1);
        const trip = trips[0]!;
        expect(trip.frames).toHaveLength(1);
        const frame = trip.frames[0]!;
        expect(Object.keys(frame.channels).sort()).toEqual(["front", "rear"]);
        expect(frame.channels.front?.file.name).toBe("NO20260101-120000-000001F.MP4");
        expect(frame.channels.rear?.file.name).toBe("NO20260101-120000-000001B.MP4");
    });

    it("F/B/I triple → one frame with three channels", () => {
        const f = makeCandidate({
            name: "f.mp4",
            startUtc: 1000,
            channel: "front",
            sequence: 1,
            fingerprint: SAME_CAM,
        });
        const b = makeCandidate({ name: "b.mp4", startUtc: 1000, channel: "rear", sequence: 1, fingerprint: SAME_CAM });
        const i = makeCandidate({
            name: "i.mp4",
            startUtc: 1000,
            channel: "interior",
            sequence: 1,
            fingerprint: SAME_CAM,
        });
        const trips = groupTrips([f, b, i]);
        expect(trips).toHaveLength(1);
        const frame = trips[0]!.frames[0]!;
        expect(Object.keys(frame.channels).sort()).toEqual(["front", "interior", "rear"]);
    });

    it("timestamp plus F/R/I MP4 names form one three-channel trip", () => {
        const candidates = ["120000", "120300", "120600"].flatMap((time, index) =>
            ["F", "R", "I"].map((suffix) => {
                const name = `20260101_${time}${suffix}.MP4`;
                const source = { file: new File([new Uint8Array(0)], name), relativePath: name };
                const channel = classifyFilenameChannel(source);
                const start = classifyFilenameTime(source);
                if (!channel || !start) throw new Error(`unclassified filename: ${name}`);
                return makeCandidate({
                    name,
                    startUtc: start.getTime() / 1000,
                    durationSec: index === 2 ? 15 : 180,
                    channel: channel.channel,
                    channelConfident: channel.confident,
                    fingerprint: cameraFingerprint(source),
                    recordingMode: classifyFilenameMode(source),
                });
            }),
        );
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(3);
        expect(trips[0]!.durationSec).toBe(375);
        for (const frame of trips[0]!.frames) {
            expect(Object.keys(frame.channels).sort()).toEqual(["front", "interior", "rear"]);
        }
    });

    it.each(["mixed-suffix", "channel-folder", "counter-folder"])(
        "pairs %s recordings while keeping separate cards apart",
        (shape) => {
            const candidates = ["card-a", "card-b"].flatMap((root) =>
                ["120000", "120100", "120200"].flatMap((time, index) =>
                    ["Front", "Rear"].map((folder) => {
                        const name =
                            shape === "counter-folder"
                                ? `20260101${time}_${index.toString().padStart(3, "0")}.mp4`
                                : shape === "mixed-suffix" && folder === "Rear"
                                  ? `20260101_${time}_r.mp4`
                                  : `20260101_${time}.MP4`;
                        const relativePath =
                            shape === "mixed-suffix"
                                ? `${root}/${name}`
                                : shape === "channel-folder"
                                  ? `${root}/Video_${folder}/${name}`
                                  : `${root}/${folder}/${name}`;
                        const source = { file: new File([], name), relativePath };
                        const channel = classifyFilenameChannel(source);
                        const start = classifyFilenameTime(source);
                        if (!start) throw new Error(`unclassified filename: ${name}`);
                        return makeCandidate({
                            name,
                            relativePath,
                            startUtc: start.getTime() / 1000,
                            durationSec: 60,
                            channel: channel?.channel ?? null,
                            channelConfident: channel?.confident ?? false,
                            fingerprint: cameraFingerprint(source),
                            sequence: classifyFilenameSequence(source),
                            recordingMode: classifyFilenameMode(source),
                        });
                    }),
                ),
            );
            const trips = groupTrips(candidates);
            expect(trips).toHaveLength(2);
            for (const trip of trips) {
                expect(trip.frames).toHaveLength(3);
                expect(trip.durationSec).toBe(180);
                for (const frame of trip.frames) {
                    expect(Object.keys(frame.channels).sort()).toEqual(["front", "rear"]);
                }
            }
        },
    );

    it("pairs INNOVV K3 channels with one-second clock differences across snap boundaries", () => {
        const candidates = (
            [
                ["120014_F", 300],
                ["120015_R", 300],
                ["120515_F", 601],
                ["120514_R", 601],
                ["121516_F", 15],
                ["121516_R", 15],
            ] as const
        ).map(([stamp, duration]) => {
            const name = `20260101_${stamp}.MP4`;
            const relativePath = `card/VIDEO/${name}`;
            const source = { file: new File([], name), relativePath };
            const channel = classifyFilenameChannel(source);
            const start = classifyFilenameTime(source);
            if (!channel || !start) throw new Error(`unclassified filename: ${name}`);
            return makeCandidate({
                name,
                relativePath,
                startUtc: start.getTime() / 1000,
                durationSec: duration,
                channel: channel.channel,
                channelConfident: channel.confident,
                fingerprint: cameraFingerprint(source),
                sequence: classifyFilenameSequence(source),
                recordingMode: classifyFilenameMode(source),
            });
        });
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(3);
        expect(trips[0]!.durationSec).toBe(917);
        for (const frame of trips[0]!.frames) {
            expect(Object.keys(frame.channels).sort()).toEqual(["front", "rear"]);
        }
    });

    it("two F/B pairs → one trip with two frames, each with both channels", () => {
        const f1 = makeCandidate({
            name: "f1.mp4",
            startUtc: 1000,
            channel: "front",
            sequence: 1,
            fingerprint: SAME_CAM,
        });
        const b1 = makeCandidate({
            name: "b1.mp4",
            startUtc: 1000,
            channel: "rear",
            sequence: 1,
            fingerprint: SAME_CAM,
        });
        const f2 = makeCandidate({
            name: "f2.mp4",
            startUtc: 1060,
            channel: "front",
            sequence: 2,
            fingerprint: SAME_CAM,
        });
        const b2 = makeCandidate({
            name: "b2.mp4",
            startUtc: 1060,
            channel: "rear",
            sequence: 2,
            fingerprint: SAME_CAM,
        });
        const trips = groupTrips([f1, b1, f2, b2]);
        expect(trips).toHaveLength(1);
        const trip = trips[0]!;
        expect(trip.frames).toHaveLength(2);
        expect(Object.keys(trip.frames[0]!.channels).sort()).toEqual(["front", "rear"]);
        expect(Object.keys(trip.frames[1]!.channels).sort()).toEqual(["front", "rear"]);
    });

    it("equal-length channels with conflicting clocks remain unpaired", () => {
        const front = makeCandidate({
            name: "20260718_070333_NF.mp4",
            startUtc: 1020, // anchored on the delayed GPS fix
            channel: "front",
            sequence: 1,
            fingerprint: SAME_CAM,
        });
        const rear = makeCandidate({
            name: "20260718_070333_NR.mp4",
            startUtc: 1000, // anchored on the filename, 20 s earlier
            channel: "rear",
            sequence: 1,
            fingerprint: SAME_CAM,
        });
        const frames = groupTrips([front, rear]).flatMap((trip) => trip.frames);
        expect(frames.some((frame) => frame.channels.front && frame.channels.rear)).toBe(false);
        expect(frames.every((frame) => frame.mediaOffsetSec === undefined)).toBe(true);
    });

    it("identical channel startUtc (post-clone) keeps front and rear in one frame", () => {
        const front = makeCandidate({
            name: "20260718_070333_NF.mp4",
            startUtc: 1020,
            channel: "front",
            sequence: 1,
            fingerprint: SAME_CAM,
        });
        const rear = makeCandidate({
            name: "20260718_070333_NR.mp4",
            startUtc: 1020, // rear now shares the front's GPS-derived anchor
            channel: "rear",
            sequence: 1,
            fingerprint: SAME_CAM,
        });
        const trips = groupTrips([front, rear]);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(1);
        expect(Object.keys(trips[0]!.frames[0]!.channels).sort()).toEqual(["front", "rear"]);
    });

    it("totalBytes summed across all channels of all frames", () => {
        const f = makeCandidate({
            name: "f.mp4",
            startUtc: 1000,
            channel: "front",
            sequence: 1,
            bytes: 500,
            fingerprint: SAME_CAM,
        });
        const b = makeCandidate({
            name: "b.mp4",
            startUtc: 1000,
            channel: "rear",
            sequence: 1,
            bytes: 700,
            fingerprint: SAME_CAM,
        });
        const trip = groupTrips([f, b])[0]!;
        expect(trip.totalBytes).toBe(1200);
    });

    it("micro-second drift between F and B startUtc (same camera) → still one frame", () => {
        // F derives startUtc from the first GPS record; B from mvhd+vendor-tz -
        // they can differ by 1-2 s. Snap to the 30s grid + shared fingerprint
        // → merged into one frame.
        const f = makeCandidate({
            name: "f.mp4",
            startUtc: 1000,
            channel: "front",
            sequence: 1,
            fingerprint: SAME_CAM,
        });
        const b = makeCandidate({
            name: "b.mp4",
            startUtc: 1000.4,
            channel: "rear",
            sequence: 1,
            fingerprint: SAME_CAM,
        });
        const trip = groupTrips([f, b])[0]!;
        expect(trip.frames).toHaveLength(1);
        expect(Object.keys(trip.frames[0]!.channels).sort()).toEqual(["front", "rear"]);
    });

    it("F/B startUtc straddling a 30s snap boundary → still one frame", () => {
        // Regression: round-snapping alone puts 1004.8 into bucket 990 and
        // 1005.2 into bucket 1020 - a 0.4 s inter-channel delta split into two
        // single-channel frames whenever it crossed a bucket midpoint
        // (~delta/30 of all multichannel clips). The neighbour-bucket rescue
        // in groupTrips must merge them.
        const f = makeCandidate({
            name: "f.mp4",
            startUtc: 1004.8,
            channel: "front",
            sequence: 1,
            fingerprint: SAME_CAM,
        });
        const b = makeCandidate({
            name: "b.mp4",
            startUtc: 1005.2,
            channel: "rear",
            sequence: 1,
            fingerprint: SAME_CAM,
        });
        const trip = groupTrips([f, b])[0]!;
        expect(trip.frames).toHaveLength(1);
        expect(Object.keys(trip.frames[0]!.channels).sort()).toEqual(["front", "rear"]);
    });

    it("same-channel clips 30s apart across a snap boundary stay separate frames", () => {
        // The rescue must NOT merge consecutive single-channel clips: the
        // channel slot is already taken AND the anchor distance exceeds SNAP/2.
        // Short (20s) clips so the 30s spacing leaves a real gap - sequential
        // clips of one camera do not overlap, so the overlap-split keeps them in
        // one trip (we are asserting frame separation here, not trip splitting).
        const a = makeCandidate({
            name: "a.mp4",
            startUtc: 1004,
            durationSec: 20,
            channel: "front",
            sequence: 1,
            fingerprint: SAME_CAM,
        });
        const b = makeCandidate({
            name: "b.mp4",
            startUtc: 1034,
            durationSec: 20,
            channel: "front",
            sequence: 2,
            fingerprint: SAME_CAM,
        });
        const trip = groupTrips([a, b])[0]!;
        expect(trip.frames).toHaveLength(2);
    });

    it("two distinct cameras with overlapping timestamps → separate trips", () => {
        // The bug: a big folder mixing dumps of two recorders.
        // cam1 and cam2 record the same moment; they must NOT collapse into one
        // frame (different fingerprints) NOR into one trip (groupTrips partitions
        // trips by fingerprint - the old global gap-walk glued them by time).
        const cam1Front = makeCandidate({
            name: "f.mp4",
            startUtc: 1000,
            channel: "front",
            sequence: 1,
            fingerprint: "cam-1",
        });
        const cam2Rear = makeCandidate({
            name: "b.mp4",
            startUtc: 1000,
            channel: "rear",
            sequence: 1,
            fingerprint: "cam-2",
        });
        const trips = groupTrips([cam1Front, cam2Rear]);
        // Two trips, one per camera, each a single single-channel frame.
        expect(trips).toHaveLength(2);
        expect(trips[0]!.frames).toHaveLength(1);
        expect(trips[1]!.frames).toHaveLength(1);
    });
});

describe("groupTrips: fingerprint partition + overlap-split", () => {
    it("keeps normal and protected Novatek clips in one trip under a channel folder", () => {
        const candidates = ["120000", "120100", "120200"].map((time, index) => {
            const name = `2026_0101_${time}_00${index + 1}.MP4`;
            const relativePath = `card/Front/${index === 1 ? "RO/" : ""}${name}`;
            const source = { file: new File([], name), relativePath };
            const start = classifyFilenameTime(source);
            if (!start) throw new Error(`unclassified filename: ${name}`);
            return makeCandidate({
                name,
                relativePath,
                startUtc: start.getTime() / 1000,
                channel: classifyFilenameChannel(source)?.channel,
                sequence: classifyFilenameSequence(source),
                recordingMode: classifyFilenameMode(source),
                fingerprint: cameraFingerprint(source),
            });
        });
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(3);
        expect(tripAllCandidates(trips[0]!)).toHaveLength(3);
    });

    it("two recorders interleaved in time → one trip per camera", () => {
        // The same bug at full scale: a big folder mixes two dumps. Each
        // camera's clips are back-to-back; the two cameras run concurrently so
        // their clips interleave in the global time order. Partitioning by
        // fingerprint keeps each camera's run whole instead of gluing them.
        const a1 = makeCandidate({ name: "a1.mp4", startUtc: 1000, channel: null, fingerprint: "camA" });
        const a2 = makeCandidate({ name: "a2.mp4", startUtc: 1060, channel: null, fingerprint: "camA" });
        const b1 = makeCandidate({ name: "b1.mp4", startUtc: 1010, channel: null, fingerprint: "camB" });
        const b2 = makeCandidate({ name: "b2.mp4", startUtc: 1070, channel: null, fingerprint: "camB" });
        const trips = groupTrips([a1, b1, a2, b2]);
        expect(trips).toHaveLength(2);
        // Sorted by startUtc: camA (1000) before camB (1010).
        const names = (t: (typeof trips)[number]) =>
            tripCandidatesByChannel(t, "front")
                .map((c) => c.file.name)
                .sort();
        expect(names(trips[0]!)).toEqual(["a1.mp4", "a2.mp4"]);
        expect(names(trips[1]!)).toEqual(["b1.mp4", "b2.mp4"]);
    });

    it("same fingerprint, two normal clips that overlap in time → separate trips", () => {
        // Clock reset (or two identical cameras hashing to one fingerprint):
        // wall-clock ranges collide, which one camera cannot produce - split.
        const a = makeCandidate({ name: "a.mp4", startUtc: 1000, durationSec: 60, recordingMode: "normal" });
        // Starts 5s after a starts → 55s overlap, well over the 15s tolerance.
        const b = makeCandidate({ name: "b.mp4", startUtc: 1005, durationSec: 60, recordingMode: "normal" });
        const trips = groupTrips([a, b]);
        expect(trips).toHaveLength(2);
    });

    it("an event clip overlapping the normal loop stays in the trip", () => {
        // event/parking clips are protected copies of a moment also in the normal
        // loop, so they overlap by design. The overlap-split is gated to
        // normal↔normal, so the event clip does NOT spawn its own trip.
        const normal = makeCandidate({ name: "n.mp4", startUtc: 1000, durationSec: 60, recordingMode: "normal" });
        const event = makeCandidate({ name: "e.mp4", startUtc: 1010, durationSec: 30, recordingMode: "event" });
        const trips = groupTrips([normal, event]);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(2);
    });

    it("interleaved NO/EV/NO back-to-back (one fingerprint) → one trip, three frames in order", () => {
        // A810 lite interleave: when an event fires the camera writes the EV clip
        // INSTEAD of the normal segment, so clips chain back-to-back (zero gap,
        // zero overlap) with alternating modes. Fingerprints here come from the
        // REAL cameraFingerprint over the real card layout, so this test breaks
        // if camera-key stops folding EV/Event onto the normal identity - not
        // only if groupTrips regresses. Nothing overlaps, so the overlap-split
        // never fires; the copy-style overlapping-event guard is the test above.
        const t0 = 1000;
        const cardFile = (relativePath: string): { name: string; fingerprint: string; relativePath: string } => {
            const name = relativePath.split("/").pop()!;
            const fingerprint = cameraFingerprint({ file: new File([], name), relativePath });
            return { name, fingerprint, relativePath };
        };
        const n1 = makeCandidate({
            ...cardFile("Normal/Front/NO20260101-120000F.MP4"),
            startUtc: t0,
            durationSec: 60,
            recordingMode: "normal",
        });
        const ev = makeCandidate({
            ...cardFile("Event/Front/EV20260101-120100F.MP4"),
            startUtc: t0 + 60,
            durationSec: 72,
            recordingMode: "event",
        });
        const n2 = makeCandidate({
            ...cardFile("Normal/Front/NO20260101-120212F.MP4"),
            startUtc: t0 + 132,
            durationSec: 60,
            recordingMode: "normal",
        });
        // The premise everything below rides on: one camera identity across modes.
        expect(ev.fingerprint).toBe(n1.fingerprint);
        expect(n2.fingerprint).toBe(n1.fingerprint);
        const trips = groupTrips([n1, ev, n2]);
        expect(trips).toHaveLength(1);
        const trip = trips[0]!;
        expect(trip.frames).toHaveLength(3);
        // Frames ordered by startUtc: NO, EV, NO.
        const names = trip.frames.map((f) => f.channels.front?.file.name);
        expect(names).toEqual(["NO20260101-120000F.MP4", "EV20260101-120100F.MP4", "NO20260101-120212F.MP4"]);
    });

    it("small sub-tolerance overlap from startUtc jitter → still one trip", () => {
        // Adjacent same-camera clips can overlap by a few seconds when their
        // startUtc comes from different sources (mvhd vs GPS-first). Below the
        // tolerance this must NOT split - it is the same continuous run.
        const a = makeCandidate({ name: "a.mp4", startUtc: 1000, durationSec: 60, recordingMode: "normal" });
        // Ends at 1060; b starts at 1055 → 5s overlap, under the 15s tolerance.
        const b = makeCandidate({ name: "b.mp4", startUtc: 1055, durationSec: 60, recordingMode: "normal" });
        const trips = groupTrips([a, b]);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(2);
    });
});

describe("groupTrips: independent channel cuts", () => {
    it.each([-6, 0, 6])("keeps paired media tails playable with a %s second sibling clock skew", (skewSec) => {
        const front = makeCandidate({ name: "front.mp4", startUtc: 1000, durationSec: 45, channel: "front" });
        const rear = makeCandidate({ name: "rear.mp4", startUtc: 1000 + skewSec, durationSec: 46, channel: "rear" });
        const trip = groupTrips([front, rear])[0]!;
        expect(trip.frames.map((frame) => [frame.startUtc, frame.durationSec])).toEqual([
            [1000, 45],
            [1045, 1],
        ]);
        expect(trip.frames[0]!.mediaOffsetSec).toEqual({ front: 0, rear: 0 });
        expect(trip.frames[1]!.channels).toEqual({ rear });
        expect(frameMediaOffset(trip.frames[1]!, "rear")).toBe(45);
        expect(trip.frames[0]!.pairedTail, "the pair itself").toBeUndefined();
        expect(trip.frames[1]!.pairedTail).toEqual({ pairOffsetSec: 45, endedChannels: { front } });
        expect(pickFrameChannel(trip.frames[1]!, "front")?.channel).toBe("rear");
        expect(trip.timeline.contentDurationSec).toBe(46);
        expect(trip.durationSec).toBe(46);
        expect(rear.startUtc).toBe(1000 + skewSec);
        expect(tripAllCandidates(trip)).toEqual([front, rear]);
        for (const frame of trip.frames) finalizeFrameTiming(frame);
        expect(groupTrips([rear, front])[0]!.frames).toEqual(trip.frames);
    });

    it("keeps a paired media tail playable when the trip also holds an event clip", () => {
        const front = makeCandidate({ name: "front.mp4", startUtc: 1000, durationSec: 45, channel: "front" });
        const rear = makeCandidate({ name: "rear.mp4", startUtc: 1000, durationSec: 46, channel: "rear" });
        const eventFront = makeCandidate({
            name: "event-front.mp4",
            startUtc: 1046,
            durationSec: 30,
            channel: "front",
            recordingMode: "event",
        });
        const eventRear = makeCandidate({
            name: "event-rear.mp4",
            startUtc: 1046,
            durationSec: 30,
            channel: "rear",
            recordingMode: "event",
        });
        const trips = groupTrips([front, rear, eventFront, eventRear]);
        expect(trips).toHaveLength(1);
        const trip = trips[0]!;
        expect(trip.frames.map((frame) => [frame.startUtc, frame.durationSec])).toEqual([
            [1000, 45],
            [1045, 1],
            [1046, 30],
        ]);
        expect(trip.frames[1]!.channels).toEqual({ rear });
        expect(trip.frames[1]!.pairedTail).toEqual({ pairOffsetSec: 45, endedChannels: { front } });
        expect(trip.frames[2]!.channels, "the event keeps its own frame").toEqual({
            front: eventFront,
            rear: eventRear,
        });
        expect(trip.frames[2]!.mediaOffsetSec).toBeUndefined();
        expect(trip.timeline.contentDurationSec).toBe(76);
    });

    it("does not turn a paired GPS clock offset into extra footage", () => {
        const front = makeCandidate({ name: "front.mp4", startUtc: 1000, durationSec: 45, channel: "front" });
        const rear = makeCandidate({ name: "rear.mp4", startUtc: 1006, durationSec: 45, channel: "rear" });
        const trip = groupTrips([front, rear])[0]!;
        expect(trip.frames).toHaveLength(1);
        expect(trip.frames[0]!.mediaOffsetSec).toEqual({ front: 0, rear: 0 });
        expect(trip.timeline.contentDurationSec).toBe(45);
    });

    it("preserves complete sequential pairs when their clocks overlap slightly", () => {
        const front = makeCandidate({ name: "front.mp4", startUtc: 1000, channel: "front" });
        const rear = makeCandidate({ name: "rear.mp4", startUtc: 999.9, channel: "rear" });
        const nextFront = makeCandidate({ name: "front-next.mp4", startUtc: 1055, channel: "front" });
        const nextRear = makeCandidate({ name: "rear-next.mp4", startUtc: 1055, channel: "rear" });
        const trip = groupTrips([front, rear, nextFront, nextRear])[0]!;
        expect(trip.frames.map((frame) => [frame.startUtc, frame.durationSec])).toEqual([
            [1000, 60],
            [1055, 60],
        ]);
        expect(trip.frames.map((frame) => frame.channels)).toEqual([
            { front, rear },
            { front: nextFront, rear: nextRear },
        ]);
        expect(trip.frames.map((frame) => frame.mediaOffsetSec)).toEqual([
            { front: 0, rear: 0 },
            { front: 0, rear: 0 },
        ]);
        expect(trip.timeline.contentDurationSec).toBe(120);
    });

    it.each([-5, 0, 5])("preserves each paired tail with a %s second clock gap between pairs", (gapSec) => {
        const front = makeCandidate({ name: "front.mp4", startUtc: 1000, durationSec: 45, channel: "front" });
        const rear = makeCandidate({ name: "rear.mp4", startUtc: 1006, durationSec: 46, channel: "rear" });
        const nextStart = 1045 + gapSec;
        const nextFront = makeCandidate({
            name: "front-next.mp4",
            startUtc: nextStart,
            durationSec: 45,
            channel: "front",
        });
        const nextRear = makeCandidate({
            name: "rear-next.mp4",
            startUtc: nextStart + 6,
            durationSec: 46,
            channel: "rear",
        });
        const candidates = [front, rear, nextFront, nextRear];
        const trip = groupTrips(candidates)[0]!;
        expect(trip.frames.map((frame) => [frame.startUtc, frame.durationSec])).toEqual([
            [1000, 45],
            [1045, 1],
            [nextStart, 45],
            [nextStart + 45, 1],
        ]);
        expect(trip.frames.map((frame) => frame.channels)).toEqual([
            { front, rear },
            { rear },
            { front: nextFront, rear: nextRear },
            { rear: nextRear },
        ]);
        expect(trip.frames.map((frame) => frameMediaOffset(frame, "rear"))).toEqual([0, 45, 0, 45]);
        expect(trip.timeline.contentDurationSec).toBe(92);
        expect(contentToFrame(trip.timeline, 45.5)).toEqual({ index: 1, offsetInFrame: 0.5 });
        expect(contentToFrame(trip.timeline, 46)).toEqual({ index: 2, offsetInFrame: 0 });
        expect(contentToFrame(trip.timeline, 91.5)).toEqual({ index: 3, offsetInFrame: 0.5 });
        expect(tripAllCandidates(trip)).toEqual(candidates);
        expect(groupTrips(candidates.slice().reverse())[0]!.frames).toEqual(trip.frames);
    });

    it("aligns independently started channels when unequal file lengths establish different cuts", () => {
        const front = makeCandidate({ name: "front.mp4", startUtc: 1020, durationSec: 24, channel: "front" });
        const rear = makeCandidate({ name: "rear.mp4", startUtc: 1000, durationSec: 92, channel: "rear" });
        const trips = groupTrips([front, rear]);
        expect(trips).toHaveLength(1);
        const trip = trips[0]!;
        expect(trip.frames.map((frame) => [frame.startUtc, frame.durationSec])).toEqual([
            [1000, 20],
            [1020, 24],
            [1044, 48],
        ]);
        expect(trip.frames[1]!.channels).toEqual({ front, rear });
        expect(frameMediaOffset(trip.frames[1]!, "rear")).toBe(20);
        expect(trip.timeline.contentDurationSec).toBe(92);
        // Independent cuts are not a pair that ended into its sibling's tail.
        expect(trip.frames.map((frame) => frame.pairedTail)).toEqual([undefined, undefined, undefined]);
    });

    it("shares one timeline while preserving source positions, files and aggregates", () => {
        const fronts = [0, 24, 50, 74].map((offset, index) =>
            makeCandidate({
                name: `front-${index}.mp4`,
                startUtc: 1000 + offset,
                durationSec: index % 2 === 0 ? 24 : 26,
                channel: "front",
                bytes: 100,
            }),
        );
        const interior = makeCandidate({
            name: "interior.mp4",
            startUtc: 1001,
            durationSec: 92,
            channel: "interior",
            bytes: 300,
        });
        const tail = makeCandidate({
            name: "interior-tail.mp4",
            startUtc: 1093,
            durationSec: 7,
            channel: "interior",
            bytes: 40,
        });
        const candidates = [...fronts, interior, tail];
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        const trip = trips[0]!;
        expect(trip.durationSec).toBe(100);
        expect(trip.timeline.contentDurationSec).toBe(100);
        expect(trip.frames.map((frame) => frame.startUtc)).toEqual([1000, 1001, 1024, 1050, 1074, 1093]);
        expect(tripAllCandidates(trip)).toHaveLength(candidates.length);
        expect(new Set(tripAllCandidates(trip))).toEqual(new Set(candidates));
        expect(tripCandidatesByChannel(trip, "interior")).toEqual([interior, tail]);
        expect(trip.totalBytes).toBe(740);
        expect(frameMediaOffset(trip.frames[2]!, "interior")).toBe(23);
        expect(frameMediaOffset(trip.frames[2]!, "front")).toBe(0);
        expect(frameMediaOffset(trip.frames[5]!, "front")).toBe(19);
        for (const time of [0, 1, 24, 35, 93, 99.5]) {
            expect(contentToWallUtc(trip.timeline, time), `wall time at ${time}`).toBe(1000 + time);
            expect(wallToContentSec(trip.timeline, 1000 + time), `content time at ${time}`).toBe(time);
        }
        expect(interior.startUtc).toBe(1001);
        expect(interior.durationSec).toBe(92);
        for (const frame of trip.frames) finalizeFrameTiming(frame);
        expect(trip.frames.map((frame) => frame.startUtc)).toEqual([1000, 1001, 1024, 1050, 1074, 1093]);
        expect(trip.frames.map((frame) => frame.durationSec)).toEqual([1, 23, 26, 24, 19, 7]);
        expect(groupTrips(tripAllCandidates(trip))[0]!.frames).toEqual(trip.frames);
    });

    it("keeps a longer channel's tail after the only short channel file ends", () => {
        const front = makeCandidate({ name: "front.mp4", startUtc: 1000, durationSec: 24, channel: "front" });
        const rear = makeCandidate({ name: "rear.mp4", startUtc: 1000, durationSec: 92, channel: "rear" });
        const trip = groupTrips([front, rear])[0]!;
        expect(trip.frames.map((frame) => frame.durationSec)).toEqual([24, 68]);
        expect(trip.frames[1]!.channels).toEqual({ rear });
        expect(frameMediaOffset(trip.frames[1]!, "rear")).toBe(24);
        expect(trip.timeline.contentDurationSec).toBe(92);
    });

    it("detects same-channel collisions across intervening files on another channel", () => {
        const front = makeCandidate({ name: "front.mp4", startUtc: 1000, durationSec: 120, channel: "front" });
        const rear = makeCandidate({ name: "rear.mp4", startUtc: 1040, durationSec: 20, channel: "rear" });
        const collision = makeCandidate({ name: "collision.mp4", startUtc: 1070, durationSec: 60, channel: "front" });
        const trips = groupTrips([front, rear, collision]);
        expect(trips).toHaveLength(2);
        expect(tripAllCandidates(trips[0]!)).toEqual([front, rear]);
        expect(tripAllCandidates(trips[1]!)).toEqual([collision]);
    });

    it("retains protected-copy playback instead of clipping its overlap", () => {
        const normal = makeCandidate({ name: "normal.mp4", startUtc: 1000, durationSec: 120, channel: "front" });
        const event = makeCandidate({
            name: "event.mp4",
            startUtc: 1030,
            durationSec: 30,
            channel: "rear",
            recordingMode: "event",
        });
        const trip = groupTrips([normal, event])[0]!;
        expect(trip.frames).toHaveLength(2);
        expect(trip.frames.every((frame) => frame.mediaOffsetSec === undefined)).toBe(true);
        expect(trip.timeline.contentDurationSec).toBe(150);
    });

    it("keeps time-lapse wall scaling outside realtime interval normalization", () => {
        const front = makeCandidate({
            name: "front.mp4",
            startUtc: 1000,
            durationSec: 10,
            wallDurationSec: 120,
            channel: "front",
            isTimelapse: true,
        });
        const rear = makeCandidate({
            name: "rear.mp4",
            startUtc: 1040,
            durationSec: 5,
            wallDurationSec: 60,
            channel: "rear",
            isTimelapse: true,
        });
        const trip = groupTrips([front, rear])[0]!;
        expect(trip.frames.every((frame) => frame.mediaOffsetSec === undefined)).toBe(true);
        expect(trip.timeline.contentDurationSec).toBe(15);
    });
});

describe("groupTrips: gap measured from the trip's max end (A5 sibling, trips.ts:697)", () => {
    it("a short event clip mid-loop does not fake a pause and split the trip", () => {
        // normal n1 [1000,1060); event e [1005,1035] kept in-trip by the mode gate;
        // next normal n2 at 1085 after a genuine 25s sub-threshold pause. The gap
        // walk must measure from the furthest end (n1's 1060), not the last-sorted
        // frame e's 1035: e->n2 measured from 1035 is 50s > 30 and wrongly splits.
        const n1 = makeCandidate({ name: "n1.mp4", startUtc: 1000, durationSec: 60, recordingMode: "normal" });
        const e = makeCandidate({ name: "e.mp4", startUtc: 1005, durationSec: 30, recordingMode: "event" });
        const n2 = makeCandidate({ name: "n2.mp4", startUtc: 1085, durationSec: 60, recordingMode: "normal" });
        const trips = groupTrips([n1, e, n2]);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(3);
    });

    it("verifier's stronger case: event copy ending >gap before its parent's end, ZERO real pause", () => {
        // 20s event copy [1002,1022] inside a 60s loop clip [1000,1060); n2 is
        // back-to-back at 1060 (real pause 0). Measured from the event's end 1022,
        // 1060-1022 = 38s > 30 splits at zero pause; from the max end 1060 the gap
        // is 0 and the trip stays whole.
        const n1 = makeCandidate({ name: "n1.mp4", startUtc: 1000, durationSec: 60, recordingMode: "normal" });
        const e = makeCandidate({ name: "e.mp4", startUtc: 1002, durationSec: 20, recordingMode: "event" });
        const n2 = makeCandidate({ name: "n2.mp4", startUtc: 1060, durationSec: 60, recordingMode: "normal" });
        const trips = groupTrips([n1, e, n2]);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(3);
    });

    it("control: a genuine pause over the threshold still splits", () => {
        // Same shape, but n2 starts 100s after n1's end - a real engine-off pause.
        const n1 = makeCandidate({ name: "n1.mp4", startUtc: 1000, durationSec: 60, recordingMode: "normal" });
        const e = makeCandidate({ name: "e.mp4", startUtc: 1005, durationSec: 30, recordingMode: "event" });
        const n2 = makeCandidate({ name: "n2.mp4", startUtc: 1160, durationSec: 60, recordingMode: "normal" });
        const trips = groupTrips([n1, e, n2]);
        expect(trips).toHaveLength(2);
    });
});

describe("groupTrips: driving<->parking mode-class split (70mai A810 field case)", () => {
    it("a parking time-lapse walling the engine-off pause splits drives and parking apart", () => {
        // The wallDurationSec fix made the parking time-lapse cover the whole
        // engine-off pause, so the gap test alone sees zero gap across the day:
        // drive -> parking -> drive glued into one endless trip. The class
        // split must cut at both transitions even with zero gap.
        const drive1 = makeCandidate({ name: "n1.mp4", startUtc: 1000, durationSec: 60, recordingMode: "normal" });
        const lapse = makeCandidate({
            name: "la.mp4",
            startUtc: 1060,
            durationSec: 60,
            wallDurationSec: 900,
            recordingMode: "parking",
            isTimelapse: true,
        });
        const drive2 = makeCandidate({ name: "n2.mp4", startUtc: 1960, durationSec: 60, recordingMode: "normal" });
        const trips = groupTrips([drive1, lapse, drive2]);
        expect(trips).toHaveLength(3);
        expect(trips.map((t) => t.isParking)).toEqual([false, true, false]);
        expect(trips[1]!.frames[0]!.channels.front?.file.name).toBe("la.mp4");
    });

    it("a parked g-sensor capture (event mode) stays inside the parking session", () => {
        // 70mai PA maps to "event" (an incident, not the parked loop). It fires
        // MID-parking, so the class split must not tear the session around it:
        // event/manual frames define no class and stick to the surrounding trip.
        const la1 = makeCandidate({
            name: "la1.mp4",
            startUtc: 1000,
            durationSec: 20,
            wallDurationSec: 300,
            recordingMode: "parking",
            isTimelapse: true,
        });
        const pa = makeCandidate({ name: "pa.mp4", startUtc: 1100, durationSec: 30, recordingMode: "event" });
        const la2 = makeCandidate({
            name: "la2.mp4",
            startUtc: 1300,
            durationSec: 20,
            wallDurationSec: 300,
            recordingMode: "parking",
            isTimelapse: true,
        });
        const trips = groupTrips([la1, pa, la2]);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(3);
        expect(trips[0]!.isParking).toBe(true);
    });

    it("a sticky frame ahead of the first class-defining one joins its trip", () => {
        // Trip opens with an event (class null) and the parking clip arrives
        // second: the trip's class is backfilled, not lost - a following drive
        // still splits off.
        const pa = makeCandidate({ name: "pa.mp4", startUtc: 1000, durationSec: 30, recordingMode: "event" });
        const la = makeCandidate({
            name: "la.mp4",
            startUtc: 1030,
            durationSec: 20,
            wallDurationSec: 600,
            recordingMode: "parking",
            isTimelapse: true,
        });
        const drive = makeCandidate({ name: "n.mp4", startUtc: 1630, durationSec: 60, recordingMode: "normal" });
        const trips = groupTrips([pa, la, drive]);
        expect(trips).toHaveLength(2);
        expect(trips[0]!.frames).toHaveLength(2);
        expect(trips[0]!.isParking).toBe(true);
        expect(trips[1]!.isParking).toBe(false);
    });

    it("time-lapse without a reported mode still counts as parking-class", () => {
        // DDPai-style: isTimelapse from the filename, recordingMode null. The
        // class rule treats any time-lapse as the parked loop (today every
        // isTimelapse format is a parking feature).
        const drive = makeCandidate({ name: "n.mp4", startUtc: 1000, durationSec: 60, recordingMode: "normal" });
        const lapse = makeCandidate({
            name: "s.mp4",
            startUtc: 1060,
            durationSec: 20,
            wallDurationSec: 600,
            isTimelapse: true,
        });
        const trips = groupTrips([drive, lapse]);
        expect(trips).toHaveLength(2);
        expect(trips.map((t) => t.isParking)).toEqual([false, true]);
    });

    it("keeps a Garmin Travelapse clip inside the drive the loop records alongside it", () => {
        // Garmin records Travelapse in parallel with the loop, so the
        // time-lapse wall span overlaps both loop clips by design.
        const garmin = (
            folder: string,
            name: string,
            startUtc: number,
            durationSec: number,
            wallSec: number | null,
        ) => {
            const relativePath = `card/DCIM/${folder}/${name}`;
            const vendorFile = { file: new File([], name), relativePath };
            return makeCandidate({
                name,
                relativePath,
                startUtc,
                durationSec,
                wallDurationSec: wallSec,
                recordingMode: classifyFilenameMode(vendorFile),
                isTimelapse: classifyFilenameTimelapse(vendorFile),
            });
        };
        const loop1 = garmin("100UNSVD", "GRMN0001.MP4", 1000, 60, null);
        const loop2 = garmin("100UNSVD", "GRMN0002.MP4", 1060, 60, null);
        const travelapse = garmin("104TLPSE", "GRMN0003.MP4", 1010, 10, 100);
        expect(travelapse.recordingMode, "garmin files travelapse as the normal recording").toBe("normal");
        expect(travelapse.isTimelapse, "garmin travelapse is a filename-declared time-lapse").toBe(true);

        const trips = groupTrips([loop1, loop2, travelapse]);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.isParking).toBe(false);
        expect(trips[0]!.frames.map((frame) => frame.channels.front?.file.name)).toEqual([
            "GRMN0001.MP4",
            "GRMN0003.MP4",
            "GRMN0002.MP4",
        ]);
    });
});

describe("groupTrips: orphan channels", () => {
    it("rear-only file (front lost) → frame with only rear", () => {
        const b = makeCandidate({ name: "b.mp4", startUtc: 1000, channel: "rear", sequence: 1 });
        const trip = groupTrips([b])[0]!;
        expect(trip.frames).toHaveLength(1);
        expect(Object.keys(trip.frames[0]!.channels)).toEqual(["rear"]);
        expect(trip.frames[0]!.channels.front).toBeUndefined();
    });

    it("pickFrameChannel falls back to rear when front absent", () => {
        const b = makeCandidate({ name: "b.mp4", startUtc: 1000, channel: "rear", sequence: 1 });
        const trip = groupTrips([b])[0]!;
        const picked = pickFrameChannel(trip.frames[0]!, "front");
        expect(picked?.channel).toBe("rear");
        expect(picked?.candidate.file.name).toBe("b.mp4");
    });
});

describe("groupTrips: anomalies", () => {
    it("two F-files with same (startUtc, sequence) → separate trips, no data lost", () => {
        // Anomaly (should not occur in practice): two front files of one camera
        // claiming the same moment. They fully overlap in wall-clock time, which
        // one camera cannot produce on a channel, so the overlap-split puts them
        // in separate trips. groupTrips must not lose data - both survive.
        const f1 = makeCandidate({ name: "f1.mp4", startUtc: 1000, channel: "front", sequence: 1 });
        const f2 = makeCandidate({ name: "f2.mp4", startUtc: 1000, channel: "front", sequence: 1 });
        const trips = groupTrips([f1, f2]);
        expect(trips).toHaveLength(2);
        const names = trips.flatMap((t) => t.frames.map((f) => f.channels.front?.file.name)).sort();
        expect(names).toEqual(["f1.mp4", "f2.mp4"]);
    });

    it("mixed bag: 1ch trip + 2ch trip, separated by gap → two trips, ingest does not crash", () => {
        // Trip 1: single-channel x800 file.
        const x = makeCandidate({ name: "x.mp4", startUtc: 1000, channel: null });
        // Trip 2: 70mai-mc F/B pair after a large gap. Same camera = same fingerprint.
        const f = makeCandidate({
            name: "f.mp4",
            startUtc: 5000,
            channel: "front",
            sequence: 1,
            fingerprint: "cam-mc",
        });
        const b = makeCandidate({ name: "b.mp4", startUtc: 5000, channel: "rear", sequence: 1, fingerprint: "cam-mc" });
        const trips = groupTrips([x, f, b]);
        expect(trips).toHaveLength(2);
        // First trip - single-channel, one frame.
        expect(trips[0]!.frames).toHaveLength(1);
        expect(Object.keys(trips[0]!.frames[0]!.channels)).toEqual(["front"]);
        // Second - multi-channel, one frame with two channels.
        expect(trips[1]!.frames).toHaveLength(1);
        expect(Object.keys(trips[1]!.frames[0]!.channels).sort()).toEqual(["front", "rear"]);
    });

    it("empty input → empty trips array", () => {
        expect(groupTrips([])).toEqual([]);
    });
});

describe("groupTrips: confidentChannels aggregation", () => {
    it("collects channels whose every file was confidently classified", () => {
        const f = makeCandidate({
            name: "f.mp4",
            startUtc: 1000,
            channel: "front",
            channelConfident: true,
            sequence: 1,
        });
        const r = makeCandidate({
            name: "r.mp4",
            startUtc: 1000,
            channel: "rear",
            channelConfident: true,
            sequence: 1,
        });
        const trip = groupTrips([f, r])[0]!;
        expect([...trip.confidentChannels].sort()).toEqual(["front", "rear"]);
    });

    it("a guessed channel (CarCam A/B/C/D) is omitted - shown as 'Channel N'", () => {
        // front confident, rear guessed: only front is trusted.
        const f = makeCandidate({
            name: "f.mp4",
            startUtc: 1000,
            channel: "front",
            channelConfident: true,
            sequence: 1,
        });
        const r = makeCandidate({
            name: "r.mp4",
            startUtc: 1000,
            channel: "rear",
            channelConfident: false,
            sequence: 1,
        });
        const trip = groupTrips([f, r])[0]!;
        expect([...trip.confidentChannels]).toEqual(["front"]);
    });

    it("one guessed file demotes the whole channel across frames", () => {
        // Same channel across two frames; one file is a guess -> channel not trusted.
        const cam = "cam-mc";
        const f1 = makeCandidate({
            name: "f1.mp4",
            startUtc: 1000,
            channel: "front",
            channelConfident: true,
            sequence: 1,
            fingerprint: cam,
        });
        const f2 = makeCandidate({
            name: "f2.mp4",
            startUtc: 1060,
            channel: "front",
            channelConfident: false,
            sequence: 2,
            fingerprint: cam,
        });
        const trip = groupTrips([f1, f2])[0]!;
        expect(trip.confidentChannels.has("front")).toBe(false);
    });
});

describe("trip helpers", () => {
    it("tripChannels returns all distinct channels across frames in priority order", () => {
        const f1 = makeCandidate({ name: "f1.mp4", startUtc: 1000, channel: "front", sequence: 1 });
        const b1 = makeCandidate({ name: "b1.mp4", startUtc: 1000, channel: "rear", sequence: 1 });
        const f2 = makeCandidate({ name: "f2.mp4", startUtc: 1060, channel: "front", sequence: 2 });
        const trip = groupTrips([f1, b1, f2])[0]!;
        // Second frame has only front; first has front+rear. Union = [front, rear]
        // in priority order.
        expect(tripChannels(trip)).toEqual(["front", "rear"]);
    });

    it("tripCandidatesByChannel returns only files of that channel in frame order", () => {
        const f1 = makeCandidate({ name: "f1.mp4", startUtc: 1000, channel: "front", sequence: 1 });
        const b1 = makeCandidate({ name: "b1.mp4", startUtc: 1000, channel: "rear", sequence: 1 });
        const f2 = makeCandidate({ name: "f2.mp4", startUtc: 1060, channel: "front", sequence: 2 });
        const trip = groupTrips([f1, b1, f2])[0]!;
        const fronts = tripCandidatesByChannel(trip, "front").map((c) => c.file.name);
        expect(fronts).toEqual(["f1.mp4", "f2.mp4"]);
        const rears = tripCandidatesByChannel(trip, "rear").map((c) => c.file.name);
        expect(rears).toEqual(["b1.mp4"]);
    });

    it("tripAllCandidates returns every file across all channels", () => {
        const f1 = makeCandidate({ name: "f1.mp4", startUtc: 1000, channel: "front", sequence: 1 });
        const b1 = makeCandidate({ name: "b1.mp4", startUtc: 1000, channel: "rear", sequence: 1 });
        const trip = groupTrips([f1, b1])[0]!;
        const names = tripAllCandidates(trip)
            .map((c) => c.file.name)
            .sort();
        expect(names).toEqual(["b1.mp4", "f1.mp4"]);
    });
});

describe("TripTimeline (footage-time projection)", () => {
    // Force everything into one trip regardless of gaps - the timeline math is
    // what we test, not the trip-splitting threshold.
    const ONE_TRIP = Number.POSITIVE_INFINITY;

    it("contiguous files: content axis equals wall-clock relative time, no gaps", () => {
        const a = makeCandidate({ name: "a.mp4", startUtc: 1000, durationSec: 60 });
        const b = makeCandidate({ name: "b.mp4", startUtc: 1060, durationSec: 60 }); // back-to-back
        const trip = groupTrips([a, b], ONE_TRIP)[0]!;
        const tl = trip.timeline;
        expect(tl.contentDurationSec).toBe(120);
        expect(tl.gaps).toHaveLength(0);
        // identity: for a gapless trip wallToContentSec(u) === u - trip.startUtc
        for (const u of [1000, 1030, 1090, 1119]) {
            expect(wallToContentSec(tl, u)).toBeCloseTo(u - trip.startUtc, 6);
        }
        expect(contentToWallUtc(tl, 70)).toBe(1070);
        expect(contentToFrame(tl, 70).index).toBe(1);
        expect(contentToFrame(tl, 70).offsetInFrame).toBe(10);
    });

    it("trip with a 5-minute pause: gap removed from axis, surfaced as a divider", () => {
        const a = makeCandidate({ name: "a.mp4", startUtc: 1000, durationSec: 60 });
        // a ends at 1060; b starts 300s later -> a 5-min pause inside one trip.
        const b = makeCandidate({ name: "b.mp4", startUtc: 1360, durationSec: 60 });
        const trip = groupTrips([a, b], ONE_TRIP)[0]!;
        const tl = trip.timeline;

        // Footage axis is 120s (gap NOT counted), but the wall-clock span is 420s.
        expect(tl.contentDurationSec).toBe(120);
        expect(trip.durationSec).toBe(420);

        expect(tl.gaps).toHaveLength(1);
        const gap = tl.gaps[0]!;
        expect(gap.durationSec).toBe(300);
        expect(gap.contentPos).toBe(60); // sits at the end of the first segment
        expect(gap.wallStart).toBe(1060);

        // A record inside the second file projects onto the second segment.
        expect(wallToContentSec(tl, 1370)).toBe(70);
        // contentToWallUtc skips the pause: footage-second 70 is real UTC 1370.
        expect(contentToWallUtc(tl, 70)).toBe(1370);
        expect(contentToFrame(tl, 70).index).toBe(1);
        expect(contentToFrame(tl, 70).offsetInFrame).toBe(10);
    });

    it("record inside a pause clamps to the divider, not dropped", () => {
        const a = makeCandidate({ name: "a.mp4", startUtc: 1000, durationSec: 60 });
        const b = makeCandidate({ name: "b.mp4", startUtc: 1360, durationSec: 60 });
        const tl = groupTrips([a, b], ONE_TRIP)[0]!.timeline;
        // 1200 is inside the [1060, 1360) pause - clamp to the divider at 60.
        expect(wallToContentSec(tl, 1200)).toBe(60);
        // boundary: exactly at the pause end maps to the start of the 2nd segment.
        expect(wallToContentSec(tl, 1360)).toBe(60);
    });

    it("records before the first frame / after the last clamp to [0, contentDuration]", () => {
        const a = makeCandidate({ name: "a.mp4", startUtc: 1000, durationSec: 60 });
        const b = makeCandidate({ name: "b.mp4", startUtc: 1360, durationSec: 60 });
        const tl = groupTrips([a, b], ONE_TRIP)[0]!.timeline;
        expect(wallToContentSec(tl, 500)).toBe(0);
        expect(wallToContentSec(tl, 1000)).toBe(0);
        expect(wallToContentSec(tl, 99999)).toBe(120);
        // contentToFrame clamps a past-end value to the last frame's end.
        expect(contentToFrame(tl, 99999).index).toBe(1);
        expect(contentToFrame(tl, 99999).offsetInFrame).toBe(60);
    });

    it("single-frame trip: content axis is the file duration, no gaps", () => {
        const a = makeCandidate({ name: "a.mp4", startUtc: 1000, durationSec: 90 });
        const tl = groupTrips([a], ONE_TRIP)[0]!.timeline;
        expect(tl.contentDurationSec).toBe(90);
        expect(tl.gaps).toHaveLength(0);
        expect(wallToContentSec(tl, 1045)).toBe(45);
        expect(contentToWallUtc(tl, 45)).toBe(1045);
    });

    it("sub-second inter-file overhead is coalesced - no spurious divider", () => {
        const a = makeCandidate({ name: "a.mp4", startUtc: 1000, durationSec: 60 });
        // 0.5s gap - file close/open overhead, below GAP_DIVIDER_MIN_SEC.
        const b = makeCandidate({ name: "b.mp4", startUtc: 1060.5, durationSec: 60 });
        const tl = groupTrips([a, b], ONE_TRIP)[0]!.timeline;
        expect(tl.gaps).toHaveLength(0);
        expect(tl.contentDurationSec).toBe(120);
    });
});

describe("wallToContentSecIfCovered", () => {
    it("excludes records outside footage and in pauses without clamping them", () => {
        const timeline = buildTripTimeline([
            { startUtc: 1000, durationSec: 60, wallDurationSec: 60, channels: {} },
            { startUtc: 1360, durationSec: 60.37, wallDurationSec: 60.37, channels: {} },
        ]);

        for (const unixSeconds of [500, 999.999, 1060, 1200, 1359.999, 1420.37, 99999]) {
            expect(wallToContentSecIfCovered(timeline, unixSeconds), `uncovered instant ${unixSeconds}`).toBeNull();
        }
        expect(wallToContentSecIfCovered(timeline, 1000)).toBe(0);
        expect(wallToContentSecIfCovered(timeline, 1059.5)).toBeCloseTo(59.5, 6);
        expect(wallToContentSecIfCovered(timeline, 1360)).toBe(60);
        expect(wallToContentSecIfCovered(timeline, 1420.36)).toBeCloseTo(120.36, 6);
    });

    it("includes a contiguous segment boundary in the following segment", () => {
        const timeline = buildTripTimeline([
            { startUtc: 1000, durationSec: 60, wallDurationSec: 60, channels: {} },
            { startUtc: 1060, durationSec: 60, wallDurationSec: 60, channels: {} },
        ]);

        expect(wallToContentSecIfCovered(timeline, 1060)).toBe(60);
        expect(wallToContentSecIfCovered(timeline, 1120)).toBeNull();
    });

    it("keeps the earliest containing segment across overlapping footage", () => {
        const timeline = buildTripTimeline([
            { startUtc: 1000, durationSec: 120, wallDurationSec: 120, channels: {} },
            { startUtc: 1030, durationSec: 30, wallDurationSec: 30, channels: {} },
            { startUtc: 1100, durationSec: 60, wallDurationSec: 60, channels: {} },
        ]);

        for (const unixSeconds of [1035, 1080, 1119.5, 1120, 1159.5]) {
            expect(wallToContentSecIfCovered(timeline, unixSeconds), `covered instant ${unixSeconds}`).toBe(
                wallToContentSec(timeline, unixSeconds),
            );
        }
        expect(wallToContentSecIfCovered(timeline, 1035)).toBe(35);
        expect(wallToContentSecIfCovered(timeline, 1120)).toBe(170);
        expect(wallToContentSecIfCovered(timeline, 1160)).toBeNull();
    });

    it("compresses covered time-lapse instants by the footage ratio", () => {
        const timeline = buildTripTimeline([{ startUtc: 1000, durationSec: 6.5, wallDurationSec: 98, channels: {} }]);

        expect(wallToContentSecIfCovered(timeline, 1000)).toBe(0);
        expect(wallToContentSecIfCovered(timeline, 1049)).toBeCloseTo(3.25, 6);
        expect(wallToContentSecIfCovered(timeline, 1098)).toBeNull();
    });

    it("excludes empty footage while retaining overlapping nonempty footage", () => {
        const emptyTimeline = buildTripTimeline([]);
        expect(wallToContentSecIfCovered(emptyTimeline, 1000)).toBeNull();

        const timeline = buildTripTimeline([
            { startUtc: 1000, durationSec: 0, wallDurationSec: 60, channels: {} },
            { startUtc: 1030, durationSec: 30, wallDurationSec: 30, channels: {} },
        ]);
        expect(wallToContentSecIfCovered(timeline, 1010)).toBeNull();
        expect(wallToContentSecIfCovered(timeline, 1040)).toBe(10);
        expect(wallToContentSecIfCovered(timeline, 1060)).toBeNull();
    });
});

// ===== deriveStartUtc =====
//
// Regressions on mvhd semantics. Cameras write creation_time in two ways:
// at RECORDING START (70mai family) or at FILE FINALIZATION (Vantrue, GoPro).
// Without knowing the vendor, the correct startUtc is selected by the test
// "GPS window fits inside the video window". Covers both variants plus the
// edge case "mvhd is off by more than duration" → fallback to firstGps.

function makeRecord(unixSeconds: number, lat = 0, lon = 0): GpsRecord {
    return {
        unixSeconds,
        active: true,
        lat,
        lon,
        bearingDeg: 0,
        speedMs: 0,
        accelXg: 0,
        accelYg: 0,
        accelZg: 0,
        mp4Filename: "x.mp4",
    };
}

function makeVendorFile(name: string): VendorFile {
    return { file: new File([new Uint8Array(8)], name), relativePath: name };
}

const noFilenameTime = (): Date | null => null;

describe("deriveStartUtc: mvhd start vs finalize semantics", () => {
    // Base case: 70mai-style, mvhd = local-as-UTC recording start,
    // GPS arrives 5 s after start. TZ=0 (camera in London).
    it("mvhd as recording start (70mai semantics) → startUtc = mvhd - tz", () => {
        const startReal = 1_700_000_000; // actual recording start in UTC
        const tzOffsetSec = 0;
        const durationSec = 60;
        const records = [makeRecord(startReal + 5), makeRecord(startReal + 30), makeRecord(startReal + 55)];
        const result = deriveStartUtc({
            file: makeVendorFile("a.mp4"),
            fingerprint: "fp:70mai",
            createdUtc: new Date((startReal + tzOffsetSec) * 1000),
            durationSec,
            records,
            fingerprintTz: { filenameTzSec: 0, mvhdTzSec: 0, mvhdStamp: null },
            parseFilenameLocalTime: noFilenameTime,
            preciseFilenameOffsetSec: null,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result.source).toBe("mp4");
        expect(result.startUtc).toBe(startReal);
    });

    // Vantrue-style: TZ=+2h (EET), 180 s clip, mvhd = finalize time.
    // Without the fix, startUtc was 17:54:36 UTC (180 s late), the GPS window
    // [17:51:36..17:54:02] didn't overlap the video window [17:54:36..17:57:36]
    // and the map marker got stuck.
    it("mvhd as finalize time (Vantrue) → startUtc = mvhd - tz - duration", () => {
        const startReal = 1_734_976_296; // 2024-12-23 17:51:36 UTC
        const tzOffsetSec = 7200; // EET, +2h
        const durationSec = 180;
        const finalizeLocal = startReal + durationSec + tzOffsetSec; // mvhd_naive
        const records = [
            makeRecord(startReal),
            makeRecord(startReal + 90),
            makeRecord(startReal + durationSec - 4), // last point just before the end
        ];
        const result = deriveStartUtc({
            file: makeVendorFile("vantrue.mp4"),
            fingerprint: "fp:novatek",
            createdUtc: new Date(finalizeLocal * 1000),
            durationSec,
            records,
            fingerprintTz: { filenameTzSec: tzOffsetSec, mvhdTzSec: tzOffsetSec, mvhdStamp: null },
            parseFilenameLocalTime: noFilenameTime,
            preciseFilenameOffsetSec: null,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result.source).toBe("mp4");
        expect(result.startUtc).toBe(startReal);
    });

    // GoPro HERO5-style: TZ=-7h (PDT), 34.6 s clip, mvhd = finalize.
    // GPS arrives almost immediately (action cameras get a fix faster);
    // startB should place the GPS window exactly inside the video.
    it("mvhd as finalize, negative TZ (GoPro PDT) → startUtc = startB", () => {
        const startReal = 1_492_450_268; // 2017-04-17 17:31:08 UTC
        const tzOffsetSec = -25200; // PDT, -7h
        const durationSec = 34.6;
        const finalizeLocal = startReal + durationSec + tzOffsetSec;
        const records = [
            makeRecord(startReal - 5), // GPS 5 s ahead of start (within tolerance)
            makeRecord(startReal + 15),
            makeRecord(startReal + 28.94),
        ];
        const result = deriveStartUtc({
            file: makeVendorFile("hero5.mp4"),
            fingerprint: "fp:gopro",
            createdUtc: new Date(finalizeLocal * 1000),
            durationSec,
            records,
            fingerprintTz: { filenameTzSec: tzOffsetSec, mvhdTzSec: tzOffsetSec, mvhdStamp: null },
            parseFilenameLocalTime: noFilenameTime,
            preciseFilenameOffsetSec: null,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result.source).toBe("mp4");
        expect(result.startUtc).toBeCloseTo(startReal, 5);
    });

    // mvhd is off by more than duration - neither startA nor startB places
    // the GPS window inside the video window. Fallback: use firstGps as startUtc.
    it("mvhd off by more than duration → fallback to firstGps", () => {
        const startReal = 1_700_000_000;
        const tzOffsetSec = 0;
        const durationSec = 60;
        const firstGps = startReal + 3;
        const records = [makeRecord(firstGps), makeRecord(firstGps + 50)];
        // mvhd is ~5 minutes ahead - after the 15-min TZ snap both startA (+300)
        // and startB (+240) miss the real start.
        const mvhdFakeUtc = startReal + 300 + tzOffsetSec;
        const result = deriveStartUtc({
            file: makeVendorFile("broken.mp4"),
            fingerprint: "fp:unknown",
            createdUtc: new Date(mvhdFakeUtc * 1000),
            durationSec,
            records,
            fingerprintTz: { filenameTzSec: 0, mvhdTzSec: 0, mvhdStamp: null },
            parseFilenameLocalTime: noFilenameTime,
            preciseFilenameOffsetSec: null,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result.source).toBe("gps");
        expect(result.startUtc).toBe(firstGps);
    });

    // File with no GPS at all: GPS branch is skipped, falls through to mvhd +
    // per-vendor TZ as before.
    it("no GPS - mvhd + per-vendor TZ works as before", () => {
        const startReal = 1_700_000_000;
        const tzOffsetSec = 7200;
        const result = deriveStartUtc({
            file: makeVendorFile("nogps.mp4"),
            fingerprint: "fp:novatek",
            createdUtc: new Date((startReal + tzOffsetSec) * 1000),
            durationSec: 60,
            records: [],
            fingerprintTz: { filenameTzSec: tzOffsetSec, mvhdTzSec: tzOffsetSec, mvhdStamp: null },
            parseFilenameLocalTime: noFilenameTime,
            preciseFilenameOffsetSec: null,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result.source).toBe("mp4");
        expect(result.startUtc).toBe(startReal);
    });

    // No mvhd (creation_time=0, 70mai writes none) + GPS that only fixed deep
    // into the file (cold start). The filename names the true t=0; firstGps lags
    // by ~49 s. Anchoring on firstGps used to (a) shift the whole track 49 s and
    // (b) push the clip past the trip-gap threshold so it failed to glue to the
    // previous file. The filename candidate SELF-CALIBRATES from its own GPS
    // delta - fingerprintTz is null here on purpose to prove a lone clip with no
    // sibling files still resolves. Numbers are from the real private sample
    // (NO...004042F).
    it("no mvhd, cold-start GPS - self-calibrated filename beats firstGps (lone clip)", () => {
        const trueStart = 1_781_633_099; // 2026-06-16 18:04:59 UTC = 23:04:59 +05
        const durationSec = 60.032;
        const firstGps = trueStart + 49; // GPS fixed 49 s into the clip
        const records = [makeRecord(firstGps), makeRecord(firstGps + 14)];
        const result = deriveStartUtc({
            file: makeVendorFile("NO20260616-230459-004042F.mp4"),
            fingerprint: "fp:70mai",
            createdUtc: null,
            durationSec,
            records,
            fingerprintTz: null, // no sibling estimate - candidate self-calibrates
            parseFilenameLocalTime: () => new Date(Date.UTC(2026, 5, 16, 23, 4, 59)),
            preciseFilenameOffsetSec: null,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result.source).toBe("name");
        expect(result.startUtc).toBe(trueStart); // not firstGps (49 s late)
    });

    // Guard the regression in the other direction: if the filename clock drifted
    // by more than a file length, its self-calibrated window will not contain the
    // GPS, so we must still fall back to firstGps rather than trust a bogus time.
    it("no mvhd, filename clock off by minutes - falls back to firstGps", () => {
        const firstGps = 1_781_633_148;
        const durationSec = 60;
        const records = [makeRecord(firstGps), makeRecord(firstGps + 30)];
        const result = deriveStartUtc({
            file: makeVendorFile("NO20260616-230459-004042F.mp4"),
            fingerprint: "fp:70mai",
            createdUtc: null,
            durationSec,
            records,
            fingerprintTz: null,
            // filename says 23:14:59 but real GPS is ~10 min earlier -> window misses.
            parseFilenameLocalTime: () => new Date(Date.UTC(2026, 5, 16, 23, 14, 59)),
            preciseFilenameOffsetSec: null,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result.source).toBe("gps");
        expect(result.startUtc).toBe(firstGps);
    });

    // Similar case closed for free: a file that DOES have mvhd, but mvhd is
    // garbage (off by more than the clip length), while the filename is good.
    // The unified validator now tries the filename candidate before giving up to
    // firstGps - so the start is the true t=0, not t=0 + fix delay.
    it("garbage mvhd + good filename + GPS - filename wins over firstGps", () => {
        const trueStart = 1_700_000_000;
        const durationSec = 60;
        const firstGps = trueStart + 8; // 8 s fix delay
        const records = [makeRecord(firstGps), makeRecord(firstGps + 40)];
        const result = deriveStartUtc({
            file: makeVendorFile("a.mp4"),
            fingerprint: "fp:x",
            // mvhd 200 s off - NOT a clean TZ-grid multiple, so self-calibration
            // cannot absorb it and both start/finalize windows miss the GPS.
            createdUtc: new Date((trueStart + 200) * 1000),
            durationSec,
            records,
            fingerprintTz: null,
            parseFilenameLocalTime: () => new Date(trueStart * 1000), // TZ 0, names t=0
            preciseFilenameOffsetSec: null,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result.source).toBe("name");
        expect(result.startUtc).toBe(trueStart);
    });

    // file1 half of the same real bug: no mvhd, NO GPS of its own (cold start
    // never fixed during this clip), but a sibling supplied a filename TZ. Must
    // anchor on filename + vendor TZ so it glues to the GPS-carrying neighbour.
    it("no mvhd, no GPS, sibling TZ - filename + vendor TZ anchors the clip", () => {
        const result = deriveStartUtc({
            file: makeVendorFile("NO20260616-230359-004041F.mp4"),
            fingerprint: "fp:70mai",
            createdUtc: null,
            durationSec: 60.096,
            records: [],
            fingerprintTz: { filenameTzSec: 18000, mvhdTzSec: null, mvhdStamp: null },
            parseFilenameLocalTime: () => new Date(Date.UTC(2026, 5, 16, 23, 3, 59)),
            preciseFilenameOffsetSec: null,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result.source).toBe("name");
        expect(result.startUtc).toBe(1_781_633_039); // 18:03:59 UTC = 23:03:59 +05
    });

    it("keeps a zero run offset ahead of the camera zone for a GPS-less channel", () => {
        const startUtc = Date.UTC(2026, 5, 16, 23, 3, 59) / 1000;
        const result = deriveStartUtc({
            file: makeVendorFile("NO20260616-230359-004041B.mp4"),
            fingerprint: "fp:70mai",
            createdUtc: null,
            durationSec: 60,
            records: [],
            fingerprintTz: { filenameTzSec: 18000, mvhdTzSec: null, mvhdStamp: null },
            parseFilenameLocalTime: () => new Date(startUtc * 1000),
            preciseFilenameOffsetSec: 0,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result).toEqual({ startUtc, source: "name" });
    });
});

describe("deriveStartUtc: mvhd-vs-GPS tripwire", () => {
    const startReal = 1_700_000_000;
    const durationSec = 60;
    const records = [makeRecord(startReal + 5), makeRecord(startReal + 55)];

    it("flags a container stamp no reading can reconcile with the track", () => {
        // mvhd 65 min off the GPS: the 15-min TZ grid cannot absorb the odd 5
        // min, so neither reading (start, finalize, snapped) lands the window -
        // one of the two clocks is stamped in a zone the other does not share.
        // The anchor still comes from elsewhere; the flag only tells the caller.
        const result = deriveStartUtc({
            file: makeVendorFile("skewed.mp4"),
            fingerprint: "fp:skewed",
            createdUtc: new Date((startReal + 3900) * 1000),
            durationSec,
            records,
            fingerprintTz: { filenameTzSec: 0, mvhdTzSec: 0, mvhdStamp: null },
            parseFilenameLocalTime: noFilenameTime,
            preciseFilenameOffsetSec: null,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result.mvhdRejected).toBe(true);
        expect(result.source).toBe("gps");
    });

    it("stays silent when a reading does fit", () => {
        const result = deriveStartUtc({
            file: makeVendorFile("ok.mp4"),
            fingerprint: "fp:ok",
            createdUtc: new Date(startReal * 1000),
            durationSec,
            records,
            fingerprintTz: { filenameTzSec: 0, mvhdTzSec: 0, mvhdStamp: null },
            parseFilenameLocalTime: noFilenameTime,
            preciseFilenameOffsetSec: null,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result.mvhdRejected).toBeFalsy();
        expect(result.source).toBe("mp4");
    });
});

// ITEM 1 (audit A5): on a clip longer than half the 15-min TZ grid (>7.5 min:
// 10-min loop options, GoPro chapters) the per-file self-calibration folds THIS
// clip's GPS residual (cold-start fix lag, or a GPS track that ends early) into
// snapTz(mvhd - firstGps). The residual can then cross the 450s snap midpoint and
// mis-round by a full 900s, so the window check accepts the WRONG start/finalize
// candidate and anchors the clip ~5 min off - tearing it out of its trip. The fix
// tries the residual-free fleet mvhd TZ (fingerprintTz.mvhdTzSec) first; the same
// window check still guards a wrong fleet value. Numbers are the exact adversarial
// repro from the audit (T = +5h on the 900 grid, D = 600s).
describe("deriveStartUtc: fleet mvhd TZ disambiguates >7.5min clips (A5)", () => {
    const S = 1_700_000_000; // true recording start (UTC)
    const T = 18_000; // +5h TZ, a 900-grid multiple
    const durationSec = 600; // 10-min loop clip - past the 7.5-min snap midpoint

    // Scenario (1): mvhd stamped at recording START, cold-start GPS fix lag 480s.
    // Self-calibration: candidate1 snapTz(T-480)=T-900 -> S+900 (rejected);
    // candidate2 finalize snapTz(T-1080)=T-900 -> S+300, window passes -> 300s LATE.
    describe("scenario 1: start semantics, cold-start fix lag", () => {
        const firstGps = S + 480; // GPS fixed 480s into the clip
        const lastGps = S + 595;
        const records = [makeRecord(firstGps), makeRecord(lastGps)];

        it("fleet mvhd TZ anchors at the true start, not 300s late", () => {
            const result = deriveStartUtc({
                file: makeVendorFile("start.mp4"),
                fingerprint: "fp:start",
                createdUtc: new Date((S + T) * 1000), // start semantics: mvhd = S + T
                durationSec,
                records,
                fingerprintTz: { filenameTzSec: T, mvhdTzSec: T, mvhdStamp: null },
                parseFilenameLocalTime: noFilenameTime,
                preciseFilenameOffsetSec: null,
                embeddedStartUtcHint: null,
                isTimelapse: false,
                wallDurationSec: null,
            });
            expect(result.source).toBe("mp4");
            expect(result.startUtc).toBe(S);
        });

        it("no fleet estimate (lone clip): self-calibration still mis-snaps 300s late", () => {
            // Pins the inherent lone-clip limitation the fleet estimate pre-empts:
            // with no sibling files there is nothing residual-free to fall back on,
            // so the >7.5min self-calibration mis-rounds the finalize TZ. This is
            // also the pre-fix behavior the fleet path fixes when siblings exist.
            const result = deriveStartUtc({
                file: makeVendorFile("start.mp4"),
                fingerprint: "fp:start",
                createdUtc: new Date((S + T) * 1000),
                durationSec,
                records,
                fingerprintTz: null,
                parseFilenameLocalTime: noFilenameTime,
                preciseFilenameOffsetSec: null,
                embeddedStartUtcHint: null,
                isTimelapse: false,
                wallDurationSec: null,
            });
            expect(result.startUtc).toBe(S + 300);
        });
    });

    // Scenario (2): mvhd stamped at FINALIZATION, warm GPS (lag 10s) but the GPS
    // track dies ~5 min in (tunnel/garage at the clip end). Self-calibration:
    // candidate1 start snapTz(T+590)=T+900 -> S-300, window passes (lastGps<=S+305)
    // and the WRONG candidate returns before the correct finalize -> 300s EARLY.
    describe("scenario 2: finalize semantics, GPS ends early", () => {
        const firstGps = S + 10; // warm GPS
        const lastGps = S + 300; // GPS dies ~5 min into the clip
        const records = [makeRecord(firstGps), makeRecord(lastGps)];

        it("fleet mvhd TZ anchors at the true start, not 300s early", () => {
            const result = deriveStartUtc({
                file: makeVendorFile("finalize.mp4"),
                fingerprint: "fp:finalize",
                createdUtc: new Date((S + durationSec + T) * 1000), // finalize: mvhd = S + D + T
                durationSec,
                records,
                fingerprintTz: { filenameTzSec: T, mvhdTzSec: T, mvhdStamp: null },
                parseFilenameLocalTime: noFilenameTime,
                preciseFilenameOffsetSec: null,
                embeddedStartUtcHint: null,
                isTimelapse: false,
                wallDurationSec: null,
            });
            expect(result.source).toBe("mp4");
            expect(result.startUtc).toBe(S);
        });

        it("no fleet estimate (lone clip): the wrong start candidate wins, 300s early", () => {
            const result = deriveStartUtc({
                file: makeVendorFile("finalize.mp4"),
                fingerprint: "fp:finalize",
                createdUtc: new Date((S + durationSec + T) * 1000),
                durationSec,
                records,
                fingerprintTz: null,
                parseFilenameLocalTime: noFilenameTime,
                preciseFilenameOffsetSec: null,
                embeddedStartUtcHint: null,
                isTimelapse: false,
                wallDurationSec: null,
            });
            expect(result.startUtc).toBe(S - 300);
        });
    });

    it("a wrong fleet TZ (off by a full grid step) is rejected by the window, falls through", () => {
        // The fleet candidate is 900s off the truth - far past the 5s window
        // tolerance - so it must NOT anchor; the correct self-calibrated candidate
        // still wins. Short clip so self-calibration is unaffected by the residual.
        const shortDur = 60;
        const firstGps = S + 5;
        const result = deriveStartUtc({
            file: makeVendorFile("badfleet.mp4"),
            fingerprint: "fp:badfleet",
            createdUtc: new Date((S + T) * 1000), // start semantics, true TZ = T
            durationSec: shortDur,
            records: [makeRecord(firstGps), makeRecord(S + 55)],
            fingerprintTz: { filenameTzSec: T + 900, mvhdTzSec: T + 900, mvhdStamp: null }, // corrupt: 900s off
            parseFilenameLocalTime: noFilenameTime,
            preciseFilenameOffsetSec: null,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result.source).toBe("mp4");
        expect(result.startUtc).toBe(S); // self-calibrated recovered the real start
    });
});

// Regression for the real private sample (NO20260611-...-003699F/003700F): two
// back-to-back 70mai clips, no mvhd, GPS from a $V02 sidecar log whose per-file
// tail overshoots the clip end by ~8s (RTC runs ~8s behind GPS). Per-file window
// validation rejected the filename anchor and fell to firstGps; the first clip's
// cold-start lag (~15s) then inflated its window into an artificial 15s overlap
// that the overlap-split tore into TWO trips. The fleet-measured clock offset
// fixes it: the warmer second clip reveals the true offset, anchoring both clips
// on the filename so they glue back into one trip - and onto their true t=0, so
// the marker no longer leads the video by the cold-start lag.
describe("deriveStartUtc: run clock offset anchors back-to-back no-mvhd clips", () => {
    // Real numbers from private/incoming.
    const NAME_699 = "NO20260611-221618-003699F.MP4";
    const NAME_700 = "NO20260611-221718-003700F.MP4";
    const FIRST_GPS_699 = 1_781_169_403;
    const LAST_GPS_699 = 1_781_169_446;
    const FIRST_GPS_700 = 1_781_169_448;
    const LAST_GPS_700 = 1_781_169_506;
    const DUR_699 = 60.032;
    const DUR_700 = 60.096;
    // filename naive UTC (classifyFilenameTime parses NO-prefix via Date.UTC).
    const NAME_NAIVE_699 = Date.UTC(2026, 5, 11, 22, 16, 18) / 1000;
    const NAME_NAIVE_700 = Date.UTC(2026, 5, 11, 22, 17, 18) / 1000;

    const samples: TzSample[] = [
        {
            file: makeVendorFile(NAME_699),
            fingerprint: "fp:70mai",
            firstGpsUnix: FIRST_GPS_699,
            mvhdNaiveUnix: null,
            durationSec: DUR_699,
            lastGpsUnix: null,
        },
        {
            file: makeVendorFile(NAME_700),
            fingerprint: "fp:70mai",
            firstGpsUnix: FIRST_GPS_700,
            mvhdNaiveUnix: null,
            durationSec: DUR_700,
            lastGpsUnix: null,
        },
    ];

    /** Runs estimator + resolver the way production call sites do. */
    function estimateAndResolve(tzSamples: TzSample[], fingerprint: string, name: string): number | null {
        const runs = estimatePreciseClockOffsetByFingerprint(tzSamples, classifyFilenameTime);
        return resolvePreciseClockOffsetForFile(runs, fingerprint, makeVendorFile(name), classifyFilenameTime);
    }

    it("max-based offset is pinned by the warmer (smaller-lag) second clip", () => {
        const offset = estimateAndResolve(samples, "fp:70mai", NAME_699);
        // delta_699 = 46775, delta_700 = 46790; max picks 700 (GPS already warm).
        expect(offset).toBe(NAME_NAIVE_700 - FIRST_GPS_700);
        expect(offset).toBe(46_790);
    });

    it("lone clip gets NO precise offset (cannot separate offset from cold-start lag)", () => {
        expect(estimateAndResolve([samples[0]!], "fp:70mai", NAME_699)).toBeNull();
    });

    function derive(name: string, firstGps: number, lastGps: number, dur: number, offset: number) {
        return deriveStartUtc({
            file: makeVendorFile(name),
            fingerprint: "fp:70mai",
            createdUtc: null,
            durationSec: dur,
            records: [makeRecord(firstGps), makeRecord(lastGps)],
            fingerprintTz: null,
            parseFilenameLocalTime: classifyFilenameTime,
            preciseFilenameOffsetSec: offset,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
    }

    it("both clips anchor on the filename (not firstGps) and glue into ONE trip", () => {
        const offset = estimateAndResolve(samples, "fp:70mai", NAME_699)!;
        const r699 = derive(NAME_699, FIRST_GPS_699, LAST_GPS_699, DUR_699, offset);
        const r700 = derive(NAME_700, FIRST_GPS_700, LAST_GPS_700, DUR_700, offset);

        // Anchored on the filename, NOT on the cold-start-late firstGps.
        expect(r699.source).toBe("name");
        expect(r700.source).toBe("name");
        expect(r699.startUtc).toBe(NAME_NAIVE_699 - offset); // 1781169388
        expect(r700.startUtc).toBe(NAME_NAIVE_700 - offset); // 1781169448
        // Clip 699's true start is ~15s before its first GPS fix (the cold-start
        // lag we removed); had we fallen to firstGps it would have been 1781169403.
        expect(r699.startUtc).toBeLessThan(FIRST_GPS_699);

        const c699 = makeCandidate({
            name: NAME_699,
            startUtc: r699.startUtc,
            durationSec: DUR_699,
            sequence: 3699,
            fingerprint: "fp:70mai",
        });
        const c700 = makeCandidate({
            name: NAME_700,
            startUtc: r700.startUtc,
            durationSec: DUR_700,
            sequence: 3700,
            fingerprint: "fp:70mai",
        });
        const trips = groupTrips([c699, c700]);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(2);
    });
});

// Guards for the review findings on the fleet-offset change: multichannel
// no-GPS siblings must share the GPS sibling's exact anchor; a corrupt/pooled
// offset must not anchor blindly; the estimator must shrug off a gross outlier.
describe("deriveStartUtc: run offset robustness", () => {
    it.each([
        { mode: "realtime", durationSec: 60, wallDurationSec: null, tailSec: 63, expectedStartSec: 0 },
        { mode: "realtime at tolerance", durationSec: 60, wallDurationSec: null, tailSec: 65, expectedStartSec: 0 },
        {
            mode: "realtime past tolerance",
            durationSec: 60,
            wallDurationSec: null,
            tailSec: 65.01,
            expectedStartSec: 12,
        },
        { mode: "time-lapse", durationSec: 4, wallDurationSec: 60, tailSec: 63, expectedStartSec: 0 },
        { mode: "time-lapse at tolerance", durationSec: 4, wallDurationSec: 60, tailSec: 65, expectedStartSec: 0 },
        {
            mode: "time-lapse past tolerance",
            durationSec: 4,
            wallDurationSec: 60,
            tailSec: 65.01,
            expectedStartSec: 12,
        },
    ])(
        "validates the shared clock against the synced GPS tail in $mode video",
        ({ durationSec, wallDurationSec, tailSec, expectedStartSec }) => {
            const startUtc = 1_700_000_000;
            const offsetSec = 18_040;
            const result = deriveStartUtc({
                file: makeVendorFile("clip.mp4"),
                fingerprint: DEFAULT_FP,
                createdUtc: null,
                durationSec,
                records: [
                    { ...makeRecord(0), timeUnsynced: true },
                    makeRecord(startUtc + 12),
                    makeRecord(startUtc + tailSec),
                    { ...makeRecord(0), timeUnsynced: true },
                ],
                fingerprintTz: null,
                parseFilenameLocalTime: () => new Date((startUtc + offsetSec) * 1000),
                preciseFilenameOffsetSec: offsetSec,
                embeddedStartUtcHint: null,
                isTimelapse: wallDurationSec !== null,
                wallDurationSec,
            });
            expect(result.startUtc, "only a GPS window within tolerance supports the shared offset").toBe(
                startUtc + expectedStartSec,
            );
            expect(result.source).toBe(expectedStartSec === 0 ? "name" : "gps");
        },
    );

    // 70mai-mc: GPS only on the front. Clock offset = 5h TZ + 40s RTC drift; the
    // 40s is NOT a 900-multiple and exceeds the 15s frame-snap radius, so before
    // the fix the precise (unsnapped) front and the 15-min-snapped rear diverged
    // by 40s and tore F/B into separate frames. The fix routes the no-GPS rear
    // through the SAME precise offset.
    const CLOCK_OFFSET = 18_040;
    const trueF1 = 1_700_000_000;
    const trueF2 = 1_700_000_060;
    const nameOf = (vf: VendorFile): Date =>
        new Date(((vf.file.name.includes("002") ? trueF2 : trueF1) + CLOCK_OFFSET) * 1000);

    const samples: TzSample[] = [
        {
            file: makeVendorFile("NO-001F.MP4"),
            fingerprint: "fp:mc",
            firstGpsUnix: trueF1,
            mvhdNaiveUnix: null,
            durationSec: 60,
            lastGpsUnix: null,
        },
        {
            file: makeVendorFile("NO-002F.MP4"),
            fingerprint: "fp:mc",
            firstGpsUnix: trueF2,
            mvhdNaiveUnix: null,
            durationSec: 60,
            lastGpsUnix: null,
        },
    ];

    function deriveChannel(name: string, records: GpsRecord[], offset: number | null) {
        return deriveStartUtc({
            file: makeVendorFile(name),
            fingerprint: "fp:mc",
            createdUtc: null,
            durationSec: 60,
            records,
            // snapped median = 18000 (drift rounded away) - the OLD rear path.
            fingerprintTz: { filenameTzSec: 18_000, mvhdTzSec: null, mvhdStamp: null },
            parseFilenameLocalTime: nameOf,
            preciseFilenameOffsetSec: offset,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
    }

    it("no-GPS rear lands on the SAME t=0 as the GPS front, so F/B stay one frame", () => {
        const runs = estimatePreciseClockOffsetByFingerprint(samples, nameOf);
        // Rear carries no GPS, so it is absent from the samples - it must still
        // resolve to the same run (and offset) as its front twin via name time.
        const offset = resolvePreciseClockOffsetForFile(runs, "fp:mc", makeVendorFile("NO-001F.MP4"), nameOf)!;
        expect(offset).toBe(CLOCK_OFFSET); // unsnapped, keeps the 40s drift
        expect(resolvePreciseClockOffsetForFile(runs, "fp:mc", makeVendorFile("NO-001B.MP4"), nameOf)).toBe(offset);

        const front = deriveChannel("NO-001F.MP4", [makeRecord(trueF1), makeRecord(trueF1 + 58)], offset);
        const rear = deriveChannel("NO-001B.MP4", [], offset); // rear carries no GPS
        expect(front.source).toBe("name");
        expect(rear.source).toBe("name");
        expect(rear.startUtc).toBe(front.startUtc); // the fix: identical anchor

        const trips = groupTrips([
            makeCandidate({ name: "NO-001F.MP4", startUtc: front.startUtc, channel: "front", fingerprint: "fp:mc" }),
            makeCandidate({ name: "NO-001B.MP4", startUtc: rear.startUtc, channel: "rear", fingerprint: "fp:mc" }),
        ]);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(1);
        expect(Object.keys(trips[0]!.frames[0]!.channels).sort()).toEqual(["front", "rear"]);
    });

    it("regression direction: a 15-min-snapped rear (no precise offset) diverges by the drift and tears the frame", () => {
        const front = deriveChannel("NO-001F.MP4", [makeRecord(trueF1), makeRecord(trueF1 + 58)], CLOCK_OFFSET);
        const rear = deriveChannel("NO-001B.MP4", [], null); // OLD behavior: falls to snapped filenameTzSec
        expect(rear.startUtc - front.startUtc).toBe(40); // 18040 - 18000
        const trips = groupTrips([
            makeCandidate({ name: "NO-001F.MP4", startUtc: front.startUtc, channel: "front", fingerprint: "fp:mc" }),
            makeCandidate({ name: "NO-001B.MP4", startUtc: rear.startUtc, channel: "rear", fingerprint: "fp:mc" }),
        ]);
        expect(trips[0]!.frames[0]!.channels.rear).toBeUndefined(); // F and B torn apart
    });

    it("a corrupt/pooled offset is rejected by the per-file firstGps gate (falls back, not anchored blindly)", () => {
        const trueStart = 1_700_000_000;
        const firstGps = trueStart + 5;
        const result = deriveStartUtc({
            file: makeVendorFile("x.mp4"),
            fingerprint: "fp",
            createdUtc: null,
            durationSec: 60,
            records: [makeRecord(firstGps), makeRecord(firstGps + 50)],
            fingerprintTz: null,
            parseFilenameLocalTime: () => new Date(trueStart * 1000), // TZ 0, names t=0
            preciseFilenameOffsetSec: 100_000, // absurd - would anchor at trueStart-100000
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result.startUtc).not.toBe(trueStart - 100_000); // corrupt anchor refused
        expect(result.source).toBe("name");
        expect(result.startUtc).toBe(trueStart); // self-calibrated recovered the real start
    });

    it("estimator drops a gross outlier delta from the in-run MAX (one corrupt row can't drag the run)", () => {
        // Three clips chained 60s apart (one run); the middle one's firstGps is
        // decoded 2h wrong-early, inflating its delta far past the run median.
        const base = 1_700_000_000;
        const nameByFile = (vf: VendorFile): Date => {
            const idx = Number(vf.file.name[0]); // "0.mp4" | "1.mp4" | "2.mp4"
            return new Date((base + 18_040 + idx * 60) * 1000);
        };
        const mkSample = (idx: number, delta: number): TzSample => ({
            file: makeVendorFile(`${idx}.mp4`),
            fingerprint: "fp",
            // firstGps = nameNaive - delta.
            firstGpsUnix: base + 18_040 + idx * 60 - delta,
            mvhdNaiveUnix: null,
            durationSec: 60,
            lastGpsUnix: null,
        });
        const runs = estimatePreciseClockOffsetByFingerprint(
            [mkSample(0, 18_040), mkSample(1, 25_240), mkSample(2, 18_040)],
            nameByFile,
        );
        const offset = resolvePreciseClockOffsetForFile(runs, "fp", makeVendorFile("0.mp4"), nameByFile);
        expect(offset).toBe(18_040); // 25240 excluded as >1h from the run median, not max=25240
    });

    it("excludes a non-advancing frozen tail clip from inflating the run offset", () => {
        const base = 1_796_054_400;
        const zone = 3600;
        const nameByFile = (vf: VendorFile): Date => {
            const idx = Number(vf.file.name.replace(".mp4", ""));
            return new Date((base + zone + idx * 60) * 1000);
        };
        const healthy = (idx: number, spanSec = 59): TzSample => ({
            file: makeVendorFile(`${idx}.mp4`),
            fingerprint: "fp",
            firstGpsUnix: base + idx * 60,
            lastGpsUnix: base + idx * 60 + spanSec,
            mvhdNaiveUnix: null,
            durationSec: 60,
        });
        // Clip 2 freezes at +29s; clip 3 (10s) repeats that frozen fix 31s early (delta = 3631).
        const frozenTail: TzSample = {
            file: makeVendorFile("3.mp4"),
            fingerprint: "fp",
            firstGpsUnix: base + 120 + 29,
            lastGpsUnix: base + 120 + 29,
            mvhdNaiveUnix: null,
            durationSec: 10,
        };
        const runs = estimatePreciseClockOffsetByFingerprint(
            [healthy(0), healthy(1), healthy(2, 29), frozenTail],
            nameByFile,
        );
        expect(resolvePreciseClockOffsetForFile(runs, "fp", makeVendorFile("0.mp4"), nameByFile)).toBe(zone);
    });

    it("uses two-sided window consensus to reject both large and subtle early-GPS poisons", () => {
        const base = 1_796_054_400;
        const zone = 3600;
        const nameByFile = (vf: VendorFile): Date => {
            const idx = Number(vf.file.name.replace(".mp4", ""));
            return new Date((base + zone + idx * 60) * 1000);
        };
        const healthy = (idx: number): TzSample => ({
            file: makeVendorFile(`${idx}.mp4`),
            fingerprint: "fp",
            firstGpsUnix: base + idx * 60,
            lastGpsUnix: base + idx * 60 + 59,
            mvhdNaiveUnix: null,
            durationSec: 60,
        });

        // Large (+20s) advancing early-GPS outlier (e.g. unstripped tunnel-exit clip).
        const largePoison: TzSample = {
            file: makeVendorFile("3.mp4"),
            fingerprint: "fp",
            firstGpsUnix: base + 180 - 20,
            lastGpsUnix: base + 180 + 59,
            mvhdNaiveUnix: null,
            durationSec: 60,
        };
        const runsLarge = estimatePreciseClockOffsetByFingerprint(
            [healthy(0), healthy(1), healthy(2), largePoison],
            nameByFile,
        );
        expect(resolvePreciseClockOffsetForFile(runsLarge, "fp", makeVendorFile("0.mp4"), nameByFile)).toBe(zone);

        // Subtle (+4s) poison within GPS_WINDOW_TOLERANCE_SEC=5 still fails tight excess scoring.
        const subtlePoison: TzSample = {
            file: makeVendorFile("3.mp4"),
            fingerprint: "fp",
            firstGpsUnix: base + 180 - 4,
            lastGpsUnix: base + 180 + 59,
            mvhdNaiveUnix: null,
            durationSec: 60,
        };
        const runsSubtle = estimatePreciseClockOffsetByFingerprint(
            [healthy(0), healthy(1), healthy(2), subtlePoison],
            nameByFile,
        );
        expect(resolvePreciseClockOffsetForFile(runsSubtle, "fp", makeVendorFile("0.mp4"), nameByFile)).toBe(zone);
    });

    it("preserves MAX cold-start removal on timed realtime clips with 1s endpoint rounding and on time-lapse runs", () => {
        const base = 1_796_054_400;
        const offset = 3608;
        const nameByFile = (vf: VendorFile): Date => {
            const idx = Number(vf.file.name.replace(".mp4", ""));
            return new Date((base + offset + idx * 60) * 1000);
        };
        // Clip 0 has 15s cold-start lag; clip 1 is warm with inclusive [0..61] endpoint rounding.
        const realtimeRuns = estimatePreciseClockOffsetByFingerprint(
            [
                {
                    file: makeVendorFile("0.mp4"),
                    fingerprint: "fp",
                    firstGpsUnix: base + 15,
                    lastGpsUnix: base + 61,
                    mvhdNaiveUnix: null,
                    durationSec: 60,
                },
                {
                    file: makeVendorFile("1.mp4"),
                    fingerprint: "fp",
                    firstGpsUnix: base + 60,
                    lastGpsUnix: base + 121,
                    mvhdNaiveUnix: null,
                    durationSec: 60,
                },
            ],
            nameByFile,
        );
        expect(resolvePreciseClockOffsetForFile(realtimeRuns, "fp", makeVendorFile("0.mp4"), nameByFile)).toBe(offset);

        // Time-lapse run (GPS span 90s >> 6s video duration) falls back cleanly to MAX.
        const timelapseRuns = estimatePreciseClockOffsetByFingerprint(
            [
                {
                    file: makeVendorFile("0.mp4"),
                    fingerprint: "fp-tl",
                    firstGpsUnix: base + 10,
                    lastGpsUnix: base + 100,
                    mvhdNaiveUnix: null,
                    durationSec: 6,
                },
                {
                    file: makeVendorFile("1.mp4"),
                    fingerprint: "fp-tl",
                    firstGpsUnix: base + 60,
                    lastGpsUnix: base + 150,
                    mvhdNaiveUnix: null,
                    durationSec: 6,
                },
            ],
            nameByFile,
        );
        expect(resolvePreciseClockOffsetForFile(timelapseRuns, "fp-tl", makeVendorFile("0.mp4"), nameByFile)).toBe(
            offset,
        );
    });

    it("requires PRECISE_OFFSET_MIN_FILES after dropping a frozen 1-point tail, while keeping a fresh 1-point clip on a drifted clock", () => {
        const base = Date.UTC(2026, 10, 30, 17, 0, 0) / 1000;
        const nameOf = (naiveUnix: number, seq: number) => {
            const iso = new Date(naiveUnix * 1000).toISOString();
            return `${iso.slice(0, 4)}_${iso.slice(5, 7)}${iso.slice(8, 10)}_${iso.slice(11, 19).replaceAll(":", "")}_00000${seq}F.MP4`;
        };
        const mkClip = (naiveUnix: number, seq: number, fp: string, times: number[]) => {
            const name = nameOf(naiveUnix, seq);
            const c = makeCandidate({
                name,
                relativePath: `DCIM/Movie/${name}`,
                startUtc: 0,
                durationSec: 60,
                channel: "front",
                fingerprint: fp,
                recordingMode: "normal",
                records: times.map((t) => makeRecord(t)),
            });
            c.createdUtc = null;
            return c;
        };

        // Case 1: clip 0 has 20s cold-start lag (0:20..0:59), clip 1 repeats frozen 0:59.
        // Clip 1 did not advance past clip 0, leaving only 1 clip -> no run emitted.
        const frozenRuns = estimatePreciseClockOffsetByFingerprint(
            [
                {
                    file: makeVendorFile(nameOf(base, 1)),
                    fingerprint: "fp-frozen-pair",
                    firstGpsUnix: base + 20,
                    lastGpsUnix: base + 59,
                    mvhdNaiveUnix: null,
                    durationSec: 60,
                },
                {
                    file: makeVendorFile(nameOf(base + 60, 2)),
                    fingerprint: "fp-frozen-pair",
                    firstGpsUnix: base + 59,
                    lastGpsUnix: base + 59,
                    mvhdNaiveUnix: null,
                    durationSec: 60,
                },
            ],
            classifyFilenameTime,
        );
        expect(frozenRuns.size, "one surviving progressed clip cannot emit a run").toBe(0);

        // Case 2: camera clock +30s fast (no mvhd); clip 0 has 20s cold-start lag
        // (0:20..0:59), clip 1 has one FRESH live fix at 1:00 (> 0:59).
        const drift = 30;
        const c0 = mkClip(
            base + drift,
            1,
            "fp-fresh-1pt",
            Array.from({ length: 40 }, (_, i) => base + 20 + i),
        );
        const c1 = mkClip(base + 60 + drift, 2, "fp-fresh-1pt", [base + 60]);
        rederiveStartUtcForCandidates([c0, c1], classifyFilenameTime);
        expect([c0.startUtc, c1.startUtc], "fresh 1-point clip recovers +30s clock drift").toEqual([base, base + 60]);
        expect(groupTrips([c0, c1]), "drifted 2-clip drive stays one trip").toHaveLength(1);

        // Case 3: cold-start 1-point OPENER at 0:59 followed by warm clip 1 (1:00..1:59)
        // on a drifted clock (+30s fast and -30s slow).
        for (const clockDrift of [30, -30]) {
            const fp = `fp-cold-opener-${clockDrift}`;
            const opener = mkClip(base + clockDrift, 1, fp, [base + 59]);
            const next = mkClip(
                base + 60 + clockDrift,
                2,
                fp,
                Array.from({ length: 60 }, (_, i) => base + 60 + i),
            );
            rederiveStartUtcForCandidates([opener, next], classifyFilenameTime);
            expect([opener.startUtc, next.startUtc], `cold opener recovers ${clockDrift}s clock drift`).toEqual([
                base,
                base + 60,
            ]);
            expect(
                groupTrips([opener, next]),
                `drifted 2-clip cold start (${clockDrift}s) stays one trip`,
            ).toHaveLength(1);
        }

        // Case 4: FROZEN 1-point opener from before clip 0 (-30s or -1800s) + warm
        // clip 1 must NOT be corroborated (otherwise its smaller tail excess could
        // tie-break and poison the run offset).
        for (const staleAge of [30, 1800]) {
            const frozenOpenerRuns = estimatePreciseClockOffsetByFingerprint(
                [
                    {
                        file: makeVendorFile(nameOf(base, 1)),
                        fingerprint: `fp-frozen-opener-${staleAge}`,
                        firstGpsUnix: base - staleAge,
                        lastGpsUnix: base - staleAge,
                        mvhdNaiveUnix: null,
                        durationSec: 60,
                    },
                    {
                        file: makeVendorFile(nameOf(base + 60, 2)),
                        fingerprint: `fp-frozen-opener-${staleAge}`,
                        firstGpsUnix: base + 60,
                        lastGpsUnix: base + 119,
                        mvhdNaiveUnix: null,
                        durationSec: 60,
                    },
                ],
                classifyFilenameTime,
            );
            expect(frozenOpenerRuns.size, `frozen 1-point opener (-${staleAge}s) must not emit a run`).toBe(0);
        }

        // Case 5: 1-point opener repeated into clip 1 (frozen carryover) cannot count
        // as a fresh opener even when clip 2 advances later.
        const repeatedOpenerRuns = estimatePreciseClockOffsetByFingerprint(
            [
                {
                    file: makeVendorFile(nameOf(base, 1)),
                    fingerprint: "fp-repeated-opener",
                    firstGpsUnix: base + 59,
                    lastGpsUnix: base + 59,
                    mvhdNaiveUnix: null,
                    durationSec: 60,
                },
                {
                    file: makeVendorFile(nameOf(base + 60, 2)),
                    fingerprint: "fp-repeated-opener",
                    firstGpsUnix: base + 59,
                    lastGpsUnix: base + 59,
                    mvhdNaiveUnix: null,
                    durationSec: 60,
                },
                {
                    file: makeVendorFile(nameOf(base + 120, 3)),
                    fingerprint: "fp-repeated-opener",
                    firstGpsUnix: base + 120,
                    lastGpsUnix: base + 179,
                    mvhdNaiveUnix: null,
                    durationSec: 60,
                },
            ],
            classifyFilenameTime,
        );
        expect(repeatedOpenerRuns.size, "repeated 1-point opener + frozen clip 1 leave only 1 fresh clip").toBe(0);
    });

    it("excludes explicitly marked time-lapse clips with short GPS tracks from realtime window scoring", () => {
        const base = 1_796_054_400;
        const nameByFile = (vf: VendorFile): Date => {
            const idx = Number(vf.file.name.replace(".mp4", ""));
            // 90s real spacing per 10s time-lapse clip.
            return new Date((base + idx * 90) * 1000);
        };
        const runs = estimatePreciseClockOffsetByFingerprint(
            [
                {
                    file: makeVendorFile("0.mp4"),
                    fingerprint: "fp-tl-short",
                    firstGpsUnix: base,
                    lastGpsUnix: base + 5,
                    mvhdNaiveUnix: null,
                    durationSec: 10,
                    isTimelapse: true,
                },
                {
                    file: makeVendorFile("1.mp4"),
                    fingerprint: "fp-tl-short",
                    firstGpsUnix: base + 90 + 15,
                    lastGpsUnix: base + 90 + 20,
                    mvhdNaiveUnix: null,
                    durationSec: 10,
                    isTimelapse: true,
                },
                {
                    file: makeVendorFile("2.mp4"),
                    fingerprint: "fp-tl-short",
                    firstGpsUnix: base + 180 + 15,
                    lastGpsUnix: base + 180 + 20,
                    mvhdNaiveUnix: null,
                    durationSec: 10,
                    isTimelapse: true,
                },
            ],
            nameByFile,
        );
        expect(resolvePreciseClockOffsetForFile(runs, "fp-tl-short", makeVendorFile("0.mp4"), nameByFile)).toBe(0);
    });

    it("does not let a disqualified over-long GPS clip win a tie over short-GPS realtime clips", () => {
        const base = 1_796_054_400;
        const nameByFile = (vf: VendorFile): Date => {
            const idx = Number(vf.file.name.replace(".mp4", ""));
            return new Date((base + idx * 60) * 1000);
        };
        const runs = estimatePreciseClockOffsetByFingerprint(
            [
                // Two healthy 60s clips with GPS covering 0..30s (delta = 0).
                {
                    file: makeVendorFile("0.mp4"),
                    fingerprint: "fp",
                    firstGpsUnix: base,
                    lastGpsUnix: base + 30,
                    mvhdNaiveUnix: null,
                    durationSec: 60,
                },
                {
                    file: makeVendorFile("1.mp4"),
                    fingerprint: "fp",
                    firstGpsUnix: base + 60,
                    lastGpsUnix: base + 90,
                    mvhdNaiveUnix: null,
                    durationSec: 60,
                },
                // Third clip has impossible 79s span (-20..59s, delta = +20), excluded from timed.
                {
                    file: makeVendorFile("2.mp4"),
                    fingerprint: "fp",
                    firstGpsUnix: base + 120 - 20,
                    lastGpsUnix: base + 120 + 59,
                    mvhdNaiveUnix: null,
                    durationSec: 60,
                },
            ],
            nameByFile,
        );
        expect(resolvePreciseClockOffsetForFile(runs, "fp", makeVendorFile("0.mp4"), nameByFile)).toBe(0);
    });

    it("does not let an over-long GPS clip pick the offset when too few clips remain for scoring", () => {
        const base = 1_796_054_400;
        const zone = 3600;
        const nameByFile = (vf: VendorFile): Date => {
            const idx = Number(vf.file.name.replace(".mp4", ""));
            return new Date((base + zone + idx * 60) * 1000);
        };
        const runs = estimatePreciseClockOffsetByFingerprint(
            [
                // Tunnel exit without its predecessor: a fix 30s before the
                // clip plus live GPS to 59s spans 89s of a 60s video.
                {
                    file: makeVendorFile("0.mp4"),
                    fingerprint: "fp",
                    firstGpsUnix: base - 30,
                    lastGpsUnix: base + 59,
                    mvhdNaiveUnix: null,
                    durationSec: 60,
                },
                {
                    file: makeVendorFile("1.mp4"),
                    fingerprint: "fp",
                    firstGpsUnix: base + 60,
                    lastGpsUnix: base + 119,
                    mvhdNaiveUnix: null,
                    durationSec: 60,
                },
            ],
            nameByFile,
        );
        expect(runs.has("fp"), "one plausible clip cannot corroborate a run").toBe(false);
    });

    it("emits no offset for a run whose GPS time never advances", () => {
        const base = 1_796_054_400;
        const zone = 3600;
        const nameByFile = (vf: VendorFile): Date => {
            const idx = Number(vf.file.name.replace(".mp4", ""));
            return new Date((base + zone + idx * 60) * 1000);
        };
        const healthy = (idx: number): TzSample => ({
            file: makeVendorFile(`${idx}.mp4`),
            fingerprint: "fp",
            firstGpsUnix: base + idx * 60,
            lastGpsUnix: base + idx * 60 + 59,
            mvhdNaiveUnix: null,
            durationSec: 60,
        });
        // An hour later the camera boots into a stuck buffer: every clip
        // repeats one fix, so no clip shows the clock.
        const frozenFix = base + 3000;
        const frozen = (idx: number): TzSample => ({
            file: makeVendorFile(`${idx}.mp4`),
            fingerprint: "fp",
            firstGpsUnix: frozenFix,
            lastGpsUnix: frozenFix,
            mvhdNaiveUnix: null,
            durationSec: 60,
        });
        const runs = estimatePreciseClockOffsetByFingerprint(
            [healthy(0), healthy(1), frozen(60), frozen(61), frozen(62)],
            nameByFile,
        );
        expect(runs.get("fp"), "only the healthy run is emitted").toHaveLength(1);
        expect(
            resolvePreciseClockOffsetForFile(runs, "fp", makeVendorFile("61.mp4"), nameByFile),
            "frozen clips inherit the neighboring healthy run",
        ).toBe(zone);
    });
});

// The A810 regression: the RTC offset is NOT constant across a multi-day
// card (drift + occasional resync), so one camera-wide MAX anchored every other
// session wrong by the spread - chart/map lagged the camera's burnt-in overlay
// by ~11s on the ride whose true offset was smaller. The estimator must scope
// the MAX to a recording run and let neighbors inherit only within a bounded
// name-time distance.
describe("estimatePreciseClockOffsetByFingerprint: per-run offsets", () => {
    const DAY = 86_400;
    const base = 1_780_000_000;
    // Two sessions a week apart on one camera. Session A: RTC +8s ahead of GPS;
    // session B: +19s (a week of drift). Names chain 60s apart inside each.
    const nameUnixByFile = new Map<string, number>([
        ["a1.mp4", base],
        ["a2.mp4", base + 60],
        ["b1.mp4", base + 7 * DAY],
        ["b2.mp4", base + 7 * DAY + 60],
    ]);
    const nameOf = (vf: VendorFile): Date | null => {
        const nameUnix = nameUnixByFile.get(vf.file.name);
        return nameUnix === undefined ? null : new Date(nameUnix * 1000);
    };
    const mkSample = (name: string, offset: number, lag: number): TzSample => ({
        file: makeVendorFile(name),
        fingerprint: "fp",
        // firstGps = trueStart + lag = (nameUnix - offset) + lag.
        firstGpsUnix: nameUnixByFile.get(name)! - offset + lag,
        mvhdNaiveUnix: null,
        durationSec: 60,
        lastGpsUnix: null,
    });
    const samples = [
        mkSample("a1.mp4", 8, 15), // cold start: 15s fix lag understates the offset
        mkSample("a2.mp4", 8, 0), // warm: reveals session A's true offset
        mkSample("b1.mp4", 19, 12),
        mkSample("b2.mp4", 19, 0),
    ];
    const runs = estimatePreciseClockOffsetByFingerprint(samples, nameOf);
    const resolve = (name: string) => resolvePreciseClockOffsetForFile(runs, "fp", makeVendorFile(name), nameOf);

    it("each session gets its OWN offset - the max is not shared across the card", () => {
        expect(resolve("a1.mp4")).toBe(8);
        expect(resolve("a2.mp4")).toBe(8);
        expect(resolve("b1.mp4")).toBe(19);
        expect(resolve("b2.mp4")).toBe(19);
    });

    it("a clip near a run (parking clip minutes later) inherits that run's offset", () => {
        // 10 minutes after session A's last clip: no run of its own, nearest is A.
        nameUnixByFile.set("stray.mp4", base + 60 + 600);
        expect(resolve("stray.mp4")).toBe(8);
    });

    it("a clip too far from every run (stale offset) gets null, not an inherited guess", () => {
        // 3 days from either session - past OFFSET_INHERIT_MAX_GAP_SEC; drift
        // makes any inherited value worse than per-file self-calibration.
        nameUnixByFile.set("far.mp4", base + 3 * DAY);
        expect(resolve("far.mp4")).toBeNull();
    });

    it("a file with no parseable name time resolves to null", () => {
        expect(resolve("unknown.mp4")).toBeNull();
    });
});

// Shape of a reported Mangoal card (dates synthetic): mvhd names the clip's end
// in local time, the filename its start, and the camera sits in UTC-5. The
// firmware writes GPS as UTC+8 time of day on the UTC date.
describe("rederiveStartUtcForCandidates: CarDV card with a finalize-stamped mvhd", () => {
    const ZONE_SEC = -5 * 3600;
    const DAY_SEC = 86_400;
    type GpsClock = "none" | "utc" | "utc8-on-utc-date";

    function nameNaive(candidate: VideoCandidate): number {
        return classifyFilenameTime(candidate)!.getTime() / 1000;
    }

    function clip(stamp: string, gps: GpsClock, durationSec = 180): VideoCandidate {
        const name = `DVR${stamp}_000001_F.MP4`;
        const relativePath = `CARDV/MOVIE_F/${name}`;
        const vendorFile = { file: new File([], name), relativePath };
        const startNaive = classifyFilenameTime(vendorFile)!.getTime() / 1000;
        const trueStart = startNaive - ZONE_SEC;
        const gpsTime = (utc: number): number =>
            gps === "utc" ? utc : Math.floor(utc / DAY_SEC) * DAY_SEC + ((utc + 8 * 3600) % DAY_SEC);
        const candidate = makeCandidate({
            name,
            relativePath,
            startUtc: 0,
            durationSec,
            channel: "front",
            fingerprint: cameraFingerprint(vendorFile),
            recordingMode: "normal",
            records:
                gps === "none"
                    ? []
                    : Array.from({ length: durationSec - 1 }, (_, i) => makeRecord(gpsTime(trueStart + 1 + i))),
        });
        candidate.createdUtc = new Date((startNaive + durationSec) * 1000);
        return candidate;
    }

    it("starts a GPS-less cold-start clip at its own start, not at its mvhd stamp", () => {
        const clips = [
            clip("20260115092833", "none"),
            clip("20260115093133", "utc"),
            clip("20260115093433", "utc"),
            clip("20260115094033", "none", 81),
        ];
        rederiveStartUtcForCandidates(clips, classifyFilenameTime);
        expect(clips.map((c) => c.startUtc - nameNaive(c))).toEqual([18_000, 18_000, 18_000, 18_000]);
        expect(clips.map((c) => c.startSource)).toEqual(["mp4", "mp4", "mp4", "mp4"]);
        expect(groupTrips(clips.slice(0, 3)), "the cold-start clip stays in its drive").toHaveLength(1);
    });

    it("moves a clip's GPS date back a day when the firmware zone passes midnight without it", () => {
        // Clips before 11:00 local stay on the GPS date; later ones wrap past
        // midnight in UTC+8 and read a day low, which is the majority here.
        const morning = clip("20260115104741", "utc8-on-utc-date");
        const clips = [
            morning,
            clip("20260115110237", "utc8-on-utc-date"),
            clip("20260115110537", "utc8-on-utc-date"),
            clip("20260115160808", "utc8-on-utc-date"),
        ];
        rederiveStartUtcForCandidates(clips, classifyFilenameTime);
        const offsets = clips.map((c) => c.startUtc - nameNaive(c));
        expect(new Set(offsets).size, "one camera clock across the midnight jump").toBe(1);
        expect(morning.records.every((record) => record.gpsDateSlipAppliedSec === DAY_SEC)).toBe(true);
        expect(displayClockDate(morning.startUtc, morning.cameraTzSec).toISOString()).toBe("2026-01-15T10:47:41.000Z");

        rederiveStartUtcForCandidates(clips, classifyFilenameTime);
        expect(
            clips.map((c) => c.startUtc - nameNaive(c)),
            "a repeated sweep moves nothing",
        ).toEqual(offsets);
        expect(morning.records[0]!.gpsDateSlipAppliedSec).toBe(DAY_SEC);
    });

    // 11:00 local is 16:00 UTC, where UTC+8 passes midnight on the old date;
    // 19:00 local is 00:00 UTC, where the date catches up. The middle clip of
    // each run records across that moment.
    it.each([
        ["the morning wrap past the firmware's midnight", ["20260115105500", "20260115105800", "20260115110100"]],
        ["the evening catch-up of the UTC date", ["20260115185600", "20260115185900", "20260115190200"]],
    ])("corrects both sides of %s inside one clip", (_label, stamps) => {
        const clips = stamps.map((stamp) => clip(stamp, "utc8-on-utc-date"));
        rederiveStartUtcForCandidates(clips, classifyFilenameTime);
        const crossingClip = clips[1]!;
        const recordSpanSec =
            crossingClip.records[crossingClip.records.length - 1]!.unixSeconds - crossingClip.records[0]!.unixSeconds;
        expect(recordSpanSec, "the crossing clip's track stays inside its footage").toBe(178);
        expect(new Set(clips.map((c) => c.startUtc - nameNaive(c))).size, "one camera clock").toBe(1);
        expect(groupTrips(clips)).toHaveLength(1);
    });

    // The GPS log hands each clip's records over sorted by raw time
    // (parser.ts), so a clip recorded across the morning wrap lists its end
    // first; a rebuilt log sorts the corrected times instead.
    it("lands on one camera clock whichever order the GPS log hands the records over in", () => {
        const stamps = ["20260115105500", "20260115105800", "20260115110100"];
        const recordingOrder = stamps.map((stamp) => clip(stamp, "utc8-on-utc-date"));
        rederiveStartUtcForCandidates(recordingOrder, classifyFilenameTime);

        const logOrder = stamps.map((stamp) => clip(stamp, "utc8-on-utc-date"));
        for (const candidate of logOrder) candidate.records.sort((a, b) => a.unixSeconds - b.unixSeconds);
        rederiveStartUtcForCandidates(logOrder, classifyFilenameTime);
        expect(logOrder.map((c) => c.startUtc)).toEqual(recordingOrder.map((c) => c.startUtc));
        expect(logOrder.map((c) => c.cameraTzSec)).toEqual(recordingOrder.map((c) => c.cameraTzSec));
        const crossingTimes = logOrder[1]!.records.map((record) => record.unixSeconds);
        expect(crossingTimes, "the crossing clip's records in time order").toEqual(
            [...crossingTimes].sort((a, b) => a - b),
        );
        expect(crossingTimes.at(-1)! - crossingTimes[0]!, "the crossing clip's track stays inside its footage").toBe(
            178,
        );

        rederiveStartUtcForCandidates(logOrder, classifyFilenameTime);
        expect(
            logOrder.map((c) => c.startUtc),
            "a sweep over records in corrected order",
        ).toEqual(recordingOrder.map((c) => c.startUtc));
    });

    it("keeps the GPS of a clip whose container ties its first frame to UTC", () => {
        // The third clip's name reads a day late; its container and GPS agree.
        const clips = [clip("20260115110237", "utc"), clip("20260115110537", "utc"), clip("20260116110837", "utc")];
        for (const record of clips[2]!.records) record.unixSeconds -= DAY_SEC;
        for (const [index, candidate] of clips.entries()) {
            candidate.embeddedStartUtcHint = nameNaive(candidate) - ZONE_SEC - (index === 2 ? DAY_SEC : 0);
        }
        rederiveStartUtcForCandidates(clips, classifyFilenameTime);
        const misnamed = clips[2]!;
        expect(misnamed.records.some((record) => record.gpsDateSlipAppliedSec !== undefined)).toBe(false);
        expect(misnamed.records[0]!.unixSeconds - misnamed.startUtc, "the track starts with its footage").toBe(1);
    });

    it("lands on the single-pass result when GPS clips arrive in stages", () => {
        const stamps = ["20260115105400", "20260115105700", "20260115110300", "20260115140000", "20260115140300"];
        const oneShot = stamps.map((stamp) => clip(stamp, "utc8-on-utc-date"));
        rederiveStartUtcForCandidates(oneShot, classifyFilenameTime);

        const staged = stamps.map((stamp) => clip(stamp, "utc8-on-utc-date"));
        rederiveStartUtcForCandidates(staged.slice(0, 3), classifyFilenameTime);
        rederiveStartUtcForCandidates(staged.slice(3), classifyFilenameTime);
        rederiveStartUtcForCandidates(staged, classifyFilenameTime);

        expect(staged.map((c) => c.startUtc)).toEqual(oneShot.map((c) => c.startUtc));
        expect(staged.map((c) => c.cameraTzSec)).toEqual(oneShot.map((c) => c.cameraTzSec));
        expect(staged.map((c) => c.records[0]!.unixSeconds)).toEqual(oneShot.map((c) => c.records[0]!.unixSeconds));
    });

    it("keeps a GPS clock that is off by other than a whole day", () => {
        const clips = [clip("20260115110237", "utc"), clip("20260115110537", "utc"), clip("20260115110837", "utc")];
        for (const record of clips[0]!.records) record.unixSeconds += DAY_SEC - 2 * 3600;
        rederiveStartUtcForCandidates(clips, classifyFilenameTime);
        expect(clips[0]!.records.some((record) => record.gpsDateSlipAppliedSec !== undefined)).toBe(false);
    });
});

describe("rederiveStartUtcForCandidates: isolated GPS-bearing clips", () => {
    const base = Date.UTC(2026, 5, 11, 20, 0, 0) / 1000;

    function clip(name: string, firstGpsUnix: number): VideoCandidate {
        return makeCandidate({
            name,
            startUtc: 0,
            durationSec: 60,
            channel: "front",
            fingerprint: "ligogps-trailer-ts|camera",
            records: [makeRecord(firstGpsUnix), makeRecord(firstGpsUnix + 59)],
        });
    }

    it.each(["chronological", "reversed"])(
        "keeps an isolated clip anchored when another recording run is added in %s order",
        (order) => {
            const isolated = clip("20260611_200000F.ts", base + 11);
            rederiveStartUtcForCandidates([isolated], classifyFilenameTime);
            expect(isolated.startUtc, "the full GPS window anchors the isolated clip").toBe(base + 11);

            // The camera clock can resync between recording sessions. Another
            // session's warm-GPS offset cannot replace this clip's own evidence.
            const later = [clip("20260611_210000F.ts", base + 3600), clip("20260611_210100F.ts", base + 3660)];
            const candidates = [isolated, ...later];
            if (order === "reversed") candidates.reverse();
            rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
            expect(isolated.startUtc, "unrelated recordings preserve the isolated clip's clock").toBe(base + 11);
            expect(later[0]!.startUtc, "the later run keeps its own clock").toBe(base + 3600);
            expect(later[1]!.startUtc, "the later run remains continuous").toBe(base + 3660);

            rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
            expect(isolated.startUtc, "repeated clock refinement is stable").toBe(base + 11);
        },
    );
});

describe("rederiveStartUtcForCandidates: changing filename clocks within a run", () => {
    function pair(namePrefix: string, firstGpsUnix: number, lastGpsUnix: number): VideoCandidate[] {
        return (
            [
                ["F", "front"],
                ["R", "rear"],
            ] as const
        ).map(([suffix, channel]) =>
            makeCandidate({
                name: `${namePrefix}${suffix}.ts`,
                startUtc: 0,
                durationSec: 60.08,
                channel,
                fingerprint: "ligogps-trailer-ts|camera",
                records: [makeRecord(firstGpsUnix), makeRecord(lastGpsUnix)],
            }),
        );
    }

    it("preserves a paired clip's GPS clock and playback position when an earlier pair is added", () => {
        const base = Date.UTC(2026, 5, 11, 21, 10, 0) / 1000;
        const later = pair("20260611_211201", base + 131, base + 190);
        rederiveStartUtcForCandidates(later, classifyFilenameTime);
        const isolatedStart = later[0]!.startUtc;
        expect(isolatedStart, "the later pair's own GPS window anchors its start").toBe(base + 131);

        // These names still chain as one run, but the filename clock differs
        // from GPS by three seconds in the first pair and ten in the second.
        const earlier = pair("20260611_211011", base + 14, base + 70);
        rederiveStartUtcForCandidates([...earlier, ...later], classifyFilenameTime);
        for (const candidate of later) {
            expect(candidate.startUtc, `${candidate.channel} retains its own GPS anchor`).toBe(isolatedStart);
        }

        const trips = groupTrips([...earlier, ...later], 300);
        expect(trips, "both channel pairs remain in one trip").toHaveLength(1);
        const trip = trips[0]!;
        expect(trip.frames, "front and rear share each playback frame").toHaveLength(2);
        const segment = trip.timeline.segments[1]!;
        expect(
            contentToWallUtc(trip.timeline, segment.contentStart + 25),
            "playback uses the clip's own clock",
        ).toBeCloseTo(isolatedStart + 25, 6);
    });
});

// ITEM 3 (audit trips.ts:1053): snappedMedianTz must not average the two middle
// values on an even-count bucket. A camera clock change mid-dump (DST on
// local-as-UTC firmware shifts deltas by exactly 3600s) with an even split lands
// the average tz+1800 - a value belonging to NEITHER cluster - which survives the
// 15-min snap and throws every no-GPS sibling channel 30 min off its GPS front.
// snappedMedianTz is internal, so it is exercised through estimateTzByFingerprint,
// which feeds it the (mvhdNaive - firstGps) deltas.
describe("estimateTzByFingerprint: snappedMedianTz lower-median + outlier guard (A5 sibling)", () => {
    const noName = (): Date | null => null;
    // mvhd-source samples with exact (mvhdNaive - firstGps) = delta.
    function mvhdSamples(fingerprint: string, firstGps: number, deltas: number[]): TzSample[] {
        return deltas.map((d, i) => ({
            file: makeVendorFile(`${fingerprint}-${i}.mp4`),
            fingerprint,
            firstGpsUnix: firstGps,
            mvhdNaiveUnix: firstGps + d,
            durationSec: null,
            lastGpsUnix: null,
        }));
    }

    const F = 1_700_000_000;
    const tz = 18_000; // +5h, a 900-grid multiple

    it("even-count bimodal (clock change mid-dump) picks a real cluster, not the tz+1800 average", () => {
        // [tz, tz, tz+3600, tz+3600]: the old midpoint average = tz+1800 = 19800,
        // which survives the snap. The lower median picks the observed tz.
        const est = estimateTzByFingerprint(mvhdSamples("fp", F, [tz, tz, tz + 3600, tz + 3600]), noName);
        expect(est.get("fp")!.mvhdTzSec).toBe(tz);
    });

    it("odd-count median is unchanged", () => {
        const est = estimateTzByFingerprint(mvhdSamples("fp", F, [tz, tz + 900, tz + 1800]), noName);
        expect(est.get("fp")!.mvhdTzSec).toBe(tz + 900);
    });

    it("singleton delta snaps to itself", () => {
        // 18050 -> nearest 900 grid = 18000.
        const est = estimateTzByFingerprint(mvhdSamples("fp", F, [tz + 50]), noName);
        expect(est.get("fp")!.mvhdTzSec).toBe(tz);
    });

    it("a wild outlier is dropped, not folded into the estimate", () => {
        // Three good deltas at tz plus one corrupt 10h-off row. The lower median
        // is already robust here; the >1h outlier drop mirrors the precise-offset
        // guard so a mean-based regression would be caught.
        const est = estimateTzByFingerprint(mvhdSamples("fp", F, [tz, tz, tz, tz + 36_000]), noName);
        expect(est.get("fp")!.mvhdTzSec).toBe(tz);
    });

    it("reads the mvhd stamp from where each clip's track fits", () => {
        // 180 s clips with a fix 2 s in, through 2 s before the end.
        const stampSamples = (fingerprint: string, finalize: boolean): TzSample[] =>
            [0, 1, 2].map((i) => {
                const start = F + i * 180;
                return {
                    file: makeVendorFile(`${fingerprint}-${i}.mp4`),
                    fingerprint,
                    firstGpsUnix: start + 2,
                    mvhdNaiveUnix: start + tz + (finalize ? 180 : 0),
                    durationSec: 180,
                    lastGpsUnix: start + 178,
                };
            });
        const est = estimateTzByFingerprint([...stampSamples("end", true), ...stampSamples("begin", false)], noName);
        expect(est.get("end")).toEqual({ filenameTzSec: null, mvhdTzSec: tz, mvhdStamp: "finalize" });
        expect(est.get("begin")).toEqual({ filenameTzSec: null, mvhdTzSec: tz, mvhdStamp: "start" });
        expect(estimateTzByFingerprint(mvhdSamples("fp", F, [tz]), noName).get("fp")!.mvhdStamp).toBeNull();
    });

    it("a fingerprint with no usable delta yields no entry (null median filtered out)", () => {
        const est = estimateTzByFingerprint(
            [
                {
                    file: makeVendorFile("x.mp4"),
                    fingerprint: "fp",
                    firstGpsUnix: F,
                    mvhdNaiveUnix: null,
                    durationSec: null,
                    lastGpsUnix: null,
                },
            ],
            noName,
        );
        expect(est.has("fp")).toBe(false);
    });
});

// Cold-start records: valid position, GPS clock not yet synced (timeUnsynced).
function makeUnsynced(lat = 0, lon = 0): GpsRecord {
    return { ...makeRecord(-1, lat, lon), timeUnsynced: true };
}

describe("deriveStartUtc: cold-start (timeUnsynced) records", () => {
    // The bug this guards: a 70mai file whose every GPS row was written before
    // the clock synced (all unixSeconds ~ -1). Trusting record[0] threw the
    // file onto 1970. firstSyncedRecord returns null, so we fall through to the
    // filename clock instead.
    it("all-unsynced file is not anchored to 1970 - falls through to filename", () => {
        const filenameLocal = () => new Date(Date.UTC(2026, 0, 1, 12, 0, 0));
        const result = deriveStartUtc({
            file: makeVendorFile("NO20260101-120000F.mp4"),
            fingerprint: "fp:70mai",
            createdUtc: null,
            durationSec: 60,
            records: [makeUnsynced(50.1, 30.1), makeUnsynced(50.2, 30.1)],
            fingerprintTz: null,
            parseFilenameLocalTime: filenameLocal,
            preciseFilenameOffsetSec: null,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result.source).toBe("name");
        expect(result.startUtc).toBeGreaterThan(1_600_000_000); // 2020+, not -1/epoch
    });

    it("mixed file: cold-start prefix ignored, synced record drives the start", () => {
        const startReal = 1_780_000_000;
        const records = [makeUnsynced(50.1, 30.1), makeRecord(startReal + 5), makeRecord(startReal + 30)];
        const result = deriveStartUtc({
            file: makeVendorFile("a.mp4"),
            fingerprint: "fp:70mai",
            createdUtc: new Date(startReal * 1000),
            durationSec: 60,
            records,
            fingerprintTz: { filenameTzSec: 0, mvhdTzSec: 0, mvhdStamp: null },
            parseFilenameLocalTime: noFilenameTime,
            preciseFilenameOffsetSec: null,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        });
        expect(result.source).toBe("mp4");
        expect(result.startUtc).toBe(startReal); // not -1
    });
});

describe("reanchorUnsyncedTimes", () => {
    it("pure cold-start file: spreads records evenly across [start, start+duration)", () => {
        const recs = [makeUnsynced(50.1, 30.1), makeUnsynced(50.2, 30.1), makeUnsynced(50.3, 30.1)];
        reanchorUnsyncedTimes(recs, 1000, 60);
        // (k + 0.5) * 60 / 3 + 1000
        expect(recs.map((r) => r.unixSeconds)).toEqual([1010, 1030, 1050]);
        // Flag stays set so a later derive/TZ pass keeps ignoring them.
        for (const r of recs) expect(r.timeUnsynced).toBe(true);
        expect(recs.map((r) => r.unsyncedTimePlacement)).toEqual(["spread", "spread", "spread"]);
    });

    it("mixed file: unsynced placed strictly before the first synced record", () => {
        const recs = [makeUnsynced(50.1, 30.1), makeUnsynced(50.2, 30.1), makeRecord(2000)];
        reanchorUnsyncedTimes(recs, 1000, 60);
        // window [1000, 2000), 2 points -> 1250, 1750; synced row untouched.
        expect(recs[0]!.unixSeconds).toBe(1250);
        expect(recs[1]!.unixSeconds).toBe(1750);
        expect(recs[2]!.unixSeconds).toBe(2000);
        expect(recs[1]!.unixSeconds).toBeLessThan(recs[2]!.unixSeconds);
    });

    it("no unsynced records: no-op", () => {
        const recs = [makeRecord(2000), makeRecord(2001)];
        reanchorUnsyncedTimes(recs, 1000, 60);
        expect(recs.map((r) => r.unixSeconds)).toEqual([2000, 2001]);
    });

    it("idempotent: re-running with the same start reproduces the same times", () => {
        const recs = [makeUnsynced(50.1), makeUnsynced(50.2)];
        reanchorUnsyncedTimes(recs, 1000, 60);
        const once = recs.map((r) => r.unixSeconds);
        reanchorUnsyncedTimes(recs, 1000, 60);
        expect(recs.map((r) => r.unixSeconds)).toEqual(once);
    });

    it("zero/invalid duration falls back to a 1s window - monotonic, finite", () => {
        const recs = [makeUnsynced(50.1), makeUnsynced(50.2)];
        reanchorUnsyncedTimes(recs, 1000, 0);
        expect(recs[0]!.unixSeconds).toBeCloseTo(1000.25, 6);
        expect(recs[1]!.unixSeconds).toBeCloseTo(1000.75, 6);
    });

    // relStartSeconds path (70mai Pro `GPS ` box): a trustworthy per-record
    // offset places each fix at startUtc+offset instead of evenly by index.
    const withOffset = (off: number, lat = 50.1): GpsRecord => ({ ...makeUnsynced(lat), relStartSeconds: off });

    it("relStartSeconds present: places each fix at startUtc+offset, not evenly", () => {
        // Cold start dropped the first 10 s of no-fix rows, so the survivors
        // carry offsets 10,11,12 - they must sit at the START of the window, not
        // be smeared across it the way even spacing (1010/1030/1050) would.
        const recs = [withOffset(10), withOffset(11), withOffset(12)];
        reanchorUnsyncedTimes(recs, 1000, 60);
        expect(recs.map((r) => r.unixSeconds)).toEqual([1010, 1011, 1012]);
        for (const r of recs) expect(r.timeUnsynced).toBe(true); // flag stays set
        expect(recs.map((r) => r.unsyncedTimePlacement)).toEqual(["offset", "offset", "offset"]);
    });

    it("relStartSeconds overshooting the window clamps below windowEnd, stays sorted", () => {
        const recs = [withOffset(0), withOffset(30), withOffset(1000)];
        reanchorUnsyncedTimes(recs, 1000, 60); // windowEnd 1060, epsilon min(0.5, 0.06)
        expect(recs[0]!.unixSeconds).toBe(1000);
        expect(recs[1]!.unixSeconds).toBe(1030);
        expect(recs[2]!.unixSeconds).toBeCloseTo(1059.94, 6);
        expect(recs[1]!.unixSeconds).toBeLessThan(recs[2]!.unixSeconds);
        // The pinned fix no longer sits at its offset, so it is not marked as one.
        expect(recs.map((r) => r.unsyncedTimePlacement)).toEqual(["offset", "offset", "clamped"]);
    });

    it("falls back to even spacing if any unsynced record lacks an offset", () => {
        // Mixed offsets -> not all present -> even spacing (no partial offset).
        const recs = [withOffset(5), makeUnsynced(50.2)];
        reanchorUnsyncedTimes(recs, 1000, 60);
        expect(recs.map((r) => r.unixSeconds)).toEqual([1015, 1045]);
        // The record with an offset was spread too, and says so.
        expect(recs.map((r) => r.unsyncedTimePlacement)).toEqual(["spread", "spread"]);
    });

    it("rewrites the placement when a later run spreads records it placed by offset", () => {
        // Records are shared and re-anchored on every regroup; a stale "offset"
        // mark on a spread record would let the teleport filter judge fake spacing.
        const recs = [withOffset(5), withOffset(6)];
        reanchorUnsyncedTimes(recs, 1000, 60);
        expect(
            recs.map((r) => r.unsyncedTimePlacement),
            "first run",
        ).toEqual(["offset", "offset"]);
        recs.push(makeUnsynced(50.3));
        reanchorUnsyncedTimes(recs, 1000, 60);
        expect(
            recs.map((r) => r.unsyncedTimePlacement),
            "after an offset-less record joins",
        ).toEqual(["spread", "spread", "spread"]);
    });
});

describe("finalizeTrip: teleport outlier filter", () => {
    // The shared dropTeleportOutliers pass (unit-tested in parser.test.ts)
    // must run inside the trip funnel: after the cross-channel merge+sort,
    // before distance/event computation. This asserts the wiring, not the
    // algorithm.
    function gps(unixSeconds: number, lat: number, lon: number): GpsRecord {
        return {
            unixSeconds,
            active: true,
            lat,
            lon,
            bearingDeg: 0,
            speedMs: 11,
            accelXg: 0,
            accelYg: 0,
            accelZg: 0,
            mp4Filename: "a.mp4",
        };
    }

    it("filters a teleport spike out of trip.records and the distance", () => {
        // 1 Hz track with a single ~5.5 km spike that returns to the track.
        const records = [
            gps(1000, 50.0, 30.0),
            gps(1001, 50.0001, 30.0),
            gps(1002, 50.05, 30.0), // spike
            gps(1003, 50.0003, 30.0),
            gps(1004, 50.0004, 30.0),
        ];
        const trip = groupTrips([makeCandidate({ name: "a.mp4", startUtc: 1000, records })])[0]!;

        expect(trip.records).toHaveLength(4);
        expect(trip.records.some((r) => r.lat > 50.01)).toBe(false);
        // Without the filter the spike adds ~11 km (out and back); the
        // filtered distance is the ~44 m of actual driving.
        expect(trip.distanceKm).toBeLessThan(0.1);
        // Event positions index into the FILTERED trip.records - they must
        // all stay resolvable.
        for (const ev of trip.events) {
            expect(trip.records[ev.recordIndex]).toBeDefined();
        }
    });

    it("leaves a clean track untouched", () => {
        const records = [gps(1000, 50.0, 30.0), gps(1001, 50.0001, 30.0), gps(1002, 50.0002, 30.0)];
        const trip = groupTrips([makeCandidate({ name: "a.mp4", startUtc: 1000, records })])[0]!;
        expect(trip.records).toHaveLength(3);
    });
});

describe("finalizeTrip: source track continuity", () => {
    function record(name: string, seconds: number, trackSegment = 0): GpsRecord {
        return {
            ...makeRecord(1000 + seconds, 50 + seconds * 0.0001, 30),
            mp4Filename: name,
            speedMs: 11,
            speedSource: "estimated",
            trackSegment,
        };
    }

    function candidate(
        name: string,
        channel: Channel,
        records: GpsRecord[],
        startSeconds = 0,
        durationSec = 4,
    ): VideoCandidate {
        return makeCandidate({
            name,
            channel,
            startUtc: 1000 + startSeconds,
            durationSec,
            sequence: startSeconds / 2 + 1,
            records,
        });
    }

    it.each(["GPX", "SEI"])("joins consecutive %s clips without a false telemetry gap", (format) => {
        const first = [0, 1].map((seconds) => record("first.mp4", seconds));
        const second = [2, 3].map((seconds) => record("second.mp4", seconds));
        if (format === "SEI") {
            for (const [records, start] of [
                [first, 0],
                [second, 2],
            ] as const) {
                for (const value of records) {
                    value.timeUnsynced = true;
                    value.relStartSeconds = value.unixSeconds - 1000 - start;
                }
            }
        }
        const trips = groupTrips([
            candidate("first.mp4", "front", first, 0, 2),
            candidate("second.mp4", "front", second, 2, 2),
        ]);
        expect(trips).toHaveLength(1);
        const trip = trips[0]!;
        expect(trip.distanceKm, "distance includes the interval across the file boundary").toBeCloseTo(
            haversineKm(50, 30, 50.0003, 30),
            8,
        );
        expect(interpolatePosition(trip.records, 1001.5), "position remains available across files").toMatchObject({
            lat: expect.closeTo(50.00015, 8),
            speedMs: 11,
            speedSource: "estimated",
        });
    });

    it("keeps one continuous trajectory when concurrent channels sample at different times", () => {
        const trip = groupTrips([
            candidate(
                "front.mp4",
                "front",
                [0, 1, 2].map((seconds) => record("front.mp4", seconds)),
            ),
            candidate(
                "rear.mp4",
                "rear",
                [0.5, 1.5, 2.5].map((seconds) => record("rear.mp4", seconds)),
            ),
        ])[0]!;
        expect(trip.distanceKm, "interleaved owners retain the traveled distance").toBeCloseTo(
            haversineKm(50, 30, 50.00025, 30),
            8,
        );
        expect(interpolatePosition(trip.records, 1000.75), "interleaved owners retain interpolation").toMatchObject({
            lat: expect.closeTo(50.000075, 8),
            speedMs: 11,
            speedSource: "estimated",
        });
    });

    it("deduplicates concurrent positions when a channel dropout changes its local segment numbers", () => {
        const front = [0, 1, 2, 3].map((seconds) => record("front.mp4", seconds));
        const rear = [record("rear.mp4", 0), record("rear.mp4", 2, 1), record("rear.mp4", 3, 1)];
        rear[1]!.accelXg = 1.2;
        const trip = groupTrips([candidate("front.mp4", "front", front), candidate("rear.mp4", "rear", rear)])[0]!;
        expect(trip.records, "segment numbers belong to their source, not the cross-channel dedup key").toHaveLength(4);
        expect(trip.records.find((value) => value.unixSeconds === 1002)?.accelXg).toBe(1.2);
        expect(trip.distanceKm).toBeCloseTo(haversineKm(50, 30, 50.0003, 30), 8);
        expect(interpolatePosition(trip.records, 1002.5)).toMatchObject({
            lat: expect.closeTo(50.00025, 8),
            speedSource: "estimated",
        });
    });

    it("preserves an explicit segment break inside a single source file", () => {
        const records = [
            record("track.mp4", 0),
            record("track.mp4", 1),
            record("track.mp4", 2, 1),
            record("track.mp4", 3, 1),
        ];
        const trip = groupTrips([candidate("track.mp4", "front", records)])[0]!;
        expect(interpolatePosition(trip.records, 1001.5), "a source break remains uninterpolated").toBeNull();
        expect(trip.distanceKm, "distance excludes the interval across the source break").toBeCloseTo(
            haversineKm(50, 30, 50.0001, 30) + haversineKm(50.0002, 30, 50.0003, 30),
            8,
        );
        expect(interpolatePosition(trip.records, 1002.5)).toMatchObject({ speedSource: "estimated" });
    });

    it("still removes an isolated teleport when speed estimation splits its source segment", () => {
        const records = [
            record("track.mp4", 0),
            record("track.mp4", 1),
            { ...record("track.mp4", 2, 1), lat: 50.09 },
            record("track.mp4", 3, 2),
            record("track.mp4", 4, 2),
        ];
        const trip = groupTrips([candidate("track.mp4", "front", records, 0, 5)])[0]!;
        expect(trip.records.map((value) => value.unixSeconds)).toEqual([1000, 1001, 1003, 1004]);
    });

    it("follows an attached track across the camera's rows without a fix in the same video", () => {
        const cameraRows = [0, 1, 2, 3, 4, 5, 6].map((seconds) => ({
            ...makeRecord(1000 + seconds),
            mp4Filename: "track.mp4",
            speedMs: 7,
        }));
        const track = [0.5, 3.5, 6.5].map((seconds) => ({
            ...record("track.mp4", seconds),
            externalTrack: true,
            externalTrackKey: "route.gpx",
        }));
        const records = [...cameraRows, ...track].sort((a, b) => a.unixSeconds - b.unixSeconds);
        const trip = groupTrips([candidate("track.mp4", "front", records, 0, 7)])[0]!;

        expect(
            interpolatePosition(trip.records, 1002),
            "the marker stays on the track between its points",
        ).toMatchObject({ lat: expect.closeTo(50.0002, 8) });
        expect(trip.distanceKm, "distance follows the whole track").toBeCloseTo(
            haversineKm(50.00005, 30, 50.00065, 30),
            8,
        );
    });

    it("keeps parser-owned records unchanged when resolving continuity and regrouping", () => {
        const candidates = [
            candidate(
                "first.mp4",
                "front",
                [0, 1].map((seconds) => record("first.mp4", seconds)),
                0,
                2,
            ),
            candidate(
                "second.mp4",
                "front",
                [2, 3].map((seconds) => record("second.mp4", seconds)),
                2,
                2,
            ),
            candidate("rear.mp4", "rear", [record("rear.mp4", 0), record("rear.mp4", 1, 1)], 0, 2),
        ];
        const originalArrays = candidates.map((value) => value.records);
        const originalRecords = originalArrays.map((records) => [...records]);
        const snapshots = originalArrays.map((records) => records.map((value) => ({ ...value })));
        const first = groupTrips(candidates);
        const second = groupTrips(candidates);
        expect(
            second.map((trip) => trip.records),
            "regrouping is deterministic",
        ).toEqual(first.map((trip) => trip.records));
        for (const [index, value] of candidates.entries()) {
            expect(value.records, "candidate retains its parser-owned array").toBe(originalArrays[index]);
            expect(value.records, "source fields remain unchanged").toEqual(snapshots[index]);
            for (const [recordIndex, sourceRecord] of value.records.entries()) {
                expect(sourceRecord, "candidate retains its parser-owned record").toBe(
                    originalRecords[index]![recordIndex],
                );
            }
        }
    });
});

describe("finalizeTrip: cross-channel accel transplant (per-channel IMU)", () => {
    // A multi-GPS-channel camera can carry its own IMU per channel. Two records
    // at the same time+position collapse in the cross-channel dedup; front wins
    // (CHANNEL_PRIORITY), so a rear/interior-only impact spike must be
    // transplanted onto the survivor or it is lost before detectEvents.
    const SAME_CAM = "cam-imu";

    it("deduplicates concurrent estimated tracks without breaking interpolation", () => {
        const candidate = (name: string, channel: Channel) =>
            makeCandidate({
                name,
                channel,
                startUtc: 1000,
                sequence: 1,
                fingerprint: SAME_CAM,
                records: [0, 1].map((i) => ({
                    ...makeRecord(1000 + i, 50 + i * 0.0001, 30),
                    mp4Filename: name,
                    speedMs: 11,
                    speedSource: "estimated",
                    trackSegment: 0,
                })),
            });
        const trip = groupTrips([candidate("f.mp4", "front"), candidate("r.mp4", "rear")])[0]!;
        expect(trip.records).toHaveLength(2);
        expect(interpolatePosition(trip.records, 1000.5)).toMatchObject({ speedSource: "estimated", speedMs: 11 });
    });

    it("keeps a rear-channel spike that collides with the front record's time+position", () => {
        const frontRec: GpsRecord = { ...makeRecord(1000, 50, 30), accelXg: 0.01, mp4Filename: "f.mp4" };
        const rearRec: GpsRecord = { ...makeRecord(1000, 50, 30), accelXg: 1.2, mp4Filename: "r.mp4" };
        const f = makeCandidate({
            name: "f.mp4",
            startUtc: 1000,
            channel: "front",
            sequence: 1,
            fingerprint: SAME_CAM,
            records: [frontRec],
        });
        const r = makeCandidate({
            name: "r.mp4",
            startUtc: 1000,
            channel: "rear",
            sequence: 1,
            fingerprint: SAME_CAM,
            records: [rearRec],
        });
        const trip = groupTrips([f, r])[0]!;
        // One survivor (front), carrying the rear's stronger accel triple.
        expect(trip.records).toHaveLength(1);
        expect(trip.records[0]!.accelXg).toBe(1.2);
        expect(trip.events.some((e) => e.kind === "brake")).toBe(true);
        // Clone, not in-place: the input candidate records are untouched.
        expect(frontRec.accelXg).toBe(0.01);
        expect(rearRec.accelXg).toBe(1.2);
    });
});

describe("finalizeTrip: unsynced GPS copies on sibling channels (novatek-ts F+R)", () => {
    // A camera that muxes one GPS stream into every channel hands the trip a
    // copy per channel, each with a placeholder clock anchored on its own file
    // start. Sibling filenames routinely differ by one second, so the copies
    // land a second apart and the interleaved track zigzags: a 31 km ride read
    // as 90 km. The frame plays the sibling video from the canonical start, so
    // its GPS copy must move onto the same axis and collapse in the dedup.
    const SAME_CAM = "cam-dual-gps";

    // Records as reanchorUnsyncedTimes leaves them: startUtc + relStartSeconds.
    // steps[i] is the position along a straight northbound line, 0.0001 deg each.
    function unsyncedCopy(name: string, startUtc: number, steps: number[]): GpsRecord[] {
        return steps.map((step, i) => ({
            ...makeRecord(startUtc + i, 50 + step * 0.0001, 30),
            mp4Filename: name,
            speedMs: 11,
            timeUnsynced: true,
            relStartSeconds: i,
            unsyncedTimePlacement: "offset",
        }));
    }

    function channelCandidate(
        name: string,
        channel: Channel,
        startUtc: number,
        records: GpsRecord[],
        sequence = 1,
    ): VideoCandidate {
        return makeCandidate({ name, channel, startUtc, durationSec: 60, sequence, fingerprint: SAME_CAM, records });
    }

    it.each([
        [1000, 1001],
        [1000, 999],
        [1700000000.125, 1700000001.25],
        [1700000000.1, 1700000001.2],
    ])("collapses a proven copy from %s / %s onto the frame axis", (frontStart, rearStart) => {
        const front = channelCandidate("f.ts", "front", frontStart, unsyncedCopy("f.ts", frontStart, [0, 1, 2, 3]));
        const rear = channelCandidate("r.ts", "rear", rearStart, unsyncedCopy("r.ts", rearStart, [0, 1, 2, 3]));
        const trips = groupTrips([front, rear]);
        expect(trips).toHaveLength(1);
        const trip = trips[0]!;
        expect(trip.frames).toHaveLength(1);
        expect(trip.records.map((r) => r.unixSeconds)).toEqual([0, 1, 2, 3].map((i) => frontStart + i));
        expect(trip.distanceKm, "one straight pass, no zigzag").toBeCloseTo(haversineKm(50, 30, 50.0003, 30), 8);
        // Clone, not in-place: the rear's parser-owned records keep their own anchor.
        expect(rear.records.map((r) => r.unixSeconds)).toEqual([0, 1, 2, 3].map((i) => rearStart + i));
        expect(groupTrips([rear, front])[0]!.records).toEqual(trip.records);
    });

    it("keeps the sibling clock when this frame lacks canonical GPS despite a preceding copy", () => {
        const front1 = channelCandidate("f1.ts", "front", 1000, unsyncedCopy("f1.ts", 1000, [0, 1]));
        const rear1 = channelCandidate("r1.ts", "rear", 1001, unsyncedCopy("r1.ts", 1001, [0, 1]));
        const front2 = channelCandidate("f2.ts", "front", 1060, [], 2);
        const rear2 = channelCandidate("r2.ts", "rear", 1061, unsyncedCopy("r2.ts", 1061, [2, 3]), 2);
        const trips = groupTrips([front1, rear1, front2, rear2]);
        expect(trips).toHaveLength(1);
        const trip = trips[0]!;
        expect(trip.frames).toHaveLength(2);
        expect(trip.records.map((r) => r.unixSeconds)).toEqual([1000, 1001, 1061, 1062]);
        expect(trip.distanceKm).toBeCloseTo(haversineKm(50, 30, 50.0003, 30), 8);
    });

    it.each([-1, 1])("preserves genuinely staggered samples with a %s second sibling offset", (offset) => {
        const front = channelCandidate("f.ts", "front", 1000, unsyncedCopy("f.ts", 1000, [1, 2, 3, 4]));
        const rear = channelCandidate(
            "r.ts",
            "rear",
            1000 + offset,
            unsyncedCopy(
                "r.ts",
                1000 + offset,
                [1, 2, 3, 4].map((step) => step + offset),
            ),
        );
        const trip = groupTrips([front, rear])[0]!;
        const start = Math.min(1000, 1000 + offset);
        expect(trip.records.map((record) => record.unixSeconds)).toEqual([0, 1, 2, 3, 4].map((i) => start + i));
        expect(trip.records.map((record) => record.lat)).toEqual(
            [0, 1, 2, 3, 4].map((i) => 50 + (start - 999 + i) * 0.0001),
        );
        expect(trip.distanceKm).toBeCloseTo(haversineKm(trip.records[0]!.lat, 30, trip.records.at(-1)!.lat, 30), 8);
    });

    it.each(["position", "speed", "bearing", "time", "missing fix", "extra fix"])(
        "keeps source clocks when a potential copy has a different %s",
        (difference) => {
            const front = channelCandidate("f.ts", "front", 1000, unsyncedCopy("f.ts", 1000, [0, 1, 2]));
            const rearRecords = unsyncedCopy("r.ts", 1001, [0, 1, 2]);
            if (difference === "position") rearRecords[2]!.lat += 0.0001;
            if (difference === "speed") rearRecords[2]!.speedMs += 1;
            if (difference === "bearing") rearRecords[2]!.bearingDeg += 1;
            if (difference === "time") rearRecords[2]!.unixSeconds += 0.01;
            if (difference === "missing fix") rearRecords.splice(1, 1);
            if (difference === "extra fix") rearRecords.push(unsyncedCopy("r.ts", 1004, [3])[0]!);
            const rear = channelCandidate("r.ts", "rear", 1001, rearRecords);
            const trip = groupTrips([front, rear])[0]!;
            expect(trip.records.filter((record) => record.mp4Filename === "r.ts")).toEqual(rearRecords);
        },
    );

    it("does not use stationary fixes to move a channel-local impact", () => {
        const front = channelCandidate("f.ts", "front", 1000, unsyncedCopy("f.ts", 1000, [0, 0, 0]));
        const rearRecords = unsyncedCopy("r.ts", 1001, [0, 0, 0]);
        rearRecords[0]!.accelXg = 1.2;
        const rear = channelCandidate("r.ts", "rear", 1001, rearRecords);
        const trip = groupTrips([front, rear])[0]!;
        expect(trip.records.find((record) => record.accelXg === 1.2)!.unixSeconds).toBe(1001);
        expect(trip.records.map((record) => record.unixSeconds)).toEqual([1000, 1001, 1002, 1003]);
    });

    it("transplants channel-local acceleration from a proven moving copy without mutating its source", () => {
        const front = channelCandidate("f.ts", "front", 1000, unsyncedCopy("f.ts", 1000, [0, 1, 2]));
        const rearRecords = unsyncedCopy("r.ts", 1001, [0, 1, 2]);
        rearRecords[0]!.accelXg = 1.2;
        const rear = channelCandidate("r.ts", "rear", 1001, rearRecords);
        const trip = groupTrips([front, rear])[0]!;
        expect(trip.records).toHaveLength(3);
        expect(trip.records[0]).toMatchObject({ unixSeconds: 1000, mp4Filename: "f.ts", accelXg: 1.2 });
        expect(front.records[0]!.accelXg).toBe(0);
        expect(rear.records[0]!.unixSeconds).toBe(1001);
    });

    it("preserves file clocks in playback intervals even when their relative GPS sequences agree", () => {
        const front = channelCandidate("f.ts", "front", 1000, unsyncedCopy("f.ts", 1000, [0, 1, 2]));
        const rear = channelCandidate("r.ts", "rear", 1001, unsyncedCopy("r.ts", 1001, [0, 1, 2]));
        rear.durationSec = 90;
        const trip = groupTrips([front, rear])[0]!;
        expect(trip.frames.length).toBeGreaterThan(1);
        expect(trip.frames.every((frame) => frame.mediaOffsetSec !== undefined)).toBe(true);
        expect(trip.records.filter((record) => record.mp4Filename === "r.ts")).toEqual(rear.records);
    });

    it("leaves satellite-synced sibling records on their own clock", () => {
        const synced = (name: string, startUtc: number): GpsRecord[] =>
            [0, 1].map((i) => ({ ...makeRecord(startUtc + i, 50 + i * 0.0001, 30), mp4Filename: name, speedMs: 11 }));
        const front = channelCandidate("f.ts", "front", 1000, synced("f.ts", 1000));
        const rear = channelCandidate("r.ts", "rear", 1001, synced("r.ts", 1001));
        const trip = groupTrips([front, rear])[0]!;
        expect(trip.records.map((r) => r.unixSeconds)).toEqual([1000, 1001, 1001, 1002]);
    });

    it("does not shift a copy whose clock synced mid-file", () => {
        const front = channelCandidate("f.ts", "front", 1000, unsyncedCopy("f.ts", 1000, [0, 1]));
        const rearRecords = unsyncedCopy("r.ts", 1001, [0, 1]);
        rearRecords.push({ ...makeRecord(1003, 50.0002, 30), mp4Filename: "r.ts", speedMs: 11 });
        const rear = channelCandidate("r.ts", "rear", 1001, rearRecords);
        const trip = groupTrips([front, rear])[0]!;
        expect(trip.records.map((r) => r.unixSeconds)).toEqual([1000, 1001, 1001, 1002, 1003]);
    });
});

describe("estimateProvisionalDurationByFingerprint", () => {
    const fp = (fingerprint: string, startUtc: number) => ({ fingerprint, startUtc });

    it("single-channel 60s segments → 60", () => {
        const cands = [0, 60, 120, 180, 240].map((t) => fp("cam", 1000 + t));
        expect(estimateProvisionalDurationByFingerprint(cands).get("cam")).toBe(60);
    });

    it("multi-channel F+R at the same instants does NOT yield 0 (the modal-0 trap)", () => {
        // Front and rear recorded together every 60s. Raw deltas would be
        // [0,60,0,60,...] whose mode is 0; collapsing same-instant clips fixes it.
        const cands: { fingerprint: string; startUtc: number }[] = [];
        for (const t of [0, 60, 120, 180]) {
            cands.push(fp("cam", 1000 + t)); // front
            cands.push(fp("cam", 1000 + t + 0.3)); // rear, ~0.3s skew
        }
        expect(estimateProvisionalDurationByFingerprint(cands).get("cam")).toBe(60);
    });

    it("uses channel and sequence evidence to preserve adjacent short moments", () => {
        const cands = [0, 2].flatMap((startUtc, sequence) =>
            (["front", "rear", "interior"] as const).map((channel) => ({
                fingerprint: "cam",
                startUtc,
                channel,
                sequence,
            })),
        );
        expect(estimateProvisionalDurationByFingerprint(cands).get("cam")).toBe(2);
    });

    it("non-30-multiple segment is NOT quantized to the 30s grid", () => {
        // 100s segments must estimate ~100, not snap to 90/120 (overshoot would
        // spuriously overlap-split a contiguous run).
        const cands = [0, 100, 200, 300, 400].map((t) => fp("cam", 1000 + t));
        expect(estimateProvisionalDurationByFingerprint(cands).get("cam")).toBe(100);
    });

    it("single distinct moment (lone clip) → default 60", () => {
        expect(estimateProvisionalDurationByFingerprint([fp("cam", 1000)]).get("cam")).toBe(60);
    });

    it("engine-off pause within a fingerprint does not define the segment length", () => {
        // Two 60s runs separated by a 30-min pause. The 1800s delta is excluded.
        const cands = [0, 60, 120, 1920, 1980, 2040].map((t) => fp("cam", 1000 + t));
        expect(estimateProvisionalDurationByFingerprint(cands).get("cam")).toBe(60);
    });

    it("bimodal normal+event interleave → mode lands on the dominant segment", () => {
        // Mostly 120s normal clips plus a couple of short event deltas; 120 dominates.
        const cands = [0, 120, 240, 360, 480, 500, 620].map((t) => fp("cam", 1000 + t));
        expect(estimateProvisionalDurationByFingerprint(cands).get("cam")).toBe(120);
    });

    it("ties break toward the smaller delta (overshoot is the dangerous direction)", () => {
        // Genuine 1:1 tie - deltas 60 and 90 each once → pick the smaller (60).
        const cands = [0, 60, 150].map((t) => fp("cam", 1000 + t));
        expect(estimateProvisionalDurationByFingerprint(cands).get("cam")).toBe(60);
    });

    it("sub-second jitter rounds to whole seconds and stays positive", () => {
        const cands = [0, 59.96, 120.04, 179.98].map((t) => fp("cam", 1000 + t));
        expect(estimateProvisionalDurationByFingerprint(cands).get("cam")).toBe(60);
    });

    it("estimates each fingerprint independently", () => {
        const cands = [
            ...[0, 60, 120].map((t) => fp("camA", 1000 + t)),
            ...[0, 120, 240].map((t) => fp("camB", 5000 + t)),
        ];
        const out = estimateProvisionalDurationByFingerprint(cands);
        expect(out.get("camA")).toBe(60);
        expect(out.get("camB")).toBe(120);
    });

    it("clamps into [1, 600]; an all-pause fingerprint falls back to default", () => {
        // Two clips 2h apart: the single delta exceeds MAX, so no delta votes →
        // default 60 (inside the band).
        const cands = [0, 7200].map((t) => fp("cam", 1000 + t));
        expect(estimateProvisionalDurationByFingerprint(cands).get("cam")).toBe(60);
    });
});

// ITEM 4 (audit basename-keying sweep, trips.ts:1572): rederiveStartUtcForCandidates
// deduped TZ samples by File.name. Two DISTINCT files sharing a basename (a Viofo
// RO/ protected copy vs its Movie/ sibling, or the same folder layout on two SD
// cards) collapsed into one sample - and below the 2-file floor that suppressed the
// precise clock offset entirely, so the filename anchor lost its residual-free
// offset and fell back to the 15-min-snapped self-calibration. Keying by File
// identity keeps distinct physical files apart.
describe("rederiveStartUtcForCandidates: TZ-sample dedup keyed by File identity", () => {
    // A single 70mai recording duplicated (RO copy + Movie original): same
    // basename, same relativePath, DISTINCT File objects, same fingerprint, same
    // GPS. The precise offset (46790, NOT a 900 multiple) needs both samples to
    // clear PRECISE_OFFSET_MIN_FILES=2; name-keyed dedup drops one and forces the
    // snapped self-calibration (46800), anchoring the clip 10s off.
    const NAME = "NO20260611-221618-003699F.MP4";
    const NAME_NAIVE = Date.UTC(2026, 5, 11, 22, 16, 18) / 1000;
    const OFFSET = 46_790; // filename-naive minus firstGps; snapTz(46790) = 46800
    const FIRST_GPS = NAME_NAIVE - OFFSET;

    function makeSameNameCandidate(): VideoCandidate {
        return makeCandidate({
            name: NAME,
            startUtc: 0, // provisional; rederive overwrites it
            durationSec: 60,
            fingerprint: "fp:70mai",
            records: [makeRecord(FIRST_GPS), makeRecord(FIRST_GPS + 40)],
        });
    }

    it("two distinct files with the same basename both feed the precise offset", () => {
        const a = makeSameNameCandidate();
        const b = makeSameNameCandidate();
        // Sanity: distinct File objects that a basename key would have merged.
        expect(a.file).not.toBe(b.file);
        expect(a.file.name).toBe(b.file.name);
        expect(a.relativePath).toBe(b.relativePath);

        rederiveStartUtcForCandidates([a, b], classifyFilenameTime);

        // With both samples counted, the precise offset (46790) anchors t=0 at the
        // exact filename time minus offset = FIRST_GPS; the name-keyed collapse
        // would have used the snapped self-calibration (NAME_NAIVE - 46800).
        for (const c of [a, b]) {
            expect(c.startSource).toBe("name");
            expect(c.startUtc).toBe(NAME_NAIVE - OFFSET); // == FIRST_GPS, not NAME_NAIVE - 46800
        }
    });
});

describe("rederiveStartUtcForCandidates: filename-time memoization", () => {
    it("parses each File+relativePath once and caches null results", () => {
        const shared = new File([new Uint8Array(16)], "clip.mp4", { lastModified: 1_700_000_000_000 });
        const a = makeCandidate({ name: "clip.mp4", relativePath: "front/clip.mp4", startUtc: 0 });
        const b = makeCandidate({ name: "clip.mp4", relativePath: "front/clip.mp4", startUtc: 0 });
        const c = makeCandidate({ name: "clip.mp4", relativePath: "backup/clip.mp4", startUtc: 0 });
        a.file = shared;
        b.file = shared;
        c.file = shared;
        const calls: string[] = [];

        rederiveStartUtcForCandidates([a, b, c], (file) => {
            calls.push(file.relativePath);
            return null;
        });

        expect(calls).toEqual(["front/clip.mp4", "backup/clip.mp4"]);
    });
});

// ===== display clock (camera clock when known) =====
//
// These run under the TZ=UTC pin (package.json test script), so the browser
// offset is 0 and the two displayTzSec paths are cleanly separable.

describe("displayTzSec / displayClockDate", () => {
    it("applies the camera zone when the estimate exists", () => {
        expect(displayTzSec(0, 10_800)).toBe(10_800);
        expect(displayClockDate(1_000, 10_800).getTime()).toBe((1_000 + 10_800) * 1000);
    });

    it("falls back to the per-instant browser offset when unknown", () => {
        // toBeCloseTo, not toBe: -offset*60 yields -0 under the TZ=UTC pin.
        expect(displayTzSec(1_000, null)).toBeCloseTo(0);
        expect(displayClockDate(1_000, null).getTime()).toBe(1_000_000);
    });
});

describe("rederiveStartUtcForCandidates: camera-clock zone snapshot", () => {
    it("stores the fingerprint's filenameTzSec on every candidate", () => {
        // Filename clock 3h ahead of the GPS clock - the honest-UTC layout.
        const nameNaive = Date.UTC(2026, 5, 11, 22, 16, 18) / 1000;
        const c = makeCandidate({
            name: "NO20260611-221618-003699F.MP4",
            startUtc: 0,
            records: [makeRecord(nameNaive - 10_800), makeRecord(nameNaive - 10_800 + 40)],
        });
        rederiveStartUtcForCandidates([c], classifyFilenameTime);
        expect(c.cameraTzSec).toBe(10_800);
    });

    it("stays null when no filename time parses anywhere in the fleet", () => {
        const c = makeCandidate({ name: "clip.mp4", startUtc: 0, records: [makeRecord(1_700_000_000)] });
        rederiveStartUtcForCandidates([c], classifyFilenameTime);
        expect(c.cameraTzSec).toBeNull();
        expect(c.hasCameraClockOnly, "GPS time is not the camera's clock").toBe(false);
        expect(groupTrips([c])[0]!.cameraTzSec).toBeNull();
    });
});

describe("clock correction on a camera clock without GPS", () => {
    afterEach(() => resetClockCorrectionForTests());

    it("shifts a trip dated by its file names alone", () => {
        // The setting's own example: the camera shows 09:56:34, the real time is 10:26:34.
        const c = makeCandidate({ name: "NO20261120-095634-000001F.MP4", startUtc: 0 });
        rederiveStartUtcForCandidates([c], classifyFilenameTime);
        expect(c.cameraTzSec, "no GPS, so no zone estimate").toBeNull();
        expect(c.hasCameraClockOnly).toBe(true);
        const trip = groupTrips([c])[0]!;
        expect(trip.cameraTzSec, "the trip carries the viewer's zone").not.toBeNull();
        expect(displayClockDate(trip.startUtc, trip.cameraTzSec).toISOString()).toBe("2026-11-20T09:56:34.000Z");

        setClockCorrectionMin(30);
        expect(displayClockDate(trip.startUtc, trip.cameraTzSec).toISOString()).toBe("2026-11-20T10:26:34.000Z");
    });

    it("leaves a file name calibrated by a GPS sibling to the camera zone estimate", () => {
        const nameNaive = Date.UTC(2026, 10, 20, 9, 56, 34) / 1000;
        const withGps = makeCandidate({
            name: "NO20261120-095634-000001F.MP4",
            startUtc: 0,
            records: [makeRecord(nameNaive - 10_800), makeRecord(nameNaive - 10_800 + 40)],
        });
        const withoutGps = makeCandidate({ name: "NO20261120-105634-000002F.MP4", startUtc: 0 });
        rederiveStartUtcForCandidates([withGps, withoutGps], classifyFilenameTime);
        expect(withoutGps.hasCameraClockOnly).toBe(false);
        expect(withoutGps.cameraTzSec).toBe(10_800);
    });
});

describe("explicit camera timezone", () => {
    const name = "NO20261020-162549-000239F.MP4";
    const nameNaive = Date.UTC(2026, 9, 20, 16, 25, 49) / 1000;
    const options = {
        file: makeVendorFile(name),
        fingerprint: "fp:camera-timezone",
        createdUtc: null,
        durationSec: 60,
        records: [],
        fingerprintTz: null,
        parseFilenameLocalTime: classifyFilenameTime,
        preciseFilenameOffsetSec: null,
        embeddedStartUtcHint: null,
        isTimelapse: false,
        wallDurationSec: null,
    };

    it.each([0, 900, -900, 20700, -12600])("uses the chosen UTC offset %s for the filename clock", (offset) => {
        const derived = deriveStartUtc({ ...options, cameraTimezoneOverrideSec: offset });

        expect(derived).toEqual({ startUtc: nameNaive - offset, source: "name" });
    });

    it.each([undefined, null, Number.NaN, Number.POSITIVE_INFINITY])(
        "retains automatic GPS calibration for an absent or invalid override %s",
        (offset) => {
            const records = [makeRecord(nameNaive - 10800 + 2), makeRecord(nameNaive - 10800 + 59)];
            const derived = deriveStartUtc({ ...options, records, cameraTimezoneOverrideSec: offset });

            expect(derived.startUtc).toBe(nameNaive - 10800);
            expect(derived.source).toBe("name");
        },
    );

    it("treats an explicit filename zone as the chosen clock without moving independent GPS", () => {
        const records = [makeRecord(nameNaive - 10800 + 2), makeRecord(nameNaive - 10800 + 59)];
        const raw = structuredClone(records);
        const derived = deriveStartUtc({
            ...options,
            records,
            cameraTimezoneOverrideSec: 20700,
            embeddedStartUtcHint: nameNaive - 10800,
            fingerprintTz: { filenameTzSec: 10800, mvhdTzSec: 0, mvhdStamp: null },
            preciseFilenameOffsetSec: 10800,
        });

        expect(derived).toEqual({ startUtc: nameNaive - 20700, source: "name" });
        expect(records).toEqual(raw);
    });

    it("preserves an independent embedded UTC anchor when the filename has no clock", () => {
        const derived = deriveStartUtc({
            ...options,
            file: makeVendorFile("clip.mp4"),
            cameraTimezoneOverrideSec: 20700,
            embeddedStartUtcHint: nameNaive - 10800,
        });

        expect(derived).toEqual({ startUtc: nameNaive - 10800, source: "embedded" });
    });

    it("does not reinterpret an uncorroborated container timestamp as camera-local time", () => {
        const derived = deriveStartUtc({
            ...options,
            file: makeVendorFile("clip.mp4"),
            createdUtc: new Date(nameNaive * 1000),
            cameraTimezoneOverrideSec: 20700,
        });

        expect(derived).toEqual({ startUtc: nameNaive, source: "mp4", isCameraClockOnly: true });
    });

    it.each([0.375, 60.375])(
        "preserves same-clock container precision for a %s-second timestamp difference",
        (delta) => {
            const derived = deriveStartUtc({
                ...options,
                createdUtc: new Date((nameNaive + delta) * 1000),
                cameraTimezoneOverrideSec: 10800,
            });

            expect(derived.source).toBe("mp4");
            expect(derived.startUtc).toBeCloseTo(nameNaive - 10800 + 0.375, 6);
        },
    );

    it("uses the explicit filename clock when the container uses a different time scale", () => {
        const derived = deriveStartUtc({
            ...options,
            createdUtc: new Date((nameNaive - 10800) * 1000),
            cameraTimezoneOverrideSec: 19800,
        });

        expect(derived).toEqual({ startUtc: nameNaive - 19800, source: "name" });
    });

    it("restores automatic anchors and display after changing or clearing a selected timezone", () => {
        const candidate = makeCandidate({
            name,
            startUtc: 0,
            records: [makeRecord(nameNaive - 10800 + 2), makeRecord(nameNaive - 10800 + 59)],
        });
        const raw = structuredClone(candidate.records);
        rederiveStartUtcForCandidates([candidate], classifyFilenameTime);
        expect(candidate.startUtc).toBe(nameNaive - 10800);
        expect(candidate.cameraTzSec).toBe(10800);

        for (const offset of [20700, 0, -900]) {
            candidate.cameraTimezoneOverrideSec = offset;
            rederiveStartUtcForCandidates([candidate], classifyFilenameTime);
            expect(candidate.startUtc).toBe(nameNaive - offset);
            expect(candidate.cameraTzSec).toBe(offset);
            expect(candidate.records).toEqual(raw);
        }
        candidate.cameraTimezoneOverrideSec = null;
        rederiveStartUtcForCandidates([candidate], classifyFilenameTime);
        expect(candidate.startUtc).toBe(nameNaive - 10800);
        expect(candidate.cameraTzSec).toBe(10800);
        expect(candidate.records).toEqual(raw);
    });

    it("reanchors A500S finalize timestamps without using or shifting directory GPS", () => {
        const records = [nameNaive - 10800, nameNaive - 10800 + 59].map((time) => ({
            ...makeRecord(time),
            timeAssociation: {
                sourcePath: "Card/GPSData000001.txt",
                sourceKey: "card",
                extractorId: "csv-70mai",
            },
        }));
        const candidate = makeCandidate({ name, startUtc: 0, records });
        candidate.createdUtc = new Date((nameNaive + 60) * 1000);
        candidate.cameraTimezoneOverrideSec = 10800;
        const raw = structuredClone(records);

        rederiveStartUtcForCandidates([candidate], classifyFilenameTime);

        expect(candidate.startUtc).toBe(nameNaive - 10800);
        expect(candidate.startSource).toBe("mp4");
        expect(candidate.cameraTzSec).toBe(10800);
        expect(candidate.records).toEqual(raw);
        candidate.cameraTimezoneOverrideSec = null;
        rederiveStartUtcForCandidates([candidate], classifyFilenameTime);
        expect(candidate.startUtc).toBe(nameNaive);
        expect(candidate.cameraTzSec).toBeNull();
        expect(candidate.records).toEqual(raw);
    });

    it("preserves a time-lapse wall span while changing its filename timezone", () => {
        const lapseName = "LA20240522-105233-001495F.MP4";
        const lapseNaive = Date.UTC(2024, 4, 22, 10, 52, 33) / 1000;
        const candidate = makeCandidate({
            name: lapseName,
            startUtc: 0,
            durationSec: 6.533,
            isTimelapse: true,
        });
        candidate.createdUtc = new Date((lapseNaive + 98) * 1000);
        candidate.cameraTimezoneOverrideSec = 20700;

        rederiveStartUtcForCandidates([candidate], classifyFilenameTime);

        expect(candidate.wallDurationSec).toBe(98);
        expect(candidate.startUtc).toBe(lapseNaive - 20700);
        expect(candidate.startSource).toBe("name");
    });

    it("keeps another source's automatic clocks independent of a selected timezone", () => {
        const selected = makeCandidate({
            name,
            startUtc: 0,
            records: [makeRecord(nameNaive - 10800), makeRecord(nameNaive - 10800 + 59)],
        });
        selected.sourceKey = "card-a";
        selected.cameraTimezoneOverrideSec = 20700;
        const other = makeCandidate({
            name,
            startUtc: 0,
            records: [makeRecord(nameNaive - 19800), makeRecord(nameNaive - 19800 + 59)],
        });
        other.sourceKey = "card-b";
        const sibling = makeCandidate({ name: "NO20261020-162549-000239R.MP4", startUtc: 0 });
        sibling.sourceKey = "card-b";

        rederiveStartUtcForCandidates([selected, other, sibling], classifyFilenameTime);

        expect(selected.startUtc).toBe(nameNaive - 20700);
        expect(selected.cameraTzSec).toBe(20700);
        expect(other.startUtc).toBe(nameNaive - 19800);
        expect(sibling.startUtc).toBe(other.startUtc);
        expect(other.cameraTzSec).toBe(19800);
        expect(sibling.cameraTzSec).toBe(19800);
    });

    it("applies an explicit zone to stale-clock recovery and restores the uncalibrated Auto fallback", () => {
        const names = [
            "NO20261020-162549-000239F.MP4",
            "NO20261020-162649-000240F.MP4",
            "NO20261020-162749-000241F.MP4",
        ];
        const candidates = names.map((clipName, index) => {
            const candidate = makeCandidate({ name: clipName, startUtc: 0, records: [makeRecord(nameNaive - 18000)] });
            candidate.createdUtc = new Date((nameNaive + (index + 1) * 60) * 1000);
            candidate.cameraTimezoneOverrideSec = 19800;
            return candidate;
        });
        const raw = candidates.map((candidate) => structuredClone(candidate.records));

        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);

        expect(candidates.every((candidate) => candidate.hasStaleGps && !candidate.hasUncalibratedClock)).toBe(true);
        expect(candidates.map((candidate) => candidate.startUtc)).toEqual(
            names.map((_, index) => nameNaive + index * 60 - 19800),
        );
        expect(candidates.every((candidate) => candidate.cameraTzSec === 19800)).toBe(true);
        expect(candidates.map((candidate) => candidate.records)).toEqual(raw);
        for (const candidate of candidates) candidate.cameraTimezoneOverrideSec = null;
        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
        expect(candidates.every((candidate) => candidate.hasStaleGps && candidate.hasUncalibratedClock)).toBe(true);
        expect(candidates.map((candidate) => candidate.startUtc)).toEqual(
            names.map((_, index) => nameNaive + index * 60),
        );
        expect(candidates.map((candidate) => candidate.records)).toEqual(raw);
    });

    it("does not promote an overridden anchor into automatic stale-clock calibration", () => {
        const names = [
            "NO20261020-162549-000239F.MP4",
            "NO20261020-162649-000240F.MP4",
            "NO20261020-162749-000241F.MP4",
            "NO20261020-162849-000242F.MP4",
            "NO20261020-162949-000243F.MP4",
        ];
        const candidates = names.map((clipName, index) => {
            const naive = nameNaive + index * 60;
            const candidate = makeCandidate({
                name: clipName,
                startUtc: 0,
                records:
                    index < 3
                        ? [makeRecord(nameNaive - 18000)]
                        : [makeRecord(naive - 10800 + 2), makeRecord(naive - 10800 + 59)],
            });
            candidate.createdUtc = new Date((naive + 60) * 1000);
            if (index >= 3) candidate.cameraTimezoneOverrideSec = 20700;
            return candidate;
        });

        rederiveStartUtcForCandidates(candidates, classifyFilenameTime);

        expect(candidates.slice(0, 3).every((candidate) => candidate.hasUncalibratedClock)).toBe(true);
        expect(candidates.slice(0, 3).map((candidate) => candidate.startUtc)).toEqual([
            nameNaive,
            nameNaive + 60,
            nameNaive + 120,
        ]);
        expect(candidates.slice(3).map((candidate) => candidate.startUtc)).toEqual([
            nameNaive + 180 - 20700,
            nameNaive + 240 - 20700,
        ]);
    });
});

describe("groupTrips: cameraTzSec lift", () => {
    it("lifts the first non-null candidate estimate onto the trip", () => {
        const a = makeCandidate({ name: "a.mp4", startUtc: 1000 });
        a.cameraTzSec = 10_800;
        const trips = groupTrips([a]);
        expect(trips[0]!.cameraTzSec).toBe(10_800);
    });

    it("stays null when no candidate carries an estimate", () => {
        const a = makeCandidate({ name: "a.mp4", startUtc: 1000 });
        const trips = groupTrips([a]);
        expect(trips[0]!.cameraTzSec).toBeNull();
    });

    it("pins the viewer's zone when every file reads the camera's clock alone", () => {
        const a = makeCandidate({ name: "a.mp4", startUtc: 1000, sequence: 1 });
        const b = makeCandidate({ name: "b.mp4", startUtc: 1060, sequence: 2 });
        a.hasCameraClockOnly = true;
        b.hasCameraClockOnly = true;
        const trips = groupTrips([a, b]);
        expect(trips).toHaveLength(1);
        // toBeCloseTo, not toBe: -offset*60 yields -0 under the TZ=UTC pin.
        expect(trips[0]!.cameraTzSec).toBeCloseTo(0);

        b.hasCameraClockOnly = false;
        expect(groupTrips([a, b])[0]!.cameraTzSec, "one file on GPS time keeps the trip unshifted").toBeNull();
    });
});

// ===== local-as-UTC record-axis correction (A119 Mini 2 firmware) =====

describe("applyLocalClockCorrections (via rederiveStartUtcForCandidates)", () => {
    // Local-as-UTC camera in a +3h zone: the filename clock and the GPS
    // record clocks agree (both local), true UTC is 3h behind both. The
    // cold-start hint carries the measured +10800.
    const NAME = "20260406142122_000022.MP4";
    const NAME_NAIVE = Date.UTC(2026, 3, 6, 14, 21, 22) / 1000;
    const ZONE = 10_800;

    function makeLocalStampCandidate(): VideoCandidate {
        const c = makeCandidate({
            name: NAME,
            startUtc: 0,
            durationSec: 60,
            records: [makeRecord(NAME_NAIVE + 43), makeRecord(NAME_NAIVE + 57)],
        });
        c.appliedExtractors = ["freegps"];
        return c;
    }

    it("subtracts the measured offset and re-anchors on true UTC", () => {
        const c = makeLocalStampCandidate();
        c.localClockOffsetHintSec = ZONE;
        rederiveStartUtcForCandidates([c], classifyFilenameTime);

        expect(c.records[0]!.unixSeconds).toBe(NAME_NAIVE + 43 - ZONE);
        expect(c.records[0]!.localClockOffsetAppliedSec).toBe(ZONE);
        // Filename self-calibration over the corrected records: t=0 lands a
        // full zone behind the (local) filename clock.
        expect(c.startUtc).toBe(NAME_NAIVE - ZONE);
        expect(c.startSource).toBe("name");
        // Display estimate now reports the real zone, so the camera clock
        // shown to the user stays 14:21 - same screen, honest axis.
        expect(c.cameraTzSec).toBe(ZONE);
    });

    it("is idempotent across repeated sweeps", () => {
        const c = makeLocalStampCandidate();
        c.localClockOffsetHintSec = ZONE;
        rederiveStartUtcForCandidates([c], classifyFilenameTime);
        rederiveStartUtcForCandidates([c], classifyFilenameTime);
        expect(c.records[0]!.unixSeconds).toBe(NAME_NAIVE + 43 - ZONE);
        expect(c.startUtc).toBe(NAME_NAIVE - ZONE);
    });

    it("propagates the offset to same-fingerprint siblings without evidence", () => {
        const c = makeLocalStampCandidate();
        c.localClockOffsetHintSec = ZONE;
        const siblingNaive = NAME_NAIVE + 60;
        const sibling = makeCandidate({
            name: "20260406142222_000023.MP4",
            startUtc: 0,
            durationSec: 60,
            records: [makeRecord(siblingNaive + 43)],
        });
        sibling.appliedExtractors = ["freegps"];
        rederiveStartUtcForCandidates([c, sibling], classifyFilenameTime);
        expect(sibling.records[0]!.unixSeconds).toBe(siblingNaive + 43 - ZONE);
    });

    it("leaves records from other extractors on the same fingerprint alone", () => {
        const c = makeLocalStampCandidate();
        c.localClockOffsetHintSec = ZONE;
        // A GPX-fed sibling already carries honest UTC - the freegps clock
        // offset does not describe it.
        const honest = makeCandidate({
            name: "clip-gpx.mp4",
            startUtc: 0,
            durationSec: 60,
            records: [makeRecord(NAME_NAIVE - ZONE + 200)],
        });
        honest.appliedExtractors = ["gpx"];
        rederiveStartUtcForCandidates([c, honest], classifyFilenameTime);
        expect(honest.records[0]!.unixSeconds).toBe(NAME_NAIVE - ZONE + 200);
        expect(honest.records[0]!.localClockOffsetAppliedSec).toBeUndefined();
    });

    it("keeps an applied offset when a later sweep sees no evidence", () => {
        // Per-trip refinement sees only one trip's candidates; the clip that
        // measured the offset routinely sits in another trip. Reverting there
        // would undo a correct axis - permanently if the fill is cancelled
        // before the final full sweep.
        const c = makeLocalStampCandidate();
        c.localClockOffsetHintSec = ZONE;
        rederiveStartUtcForCandidates([c], classifyFilenameTime);
        expect(c.records[0]!.unixSeconds).toBe(NAME_NAIVE + 43 - ZONE);

        c.localClockOffsetHintSec = null;
        rederiveStartUtcForCandidates([c], classifyFilenameTime);
        expect(c.records[0]!.unixSeconds).toBe(NAME_NAIVE + 43 - ZONE);
        expect(c.records[0]!.localClockOffsetAppliedSec).toBe(ZONE);
    });
});

// ===== time-lapse wall span (70mai A510 LA clips) =====
//
// Ground truth from real A510 samples: LA clips capture 1 frame per real
// second and play at 15 fps (15x), the filename carries the recording START
// and mvhd creation_time the file CLOSE - so mvhd-name == the real wall span
// (98 s for a 6.53 s video). PA/NO clips are realtime with the same finalize
// mvhd semantics (mvhd-name == duration).

describe("deriveWallDurationSec", () => {
    const LA_NAME_NAIVE = Date.UTC(2024, 4, 22, 10, 52, 33) / 1000;

    it("returns null for a non-time-lapse clip even with stretching evidence", () => {
        expect(
            deriveWallDurationSec({
                isTimelapse: false,
                durationSec: 6.533,
                createdUtc: new Date((LA_NAME_NAIVE + 98) * 1000),
                records: [],
                filenameNaiveSec: LA_NAME_NAIVE,
            }),
        ).toBeNull();
    });

    it("reads the wall span from finalize-mvhd minus filename (A510 LA)", () => {
        expect(
            deriveWallDurationSec({
                isTimelapse: true,
                durationSec: 6.533,
                createdUtc: new Date((LA_NAME_NAIVE + 98) * 1000),
                records: [],
                filenameNaiveSec: LA_NAME_NAIVE,
            }),
        ).toBe(98);
    });

    it("reads the wall span from the synced GPS record span", () => {
        expect(
            deriveWallDurationSec({
                isTimelapse: true,
                durationSec: 9.267,
                createdUtc: null,
                records: [makeRecord(1000), makeRecord(1063), makeRecord(1126)],
                filenameNaiveSec: null,
            }),
        ).toBe(126);
    });

    it("takes the larger of the two evidence sources", () => {
        expect(
            deriveWallDurationSec({
                isTimelapse: true,
                durationSec: 9.267,
                createdUtc: new Date((LA_NAME_NAIVE + 139) * 1000),
                records: [makeRecord(LA_NAME_NAIVE), makeRecord(LA_NAME_NAIVE + 126)],
                filenameNaiveSec: LA_NAME_NAIVE,
            }),
        ).toBe(139);
    });

    it("rejects evidence below the 1.5x plausibility floor and above the 24h cap", () => {
        // Realtime clip: mvhd-name ~ duration -> not a wall span.
        expect(
            deriveWallDurationSec({
                isTimelapse: true,
                durationSec: 60,
                createdUtc: new Date((LA_NAME_NAIVE + 61) * 1000),
                records: [],
                filenameNaiveSec: LA_NAME_NAIVE,
            }),
        ).toBeNull();
        // Garbage mvhd (years off): span over a day is corrupt evidence.
        expect(
            deriveWallDurationSec({
                isTimelapse: true,
                durationSec: 6.533,
                createdUtc: new Date((LA_NAME_NAIVE + 90 * 86_400) * 1000),
                records: [],
                filenameNaiveSec: LA_NAME_NAIVE,
            }),
        ).toBeNull();
    });
});

describe("timelapse cadence wall spans (A810 Lapse/, no per-file evidence)", () => {
    // Real A810 lite pattern: 60s LA clips recorded every 900s (15x), F+R
    // pairs, no GPS rows while parked and no mvhd creation time - so
    // deriveWallDurationSec has nothing and the cadence factor is the only
    // wall-span signal.
    function laPair(hhmmss: string, seq: string, sourceKey?: string): VideoCandidate[] {
        const nameNaive = classifyFilenameTime(makeVendorFile(`LA20260714-${hhmmss}-${seq}F.MP4`))!.getTime() / 1000;
        return (["F", "R"] as const).map((ch) => ({
            ...makeCandidate({
                name: `LA20260714-${hhmmss}-${seq}${ch}.MP4`,
                startUtc: nameNaive,
                durationSec: 60,
                channel: ch === "F" ? "front" : "rear",
                isTimelapse: true,
            }),
            ...(sourceKey === undefined ? {} : { sourceKey }),
        }));
    }

    it("measures each source's cadence apart when two cards share one layout", () => {
        // Two identical cameras loaded as separate sources, the second offset
        // by half a cadence step. Mixed together, their clip times would read
        // as a 450 s cadence and split each parked session into single clips.
        const cardA = [
            ...laPair("145315", "000295", "drop:1"),
            ...laPair("150815", "000296", "drop:1"),
            ...laPair("152315", "000297", "drop:1"),
        ];
        const cardB = [
            ...laPair("150045", "000295", "drop:2"),
            ...laPair("151545", "000296", "drop:2"),
            ...laPair("153045", "000297", "drop:2"),
        ];
        const cands = [...cardA, ...cardB];
        applyTimelapseCadenceWallSpans(cands, classifyFilenameTime);
        for (const c of cands) expect(c.wallDurationSec).toBe(900);
        const trips = groupTrips(cands);
        expect(trips).toHaveLength(2);
        expect(trips.map((trip) => trip.frames.length)).toEqual([3, 3]);
    });

    it("derives the speed factor from the clip cadence and fills every clip, including the last of the run", () => {
        const cands = [...laPair("145315", "000295"), ...laPair("150815", "000296"), ...laPair("152315", "000297")];
        applyTimelapseCadenceWallSpans(cands, classifyFilenameTime);
        // 900s gap / 60s duration = 15x; the run's last clip has no next
        // neighbor but inherits the shared per-fingerprint factor.
        for (const c of cands) expect(c.wallDurationSec).toBe(900);
    });

    it("bundles a parked lapse run into one trip at the default gap threshold", () => {
        const cands = [...laPair("145315", "000295"), ...laPair("150815", "000296"), ...laPair("152315", "000297")];
        expect(groupTrips(cands)).toHaveLength(3); // without wall spans: 840s phantom pauses
        applyTimelapseCadenceWallSpans(cands, classifyFilenameTime);
        const trips = groupTrips(cands);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(3);
    });

    it("keeps a real recording pause out of the factor (outlier gap vs median)", () => {
        // Two lapse sessions 4h apart: the cross-session gap (14400s / 60s =
        // 240x) is over the factor cap and must not reach the median.
        const cands = [
            ...laPair("100000", "000001"),
            ...laPair("101500", "000002"),
            ...laPair("103000", "000003"),
            ...laPair("143000", "000010"),
            ...laPair("144500", "000011"),
        ];
        applyTimelapseCadenceWallSpans(cands, classifyFilenameTime);
        for (const c of cands) expect(c.wallDurationSec).toBe(900);
        // The 4h pause still splits the two sessions into two trips.
        expect(groupTrips(cands)).toHaveLength(2);
    });

    it("leaves per-file evidence and non-timelapse clips untouched", () => {
        const evidenced = makeCandidate({
            name: "LA20260714-145315-000295F.MP4",
            startUtc: 0,
            durationSec: 60,
            isTimelapse: true,
            wallDurationSec: 620,
        });
        const realtime = makeCandidate({ name: "NO20260714-150815-000296F.MP4", startUtc: 900, durationSec: 60 });
        const follower = makeCandidate({
            name: "LA20260714-150815-000297F.MP4",
            startUtc: 900,
            durationSec: 60,
            isTimelapse: true,
        });
        applyTimelapseCadenceWallSpans([evidenced, realtime, follower], classifyFilenameTime);
        expect(evidenced.wallDurationSec).toBe(620);
        expect(realtime.wallDurationSec).toBeNull();
        // Factor from the 900s cadence (gap measured between the two LA clips).
        expect(follower.wallDurationSec).toBe(900);
    });

    it("no factor from a lone clip or from realtime spacing", () => {
        const lone = makeCandidate({
            name: "LA20260714-145315-000295F.MP4",
            startUtc: 0,
            durationSec: 60,
            isTimelapse: true,
        });
        applyTimelapseCadenceWallSpans([lone], classifyFilenameTime);
        expect(lone.wallDurationSec).toBeNull();
        // Back-to-back clips (gap == duration) are below the 1.5x floor: a
        // "timelapse" flag on realtime-spaced clips must not invent a span.
        const a = makeCandidate({
            name: "LA20260714-145315-000295F.MP4",
            startUtc: 0,
            durationSec: 60,
            isTimelapse: true,
        });
        const b = makeCandidate({
            name: "LA20260714-145415-000296F.MP4",
            startUtc: 60,
            durationSec: 60,
            isTimelapse: true,
        });
        applyTimelapseCadenceWallSpans([a, b], classifyFilenameTime);
        expect(a.wallDurationSec).toBeNull();
        expect(b.wallDurationSec).toBeNull();
    });
});

describe("deriveStartUtc: mvhd finalize semantics corroborated by the filename (no GPS)", () => {
    // 70mai A510 writes creation_time at file CLOSE and no GPS time at all
    // (freegps-70mai emits timeUnsynced only), so before the finalize check
    // every clip anchored at its own END ("mvhd as-is").
    function derive(
        name: string,
        mvhdOffsetFromName: number,
        durationSec: number,
        opts?: {
            isTimelapse?: boolean;
            wallDurationSec?: number | null;
        },
    ) {
        const nameNaive = classifyFilenameTime(makeVendorFile(name))!.getTime() / 1000;
        return {
            nameNaive,
            result: deriveStartUtc({
                file: makeVendorFile(name),
                fingerprint: "fp:70mai-a510",
                createdUtc: new Date((nameNaive + mvhdOffsetFromName) * 1000),
                durationSec,
                records: [],
                fingerprintTz: null,
                parseFilenameLocalTime: classifyFilenameTime,
                preciseFilenameOffsetSec: null,
                embeddedStartUtcHint: null,
                isTimelapse: opts?.isTimelapse ?? false,
                wallDurationSec: opts?.wallDurationSec ?? null,
            }),
        };
    }

    it("realtime clip: mvhd-name == duration -> start = mvhd - duration", () => {
        const { nameNaive, result } = derive("NO20240509-134909-000016F.MP4", 61, 60);
        expect(result.source).toBe("mp4");
        expect(result.startUtc).toBe(nameNaive + 1); // mvhd(+61) - 60
    });

    it("local-as-UTC JOOYFACT clock stays on the filename time in UTC+4", () => {
        const previousTz = process.env.TZ;
        process.env.TZ = "Europe/Samara";
        try {
            const { result } = derive("2026_0809_222334_654A.MOV", 2, 3);
            expect(result.source).toBe("mp4");
            expect(result.startUtc).toBe(Date.UTC(2026, 7, 9, 18, 23, 33) / 1000);
        } finally {
            process.env.TZ = previousTz;
        }
    });

    it("time-lapse clip: mvhd-name == wall span -> start = filename", () => {
        const { nameNaive, result } = derive("LA20240522-105233-001495F.MP4", 98, 6.533, {
            isTimelapse: true,
            wallDurationSec: 98,
        });
        expect(result.source).toBe("name");
        expect(result.startUtc).toBe(nameNaive);
    });

    it("start-semantics camera (mvhd == filename) keeps the legacy mvhd-as-is anchor", () => {
        const { nameNaive, result } = derive("NO20240509-134909-000016F.MP4", 0, 60);
        expect(result.source).toBe("mp4");
        expect(result.startUtc).toBe(nameNaive); // mvhd as-is, NOT mvhd - duration
    });

    it("tiny clip on a start-semantics camera does not false-fire (delta >= dur/2 guard)", () => {
        const { nameNaive, result } = derive("NO20240509-142706-000055F.MP4", 0, 1.6);
        expect(result.source).toBe("mp4");
        expect(result.startUtc).toBe(nameNaive);
    });
});

describe("time-lapse timeline: wall-scaled segments and gap math", () => {
    // The real A510 pair: LA (6.533 s video, 98 s wall) immediately followed
    // by a realtime PA clip 99 s later. Content axis stays video seconds; the
    // wall projections run 15x inside the LA segment.
    function makeLaPaTrip() {
        const la = makeCandidate({
            name: "LA20240522-105233-001495F.MP4",
            startUtc: 1000,
            durationSec: 6.5,
            wallDurationSec: 98,
            isTimelapse: true,
            recordingMode: null,
        });
        const pa = makeCandidate({
            name: "PA20240522-105412-001496F.MP4",
            startUtc: 1099,
            durationSec: 30,
            recordingMode: "parking",
        });
        const trips = groupTrips([la, pa]);
        expect(trips).toHaveLength(1);
        return trips[0]!;
    }

    it("no phantom pause divider after the time-lapse frame (1 s real gap)", () => {
        const trip = makeLaPaTrip();
        expect(trip.frames).toHaveLength(2);
        expect(trip.timeline.gaps).toHaveLength(0);
        expect(trip.timeline.contentDurationSec).toBeCloseTo(36.5, 6);
        expect(trip.endUtc).toBe(1129);
        expect(trip.durationSec).toBe(129); // wall span, not 36.5
    });

    it("contentToWallUtc runs at the time-lapse rate inside the LA segment", () => {
        const { timeline } = makeLaPaTrip();
        // Mid-LA: content 3.25 of 6.5 -> wall 1000 + 49 (half of 98).
        expect(contentToWallUtc(timeline, 3.25)).toBeCloseTo(1049, 6);
        // PA stays 1:1: content 6.5+15 -> wall 1099+15.
        expect(contentToWallUtc(timeline, 21.5)).toBeCloseTo(1114, 6);
    });

    it("wallToContentSec compresses wall time into the time-lapse segment", () => {
        const { timeline } = makeLaPaTrip();
        expect(wallToContentSec(timeline, 1049)).toBeCloseTo(3.25, 6);
        expect(wallToContentSec(timeline, 1114)).toBeCloseTo(21.5, 6);
        // A record in the 1 s seam clamps to the divider position.
        expect(wallToContentSec(timeline, 1098.5)).toBeCloseTo(6.5, 6);
    });

    it("contentToFrame stays on the content axis (player seek offset is video seconds)", () => {
        const { timeline } = makeLaPaTrip();
        expect(contentToFrame(timeline, 3.25)).toEqual({ index: 0, offsetInFrame: 3.25 });
        expect(contentToFrame(timeline, 21.5)).toEqual({ index: 1, offsetInFrame: 15 });
    });

    it("without a wall span the same input tears into two trips (the phantom 92.5 s gap)", () => {
        // Contrast case: correct startUtc anchors but video-length gap math -
        // the 1 s real seam reads as 92.5 s and crosses the 30 s trip threshold.
        const la = makeCandidate({ name: "a.mp4", startUtc: 1000, durationSec: 6.5 });
        const pa = makeCandidate({ name: "b.mp4", startUtc: 1099, durationSec: 30 });
        expect(groupTrips([la, pa])).toHaveLength(2);
    });
});

describe("rederiveStartUtcForCandidates: A510 LA end-to-end (wall span + finalize anchor + reanchor)", () => {
    it("derives the wall span, anchors at the filename and spreads unsynced records over the wall window", () => {
        const nameNaive = Date.UTC(2024, 4, 22, 10, 52, 33) / 1000;
        const unsynced = (relStartSeconds: number): GpsRecord => ({
            ...makeRecord(0),
            timeUnsynced: true,
            relStartSeconds,
        });
        const la = makeCandidate({
            name: "LA20240522-105233-001495F.MP4",
            startUtc: 0,
            durationSec: 6.533,
            isTimelapse: true,
            records: [unsynced(0), unsynced(49), unsynced(97)],
        });
        la.createdUtc = new Date((nameNaive + 98) * 1000);

        rederiveStartUtcForCandidates([la], classifyFilenameTime);

        expect(la.wallDurationSec).toBe(98);
        expect(la.startSource).toBe("name");
        expect(la.startUtc).toBe(nameNaive);
        // relStartSeconds path: placed at startUtc+offset across the WALL
        // window (98 s), not squeezed into the 6.5 s video window.
        expect(la.records.map((r) => r.unixSeconds - nameNaive)).toEqual([0, 49, 97]);
    });
});

describe("rederiveStartUtcForCandidates: ambiguous NVT-IM MOV modes", () => {
    function makeNvtCandidate(
        name: string,
        durationSec: number,
        createdIso: string,
        relativePath: string = `MOVIE/${name}`,
    ): VideoCandidate {
        const candidate = makeCandidate({
            name,
            relativePath,
            startUtc: 0,
            durationSec,
        });
        const file = { file: candidate.file, relativePath };
        candidate.fingerprint = cameraFingerprint(file);
        candidate.sequence = classifyFilenameSequence(file);
        candidate.recordingMode = classifyFilenameMode(file);
        candidate.isTimelapse = classifyFilenameTimelapse(file);
        candidate.createdUtc = new Date(createdIso);
        return candidate;
    }

    it("uses container-clock evidence to join parking clips and split the following drive", () => {
        const parking437 = makeNvtCandidate("2026_0826_070216_437.MOV", 80, "2026-08-26T07:22:00.000Z");
        const parking438 = makeNvtCandidate("2026_0826_072219_438.MOV", 61.133333, "2026-08-26T07:37:20.000Z");
        const driving439 = makeNvtCandidate("2026_0826_073742_439A.MOV", 300, "2026-08-26T07:42:42.000Z");
        expect(new Set([parking437.fingerprint, parking438.fingerprint, driving439.fingerprint]).size).toBe(1);

        const previousTz = process.env.TZ;
        process.env.TZ = "Europe/Samara";
        try {
            rederiveStartUtcForCandidates(
                [parking437, parking438, driving439],
                classifyFilenameTime,
                classifyFilenameClockTimelapse,
            );
        } finally {
            process.env.TZ = previousTz;
        }

        expect(parking437.startUtc).toBe(Date.UTC(2026, 7, 26, 3, 2, 16) / 1000);
        expect(parking438.startUtc).toBe(Date.UTC(2026, 7, 26, 3, 22, 19) / 1000);
        expect(parking437.wallDurationSec).toBe(1_184);
        expect(parking438.wallDurationSec).toBe(901);
        expect([parking437, parking438].map((candidate) => candidate.isTimelapse)).toEqual([true, true]);
        expect([parking437, parking438].map((candidate) => candidate.recordingMode)).toEqual(["parking", "parking"]);
        expect(driving439.isTimelapse).toBe(false);
        expect(driving439.recordingMode).toBe("normal");

        const trips = groupTrips([parking437, parking438, driving439]);
        expect(trips).toHaveLength(2);
        expect(trips.map((trip) => trip.isParking)).toEqual([true, false]);
        expect(trips[0]!.frames.map((frame) => frame.channels.front?.file.name)).toEqual([
            parking437.file.name,
            parking438.file.name,
        ]);
    });

    it("keeps legacy no-suffix realtime MOV clips out of parking mode", () => {
        const realtime = makeNvtCandidate("2018_0828_191556_005.MOV", 121, "2018-08-28T19:17:55.000Z");

        rederiveStartUtcForCandidates([realtime], classifyFilenameTime, classifyFilenameClockTimelapse);

        expect(realtime.wallDurationSec).toBeNull();
        expect(realtime.isTimelapse).toBe(false);
        expect(realtime.recordingMode).toBe("normal");
    });

    it("keeps a protected clip's event mode when its timing also proves time-lapse", () => {
        const name = "2026_0826_070216_437.MOV";
        const protectedClip = makeNvtCandidate(name, 80, "2026-08-26T07:22:00.000Z", `MOVIE/RO/${name}`);
        expect(protectedClip.recordingMode).toBe("event");

        rederiveStartUtcForCandidates([protectedClip], classifyFilenameTime, classifyFilenameClockTimelapse);

        expect(protectedClip.isTimelapse).toBe(true);
        expect(protectedClip.recordingMode).toBe("event");
    });

    it("does not bridge separate drives merely because their sequence numbers are consecutive", () => {
        const driving437 = makeNvtCandidate("2026_0826_070216_437A.MOV", 300, "2026-08-26T07:07:16.000Z");
        const driving438 = makeNvtCandidate("2026_0826_072219_438A.MOV", 300, "2026-08-26T07:27:19.000Z");
        expect(driving438.sequence).toBe(driving437.sequence! + 1);

        rederiveStartUtcForCandidates([driving437, driving438], classifyFilenameTime, classifyFilenameClockTimelapse);

        expect(groupTrips([driving437, driving438])).toHaveLength(2);
    });
});

describe("deriveStartUtc: file time fallback", () => {
    function withoutOtherTime(file: File) {
        return {
            file: { file, relativePath: file.name },
            fingerprint: "fp:none",
            createdUtc: null,
            durationSec: 60,
            records: [],
            fingerprintTz: null,
            parseFilenameLocalTime: noFilenameTime,
            preciseFilenameOffsetSec: null,
            embeddedStartUtcHint: null,
            isTimelapse: false,
            wallDurationSec: null,
        };
    }

    it("ends a recording at its file time", () => {
        const file = new File([], "a.mp4", { lastModified: 1_700_000_060_000 });
        expect(deriveStartUtc(withoutOtherTime(file))).toEqual({
            startUtc: 1_700_000_000,
            source: "mtime",
            isCameraClockOnly: true,
        });
    });

    it("starts a recording without any time at the epoch so derived times stay non-negative", () => {
        const file = new File([], "a.mp4", { lastModified: UNKNOWN_FILE_MTIME });
        expect(deriveStartUtc(withoutOtherTime(file))).toEqual({ startUtc: 0, source: "mtime" });
        // Chromium's 1601 answer for a picked file without an OS time.
        const picked = new File([], "b.mp4", { lastModified: -11_644_473_600_000 });
        expect(deriveStartUtc(withoutOtherTime(picked))).toEqual({ startUtc: 0, source: "mtime" });
    });
});
