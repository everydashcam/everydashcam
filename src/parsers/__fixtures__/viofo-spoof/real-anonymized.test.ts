// Real VIOFO recordings of a drive through GPS spoofing, condensed and
// anonymized; README.md says what is real in them.

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { attachRecordsToCandidates } from "../../../gps-association.js";
import { _resetForTests, setGpsSpoofRepair, spoofCutoffUnix } from "../../../gps-spoof.js";
import { planGpsSpoofRepair } from "../../../gps-spoof-plan.js";
import { isTripClockSpoofed, isTripFullySpoofed, tripGpsSpoofInfo } from "../../../gps-spoof-trip.js";
import { mergeIntoGpsLog } from "../../../parser.js";
import { spoofLinks } from "../../../trip-map/spoof-links.js";
import { worldToLon } from "../../../trip-map/world.js";
import { groupTrips, rederiveStartUtcForCandidates, tripAllCandidates, type VideoCandidate } from "../../../trips.js";
import { applyIndexedMetadata, buildProvisionalCandidate } from "../../../ui/ingest-candidate.js";
import { cameraFingerprint } from "../../camera-fingerprint.js";
import { classifyFilenameClockTimelapse, classifyFilenameTime } from "../../filename/index.js";
import { indexOneFile } from "../../internal/mp4-indexing.js";
import { classifyFiles, dispatchParseVideoEmbeddedGps } from "../../registry.js";

const REAL = "2026_1020_100000_F.MP4";
const LOSES_GPS = "2026_1020_100100_F.MP4";
const SPOOFED = "2026_1020_100200_F.MP4";
const RECOVERS = "2026_1020_100300_F.MP4";
const REAL_AGAIN = "2026_1020_100400_F.MP4";
const OTHER_DAY = "2026_0915_100000_F.MP4";
const DRIVE = [REAL, LOSES_GPS, SPOOFED, RECOVERS, REAL_AGAIN];

const LAST_FIX = "2026_1021_110000_F.MP4";
const DRIVE_END = "2026_1021_110100_F.MP4";
const PARKED = "2026_1021_110139_PF.MP4";
const NEXT_DRIVE = "2026_1021_110240_F.MP4";
const FIRST_FIX = "2026_1021_110340_F.MP4";
const PARKING_STOP = [LAST_FIX, DRIVE_END, PARKED, NEXT_DRIVE, FIRST_FIX];

const CUTOFF = spoofCutoffUnix(Date.UTC(2026, 10, 30));
const FIXTURE_SPEED_MS = 40 * 0.514444;

const unix = (iso: string) => Date.parse(`${iso}Z`) / 1000;

afterEach(() => _resetForTests());

async function load(name: string): Promise<VideoCandidate> {
    const file = new File([readFileSync(new URL(`./${name}`, import.meta.url))], name);
    const vendorFile = { file, relativePath: `DCIM/Movie/${name === PARKED ? "Parking/" : ""}${name}`, sourceKey: "card" };
    const candidate = buildProvisionalCandidate({
        file: vendorFile,
        fingerprint: cameraFingerprint(vendorFile),
        startUtc: classifyFilenameTime(vendorFile)!.getTime() / 1000,
        startSource: "name",
        cameraTzSec: null,
        durationSec: 60,
        records: [],
        appliedExtractors: [],
    });
    const { indexed, repair } = await indexOneFile(file, true);
    if (indexed === null) throw new Error("expected indexed recording fixture");
    applyIndexedMetadata(candidate, indexed, repair);
    const result = await dispatchParseVideoEmbeddedGps(await classifyFiles([vendorFile]));
    expect(result.errors).toEqual([]);
    attachRecordsToCandidates(mergeIntoGpsLog(null, result), [candidate], [candidate]);
    candidate.appliedExtractors = result.appliedExtractors;
    return candidate;
}

const loadAll = () => Promise.all([...DRIVE, OTHER_DAY].map(load));

function clockPass(candidates: VideoCandidate[]): void {
    rederiveStartUtcForCandidates(candidates, classifyFilenameTime, classifyFilenameClockTimelapse);
}

function tripNames(candidates: VideoCandidate[]): string[][] {
    return groupTrips(candidates).map((trip) => tripAllCandidates(trip).map((candidate) => candidate.file.name));
}

