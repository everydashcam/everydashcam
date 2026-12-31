import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { NOW_MS, SPOOF_T0, clip, spoofSeconds } from "../__fixtures__/gps-spoof.js";
import {
    _resetForTests as resetGpsSpoof,
    markGpsSpoofCandidates,
    placeGpsSpoofCandidates,
    setGpsSpoofRepair,
    spoofCutoffUnix,
} from "../gps-spoof.js";
import { t } from "../i18n/index.js";

import { cloneRecordsAcrossChannels, firstSyncedRecord, lastSyncedRecord, mergeIntoGpsLog } from "../parser.js";
import type { ClassifiedFile } from "../parsers/registry-light.js";
import type { GpsRecord } from "../parsers/types.js";
import { groupTrips, type StartSource, type VideoCandidate } from "../trips.js";
import { vendorFileKey } from "../vendor-file-key.js";

import {
    applyLooseGpxAssignments,
    canAssignLooseGpx,
    looseGpxTargets,
    planLooseGpxAssignments,
} from "./loose-gpx-assignment.js";
import { findLooseGpxFiles, type ParsedLooseGpx } from "./loose-gpx.js";

const XML_GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1"></gpx>`;
// Real DDPai NMEA log: the camera names it .gpx, but it is plain text.
const DDPAI_NMEA_GPX = readFileSync(new URL("../parsers/__fixtures__/ddpai-gps/valid.gpx", import.meta.url));

