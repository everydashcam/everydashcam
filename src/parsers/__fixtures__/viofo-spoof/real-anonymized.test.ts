// Real VIOFO recordings of a drive through GPS spoofing, condensed and
// anonymized; README.md says what is real in them.

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { attachRecordsToCandidates } from "../../../gps-association.js";
import { _resetForTests, setGpsSpoofRepair, spoofCutoffUnix } from "../../../gps-spoof.js";
import { planGpsSpoofRepair } from "../../../gps-spoof-plan.js";
import { tripGpsSpoofInfo } from "../../../gps-spoof-trip.js";
import { mergeIntoGpsLog } from "../../../parser.js";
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

const CUTOFF = spoofCutoffUnix(Date.UTC(2026, 10, 30));
const FIXTURE_SPEED_MS = 40 * 0.514444;

const unix = (iso: string) => Date.parse(`${iso}Z`) / 1000;

afterEach(() => _resetForTests());

async function load(name: string): Promise<VideoCandidate> {
    const file = new File([readFileSync(new URL(`./${name}`, import.meta.url))], name);
    const vendorFile = { file, relativePath: `DCIM/Movie/${name}`, sourceKey: "card" };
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