describe("real VIOFO drive through GPS spoofing", () => {
    it("reads the real, lost and spoofed stretches the camera recorded", async () => {
        const counts = (await loadAll()).map((candidate) => {
            const spoofed = candidate.records.filter((record) => record.unixSeconds > CUTOFF).length;
            return [candidate.file.name, candidate.records.length - spoofed, spoofed];
        });
        expect(counts).toEqual([
            [REAL, 60, 0],
            [LOSES_GPS, 34, 0],
            [SPOOFED, 0, 33],
            [RECOVERS, 41, 0],
            [REAL_AGAIN, 45, 0],
            [OTHER_DAY, 0, 40],
        ]);
    });

    it("splits the drive while the spoofed clock is trusted", async () => {
        const candidates = await loadAll();
        clockPass(candidates);
        expect(tripNames(candidates)).toEqual([[REAL, LOSES_GPS], [RECOVERS, REAL_AGAIN], [OTHER_DAY], [SPOOFED]]);
    });

    it("joins the drive and keeps the other day apart once the repair is on", async () => {
        const candidates = await loadAll();
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        clockPass(candidates);

        expect(tripNames(candidates)).toEqual([[OTHER_DAY], DRIVE]);
        const [otherDay, drive] = groupTrips(candidates);
        // Its container time is spoofed as well: only the name kept the real one.
        expect(otherDay!.startUtc).toBe(unix("2026-09-15T10:00:00"));
        expect(isTripFullySpoofed(otherDay!)).toBe(true);
        expect(isTripClockSpoofed(otherDay!), "real filename keeps Sep 15 in the dated list").toBe(false);
        expect([drive!.startUtc, drive!.endUtc]).toEqual([unix("2026-10-20T10:00:00"), unix("2026-10-20T10:05:00")]);

        const spans = tripGpsSpoofInfo(drive!)!.spans;
        expect(spans.map((span) => [span.kind, span.startUnix, span.endUnix])).toEqual([
            ["middle", unix("2026-10-20T10:01:33"), unix("2026-10-20T10:03:17")],
        ]);
        expect(spans[0]!.speedMs!).toBeCloseTo(FIXTURE_SPEED_MS, 1);
    });

    it("leaves the planner nothing to guess, as every name kept the real time", async () => {
        const candidates = await loadAll();
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        clockPass(candidates);
        const plan = await planGpsSpoofRepair(candidates, {
            cutoffUnix: CUTOFF,
            continuity: async () => {
                throw new Error("no picture is needed");
            },
        });
        expect(plan).toEqual({ placements: new Map(), unplaced: 0 });
    });
});

describe("real VIOFO parking stop inside GPS spoofing", () => {
    async function repairedTrips() {
        const candidates = await Promise.all(PARKING_STOP.map(load));
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        clockPass(candidates);
        return { candidates, trips: groupTrips(candidates) };
    }

    it("keeps the parking recording apart from both drives", async () => {
        const { candidates, trips } = await repairedTrips();
        expect(tripNames(candidates)).toEqual([[LAST_FIX, DRIVE_END], [PARKED], [NEXT_DRIVE, FIRST_FIX]]);
        expect(trips.map((trip) => trip.isParking)).toEqual([false, true, false]);
        expect(isTripFullySpoofed(trips[1]!)).toBe(true);
        expect(isTripClockSpoofed(trips[1]!), "parking stop keeps its real Oct 21 clock").toBe(false);
        expect(trips.map((trip) => tripGpsSpoofInfo(trip)!.spans.map((span) => span.kind))).toEqual([
            ["end"],
            [],
            ["start"],
        ]);
    });

    it("links the drives across the stop by driving time", async () => {
        const { trips } = await repairedTrips();
        const [drive, parking, next] = trips;
        const links = spoofLinks(trips);
        const stop = links.get(parking!)!.stop!;
        const [leaves, arrives] = links.get(drive!)!.after!;
        const [starts, meets] = links.get(next!)!.before!;
        expect(arrives, "the first drive ends at the stop").toEqual(stop);
        expect(starts, "the second drive starts at the stop").toEqual(stop);

        const lastFix = drive!.records.at(-1)!;
        const firstFix = next!.records[0]!;
        expect(lastFix.unixSeconds).toBe(unix("2026-10-21T11:00:32"));
        expect(firstFix.unixSeconds).toBe(unix("2026-10-21T11:04:15"));
        expect(worldToLon(leaves.x)).toBeCloseTo(lastFix.lon, 6);
        expect(worldToLon(meets.x)).toBeCloseTo(firstFix.lon, 6);
        // The parked minute does not count. The container time ends the first
        // drive two seconds before its last file name and length would.
        const beforeStop = drive!.endUtc - lastFix.unixSeconds;
        const afterStop = firstFix.unixSeconds - next!.startUtc;
        expect(beforeStop).toBeCloseTo(59, 1);
        expect(afterStop).toBeCloseTo(95, 1);
        const share = (worldToLon(stop.x) - lastFix.lon) / (firstFix.lon - lastFix.lon);
        expect(share).toBeCloseTo(beforeStop / (beforeStop + afterStop), 4);
    });
});