function encodeUtf8(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

// Stands in for a cloud placeholder or an unplugged card: reads reject.
class UnreadableFile extends File {
    override slice(): Blob {
        const blob = new Blob([]);
        blob.text = () => Promise.reject(new DOMException("file is gone", "NotReadableError"));
        return blob;
    }
}

function classified(name: string, role: ClassifiedFile["role"], content: BlobPart = ""): ClassifiedFile {
    return {
        file: { file: new File([content], name, { lastModified: 1234 }), relativePath: name, sourceKey: "test" },
        role,
        sidecarId: role === "sidecar" ? "gpx" : null,
        sidecarMp4: role === "sidecar" ? name.replace(/\.gpx$/i, ".mp4") : null,
        logExtractorId: role === "gps-log" ? "fixture" : null,
    };
}

function gps(unixSeconds: number, lat = 43.2): GpsRecord {
    return {
        unixSeconds,
        active: true,
        lat,
        lon: 76.9,
        bearingDeg: 0,
        speedMs: 0,
        accelXg: 0,
        accelYg: 0,
        accelZg: 0,
        mp4Filename: "source.gpx",
    };
}

function candidate(
    name: string,
    startUtc: number,
    records: GpsRecord[] = [],
    startSource: StartSource = "mp4",
): VideoCandidate {
    return {
        file: new File([], name, { lastModified: 1234 }),
        relativePath: `CARD/${name}`,
        sourceKey: "test",
        fingerprint: "camera",
        appliedExtractors: [],
        classifierMatches: { time: null, channel: null, mode: null, sequence: null },
        channel: null,
        channelConfident: false,
        sequence: null,
        recordingMode: "normal",
        isTimelapse: false,
        startUtc,
        durationSec: 10,
        wallDurationSec: null,
        driftLeadSec: null,
        startSource,
        cameraTzSec: null,
        createdUtc: null,
        records,
        codec: "avc",
        codecParam: "avc1",
        videoCodecString: null,
        rotation: 0,
        width: 1920,
        height: 1080,
        fps: 30,
        audio: null,
        canPlay: true,
        needsHevcRemux: false,
        isTransportStream: false,
        isMatroska: false,
        audioNeedsTranscode: false,
        embeddedStartUtcHint: null,
        localClockOffsetHintSec: null,
        metadataReady: true,
    };
}

function track(name: string, ranges: Array<{ startUnix: number; endUnix: number }>, explicit = true): ParsedLooseGpx {
    return {
        file: classified(name, "unknown"),
        records: ranges.flatMap((range, index) => [gps(range.startUnix, 43 + index), gps(range.endUnix, 43 + index)]),
        timeRanges: ranges,
        hasExplicitTimezone: explicit,
        trackKey: `track:${name}`,
    };
}

describe("findLooseGpxFiles", () => {
    it("admits only unknown .gpx files after authoritative classifier paths", async () => {
        const loose = classified("route.gpx", "unknown", XML_GPX);
        const exact = classified("clip.gpx", "sidecar", XML_GPX);
        const modelSpecific = classified("DDPAI.gpx", "sidecar", DDPAI_NMEA_GPX);
        modelSpecific.sidecarId = "ddpai-gpx";
        const notes = classified("notes.txt", "unknown", XML_GPX);
        expect(await findLooseGpxFiles([loose, exact, modelSpecific, notes])).toEqual([loose]);
    });

    it("drops unpaired camera logs and empty files that only share the .gpx extension", async () => {
        const loose = classified("route.gpx", "unknown", XML_GPX);
        const unpairedDdpai = classified("20261006214554_0060.gpx", "unknown", DDPAI_NMEA_GPX);
        const empty = classified("empty.gpx", "unknown");
        expect(await findLooseGpxFiles([unpairedDdpai, loose, empty])).toEqual([loose]);
    });

    it("admits XML after a byte order mark and leading whitespace", async () => {
        const loose = classified(
            "route.gpx",
            "unknown",
            new Uint8Array([0xef, 0xbb, 0xbf, ...encodeUtf8(`\n  ${XML_GPX}`)]),
        );
        expect(await findLooseGpxFiles([loose])).toEqual([loose]);
    });

    it("keeps an unreadable .gpx loose so its parse reports the read failure", async () => {
        const unreadable = classified("route.gpx", "unknown");
        unreadable.file.file = new UnreadableFile([], "route.gpx");
        expect(await findLooseGpxFiles([unreadable])).toEqual([unreadable]);
    });

    it("rejects with AbortError when cancelled", async () => {
        const loose = classified("route.gpx", "unknown", XML_GPX);
        await expect(findLooseGpxFiles([loose], AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    });
});

describe("loose GPX association", () => {
    it("offers one target per trip, not one target per clip", () => {
        const trips = groupTrips([candidate("one.mp4", 1000), candidate("two.mp4", 1010)]);
        expect(trips).toHaveLength(1);
        const targets = looseGpxTargets(trips);
        expect(targets).toHaveLength(1);
        expect(targets[0]).toMatchObject({ mp4Filename: "one.mp4", hasGps: false });
        expect(targets[0]!.footageRanges).toEqual([
            { startUnix: 1000, endUnix: 1010 },
            { startUnix: 1010, endUnix: 1020 },
        ]);
    });

    it("protects the whole trip when any clip has GPS or a pending embedded source", () => {
        const withGps = groupTrips([candidate("one.mp4", 1000), candidate("two.mp4", 1010, [gps(1012)])]);
        expect(looseGpxTargets(withGps)[0]!.hasGps).toBe(true);

        const pending = groupTrips([candidate("pending.mp4", 2000)]);
        const key = looseGpxTargets(pending)[0]!.videoKey;
        expect(looseGpxTargets(pending, new Set([key]))[0]!.hasGps).toBe(true);
    });

    it("recommends a sole reliable timestamp overlap", () => {
        const trips = groupTrips([candidate("morning.mp4", 1000), candidate("evening.mp4", 5000)]);
        const plans = planLooseGpxAssignments(
            [track("route.gpx", [{ startUnix: 1002, endUnix: 1008 }])],
            looseGpxTargets(trips),
        );
        expect(plans[0]!.recommendedVideoKey).toBe(plans[0]!.choices[0]!.target.videoKey);
        expect(plans[0]!.choices[0]!.timeMatch).toBe("overlap");
    });

    it("does not recommend ambiguous overlaps or a segment gap", () => {
        const overlappingTrips = groupTrips(
            [candidate("a.mp4", 1000), candidate("b.mp4", 1005)].map((value, index) => ({
                ...value,
                fingerprint: `camera-${index}`,
            })),
        );
        const ambiguous = planLooseGpxAssignments(
            [track("ambiguous.gpx", [{ startUnix: 1006, endUnix: 1008 }])],
            looseGpxTargets(overlappingTrips),
        );
        expect(ambiguous[0]!.recommendedVideoKey).toBeNull();

        const splitTrack = track("split.gpx", [
            { startUnix: 900, endUnix: 950 },
            { startUnix: 1100, endUnix: 1150 },
        ]);
        const middleTrip = groupTrips([candidate("middle.mp4", 1000)]);
        const gap = planLooseGpxAssignments([splitTrack], looseGpxTargets(middleTrip));
        expect(gap[0]!.choices[0]!.timeMatch).toBe("none");
        expect(gap[0]!.recommendedVideoKey).toBeNull();
    });

    it("does not recommend timezone-less GPX or mtime-only video timing", () => {
        const reliableTrip = groupTrips([candidate("reliable.mp4", 1000)]);
        const zoneLess = planLooseGpxAssignments(
            [track("zone-less.gpx", [{ startUnix: 1001, endUnix: 1002 }], false)],
            looseGpxTargets(reliableTrip),
        );
        expect(zoneLess[0]!.choices[0]!.timeMatch).toBe("uncertain");
        expect(zoneLess[0]!.recommendedVideoKey).toBeNull();

        const mtimeTrip = groupTrips([candidate("mtime.mp4", 1000, [], "mtime")]);
        const unreliableVideo = planLooseGpxAssignments(
            [track("route.gpx", [{ startUnix: 1001, endUnix: 1002 }])],
            looseGpxTargets(mtimeTrip),
        );
        expect(unreliableVideo[0]!.choices[0]!.timeMatch).toBe("uncertain");
        expect(unreliableVideo[0]!.recommendedVideoKey).toBeNull();
    });

    it("requires mutual one-to-one ownership before recommending multiple tracks", () => {
        const trips = groupTrips([candidate("one.mp4", 1000), candidate("two.mp4", 5000)]);
        const plans = planLooseGpxAssignments(
            [
                track("first.gpx", [{ startUnix: 1001, endUnix: 1002 }]),
                track("second.gpx", [{ startUnix: 1003, endUnix: 1004 }]),
            ],
            looseGpxTargets(trips),
        );
        expect(plans.every((plan) => plan.recommendedVideoKey === null)).toBe(true);
    });

    it("stamps confirmed records as external with exact trip and source identities", () => {
        const destination = looseGpxTargets(groupTrips([candidate("action.mp4", 1000)]))[0]!;
        const source = track("route.gpx", [{ startUnix: 1001, endUnix: 1002 }]);
        const result = applyLooseGpxAssignments(null, [{ track: source, target: destination }]);
        const records = result.log!.records;
        expect(records).toHaveLength(2);
        expect(records[0]).toMatchObject({
            mp4Filename: "action.mp4",
            videoKey: destination.videoKey,
            externalTrack: true,
            externalTrackKey: "track:route.gpx",
        });
        expect(firstSyncedRecord(records)).toBeNull();
        expect(lastSyncedRecord(records)).toBeNull();
    });

    it("offers manual replacement only when one previously assigned GPX owns all settled GPS records", () => {
        const anchor = candidate("first.mp4", 1000);
        const nextClip = candidate("second.mp4", 1010);
        const source = track("first.gpx", [{ startUnix: 1000, endUnix: 1006 }]);
        const incoming = track("replacement.gpx", [{ startUnix: 1001, endUnix: 1007 }]);
        const target = looseGpxTargets(groupTrips([anchor, nextClip]))[0]!;
        const original = applyLooseGpxAssignments(null, [{ track: source, target }]).log!;
        anchor.records = original.records;

        const settledTrips = groupTrips([anchor, nextClip]);
        const plans = planLooseGpxAssignments([incoming], looseGpxTargets(settledTrips));
        const resolved = plans[0]!.choices[0]!.target;
        expect(resolved).toMatchObject({ hasGps: true, replacement: { trackKey: source.trackKey } });
        expect(plans[0]!.recommendedVideoKey).toBeNull();
        expect(canAssignLooseGpx(incoming, resolved)).toBe(true);
        expect(canAssignLooseGpx(source, resolved)).toBe(false);

        const pending = looseGpxTargets(settledTrips, new Set([vendorFileKey(nextClip)]))[0]!;
        expect(pending.hasGps).toBe(true);
        expect(canAssignLooseGpx(incoming, pending)).toBe(false);
        for (const metadataReady of [false, undefined] as const) {
            const notReady = groupTrips([anchor, { ...nextClip, metadataReady }]);
            expect(canAssignLooseGpx(incoming, looseGpxTargets(notReady)[0]!)).toBe(false);
        }
        for (const extractor of ["gpx", "freegps"]) {
            const attributed = groupTrips([{ ...anchor, appliedExtractors: [extractor] }, nextClip]);
            expect(canAssignLooseGpx(incoming, looseGpxTargets(attributed)[0]!)).toBe(false);
        }

        for (const otherRecord of [
            gps(1011),
            { ...gps(1011), externalTrack: true, externalTrackKey: incoming.trackKey, videoKey: target.videoKey },
        ]) {
            const mixed = groupTrips([anchor, { ...nextClip, records: [otherRecord] }]);
            expect(canAssignLooseGpx(incoming, looseGpxTargets(mixed)[0]!)).toBe(false);
        }
    });

    it("rejects no-fix GPX tracks even on empty trips and ranks replaceable trips ahead of protected ones", () => {
        const emptyClip = candidate("empty.mp4", 1000);
        const manualClip = candidate("manual.mp4", 2000);
        const nativeClip = candidate("native.mp4", 3000, [gps(3002), gps(3008)]);
        const manualSource = track("old.gpx", [{ startUnix: 2000, endUnix: 2006 }]);
        const manualTarget = looseGpxTargets(groupTrips([manualClip]))[0]!;
        manualClip.records = applyLooseGpxAssignments(null, [{ track: manualSource, target: manualTarget }])
            .log!.records;

        const incoming = track("replacement.gpx", [{ startUnix: 3001, endUnix: 3009 }]);
        const noFix: ParsedLooseGpx = {
            ...track("no-fix.gpx", [{ startUnix: 1001, endUnix: 1006 }]),
            records: [{ ...gps(1001, 0), lon: 0 }],
        };

        const emptyTarget = looseGpxTargets(groupTrips([emptyClip]))[0]!;
        expect(canAssignLooseGpx(noFix, emptyTarget)).toBe(false);
        expect(applyLooseGpxAssignments(null, [{ track: noFix, target: emptyTarget }])).toEqual({
            log: null,
            assignedFiles: 0,
        });

        const noFixPlans = planLooseGpxAssignments([noFix, incoming], looseGpxTargets(groupTrips([emptyClip])));
        expect(noFixPlans[0]!.recommendedVideoKey).toBeNull();

        // Native GPS overlaps incoming completely, while manual GPS does not.
        // The enabled replacement still sorts ahead of the disabled native trip.
        const rankedPlans = planLooseGpxAssignments([incoming], looseGpxTargets(groupTrips([nativeClip, manualClip])));
        expect(rankedPlans[0]!.recommendedVideoKey).toBeNull();
        expect(rankedPlans[0]!.choices.map((choice) => choice.target.mp4Filename)).toEqual([
            "manual.mp4",
            "native.mp4",
        ]);
    });

    it("keeps a manually assigned GPX replaceable on BlackVue multi-channel trips and protects multi-owner tracks", () => {
        const front = { ...candidate("20260718_070333_NF.mp4", 1000), channel: "front" as const };
        const rear = { ...candidate("20260718_070333_NR.mp4", 1000), channel: "rear" as const };
        const trips = groupTrips([front, rear]);
        expect(trips).toHaveLength(1);
        const destination = looseGpxTargets(trips)[0]!;
        const source = track("first.gpx", [{ startUnix: 1000, endUnix: 1006 }]);
        const original = applyLooseGpxAssignments(null, [{ track: source, target: destination }]).log!;
        const incoming = track("replacement.gpx", [{ startUnix: 1001, endUnix: 1007 }]);

        // A later import runs shared-GPS cloning before opening the dialog.
        // Manual tracks stay on their trip anchor, so the trip remains replaceable.
        expect(cloneRecordsAcrossChannels(original, [front, rear])).toBe(0);
        front.records = original.byVideoKey.get(vendorFileKey(front))!;
        const replaceable = looseGpxTargets(groupTrips([front, rear]))[0]!;
        expect(replaceable).toMatchObject({
            hasGps: true,
            replacement: { trackKey: source.trackKey, ownerVideoKey: vendorFileKey(front) },
        });
        expect(canAssignLooseGpx(incoming, replaceable)).toBe(true);

        // If records span multiple recording owners, replacement stays disabled.
        const secondOwnerRecords = original.records.map((record) => ({
            ...record,
            mp4Filename: rear.file.name,
            videoKey: vendorFileKey(rear),
        }));
        const multiOwner = mergeIntoGpsLog(original, {
            records: secondOwnerRecords,
            appliedExtractors: [],
            skipped: [],
        });
        rear.records = multiOwner.byVideoKey.get(vendorFileKey(rear))!;
        const protectedTarget = looseGpxTargets(groupTrips([front, rear]))[0]!;
        expect(protectedTarget.hasGps).toBe(true);
        expect(canAssignLooseGpx(incoming, protectedTarget)).toBe(false);
        expect(applyLooseGpxAssignments(multiOwner, [{ track: incoming, target: protectedTarget }])).toEqual({
            log: multiOwner,
            assignedFiles: 0,
        });
    });

    it("replaces a single-owner manual track even after an earlier clip shifts the trip anchor", () => {
        const laterClip = candidate("second.mp4", 1010);
        const earlierClip = candidate("first.mp4", 1000);
        const source = track("old.gpx", [{ startUnix: 1010, endUnix: 1016 }]);
        const incoming = track("replacement.gpx", [{ startUnix: 1001, endUnix: 1016 }]);

        const initialTarget = looseGpxTargets(groupTrips([laterClip]))[0]!;
        const original = applyLooseGpxAssignments(null, [{ track: source, target: initialTarget }]).log!;
        laterClip.records = original.byVideoKey.get(vendorFileKey(laterClip))!;

        const mergedTrips = groupTrips([earlierClip, laterClip]);
        expect(mergedTrips).toHaveLength(1);
        const shiftedTarget = looseGpxTargets(mergedTrips)[0]!;
        expect(shiftedTarget).toMatchObject({
            videoKey: vendorFileKey(earlierClip),
            replacement: { trackKey: source.trackKey, ownerVideoKey: vendorFileKey(laterClip) },
        });

        const updated = applyLooseGpxAssignments(original, [{ track: incoming, target: shiftedTarget }]);
        expect(updated.assignedFiles).toBe(1);
        expect(updated.log!.byVideoKey.get(vendorFileKey(laterClip))).toBeUndefined();
        expect(
            updated.log!.byVideoKey.get(vendorFileKey(earlierClip))!.map((record) => record.externalTrackKey),
        ).toEqual([incoming.trackKey, incoming.trackKey]);
    });

    it("replaces only the confirmed track owner, preserves log metadata, and handles mixed batches", () => {
        const anchor = candidate("a.mp4", 1000);
        // Same basename and source track, but a separately loaded trip.
        const neighbor = { ...candidate("a.mp4", 2000), sourceKey: "other" };
        const freshClip = candidate("fresh.mp4", 5000);
        const [selected, unselected, freshTarget] = [anchor, neighbor, freshClip].map(
            (clip) => looseGpxTargets(groupTrips([clip]))[0]!,
        );
        const source = track("old.gpx", [{ startUnix: 1000, endUnix: 1001 }]);
        const incoming = track("replacement.gpx", [{ startUnix: 1002, endUnix: 1003 }]);
        const freshTrack = track("fresh.gpx", [{ startUnix: 5001, endUnix: 5002 }]);
        const seeded = mergeIntoGpsLog(null, {
            records: [],
            appliedExtractors: ["csv-70mai"],
            skipped: [{ line: 4, raw: "bad", reason: "corrupt" }],
        });
        const log = applyLooseGpxAssignments(seeded, [
            { track: source, target: selected! },
            { track: source, target: unselected! },
        ]).log!;
        anchor.records = log.byVideoKey.get(selected!.videoKey)!;
        const target = looseGpxTargets(groupTrips([anchor]))[0]!;
        const unusable = { ...incoming, records: [{ ...gps(1002, 0), lon: 0 }] };

        expect(applyLooseGpxAssignments(log, [])).toEqual({ log, assignedFiles: 0 });
        expect(applyLooseGpxAssignments(log, [{ track: unusable, target }])).toEqual({ log, assignedFiles: 0 });
        const updated = applyLooseGpxAssignments(log, [
            { track: incoming, target },
            { track: freshTrack, target: freshTarget! },
        ]);
        expect(updated.assignedFiles).toBe(2);
        expect(updated.log!.appliedExtractors).toEqual(["csv-70mai"]);
        expect(updated.log!.skipped).toEqual([{ line: 4, raw: "bad", reason: "corrupt" }]);
        expect(updated.log!.byVideoKey.get(selected!.videoKey)!.map((record) => record.externalTrackKey)).toEqual([
            incoming.trackKey,
            incoming.trackKey,
        ]);
        expect(updated.log!.byVideoKey.get(freshTarget!.videoKey)!.map((record) => record.externalTrackKey)).toEqual([
            freshTrack.trackKey,
            freshTrack.trackKey,
        ]);
        expect(updated.log!.byVideoKey.get(unselected!.videoKey)).toEqual(log.byVideoKey.get(unselected!.videoKey));
        expect(log.byVideoKey.get(selected!.videoKey)!.map((record) => record.externalTrackKey)).toEqual([
            source.trackKey,
            source.trackKey,
        ]);
        const stale = applyLooseGpxAssignments(updated.log, [{ track: incoming, target }]);
        expect(stale).toEqual({ log: updated.log, assignedFiles: 0 });
    });

    it("hides fake spoofed dates and marks unplaced clock-spoofed trips as time-unreliable", () => {
        try {
            setGpsSpoofRepair({ cutoffUnix: spoofCutoffUnix(NOW_MS), placements: new Map() });
            const spoofed = clip({
                name: "2028_0308_140000_F.MP4",
                startUtc: SPOOF_T0,
                seconds: spoofSeconds(SPOOF_T0),
            });
            markGpsSpoofCandidates([spoofed], () => new Date(SPOOF_T0 * 1000));
            placeGpsSpoofCandidates([spoofed]);
            const [target] = looseGpxTargets(groupTrips([spoofed]));

            expect(target!.label).toBe(t("trip.gpsSpoofed.title"));
            expect(target!.label).not.toContain("2028");
            expect(target!.timeReliable).toBe(false);
        } finally {
            resetGpsSpoof();
        }
    });
});
