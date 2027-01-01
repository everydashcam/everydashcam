import { afterEach, describe, expect, it } from "vitest";
import {
    CLIP_SEC,
    NOW_MS,
    REAL_T0,
    SPOOF_T0,
    clip,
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
import {
    type FrameContinuity,
    frameSignatureFromRgba,
    frameSignatureSimilarity,
    gpsSpoofPlanKey,
    planGpsSpoofRepair,
} from "./gps-spoof-plan.js";
import { groupTrips, tripAllCandidates, type VideoCandidate } from "./trips.js";
import { vendorFileKey } from "./vendor-file-key.js";

const CUTOFF = spoofCutoffUnix(NOW_MS);

afterEach(() => _resetForTests());

/** Runs the parts of a clock pass the repair owns, with the given placements. */
function clockPass(candidates: VideoCandidate[], placements = new Map()): void {
    setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements });
    for (const candidate of candidates) {
        if (candidate.gpsSpoof) candidate.startUtc = candidate.gpsSpoof.reportedStartUtc;
    }
    markGpsSpoofCandidates(candidates, reportedTime);
    placeGpsSpoofCandidates(candidates);
}

async function repair(candidates: VideoCandidate[], continuity: FrameContinuity = async () => null) {
    clockPass(candidates);
    const plan = await planGpsSpoofRepair(candidates, { cutoffUnix: CUTOFF, continuity });
    clockPass(candidates, plan.placements);
    return plan;
}

/** Pictures that continue only along the real recording order. */
function trueOrder(order: readonly VideoCandidate[], match = 0.97, other = 0.6): FrameContinuity {
    return async (previous, next) => (order[order.indexOf(previous) + 1] === next ? match : other);
}

const at = (realOffsetSec: number) => REAL_T0 + realOffsetSec;

describe("planGpsSpoofRepair", () => {
    it("returns a drive spoofed mid-file into its trip by the advancing fake clock", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        // Spoofing starts half-way through A2: its last fixes carry the fake clock.
        const a2 = clip({
            name: "A2.MP4",
            startUtc: at(60),
            seconds: [...realSeconds(at(60), 30), ...spoofSeconds(SPOOF_T0 + 570, 30)],
        });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0 + 600, seconds: spoofSeconds(SPOOF_T0 + 600) });
        const s2 = clip({ name: "S2.MP4", startUtc: SPOOF_T0 + 660, seconds: spoofSeconds(SPOOF_T0 + 660) });
        const b1 = clip({ name: "B1.MP4", startUtc: at(240), seconds: realSeconds(at(240)) });
        const candidates = [a1, a2, s1, s2, b1];
        expect(groupTrips(candidates), "before the repair").toHaveLength(3);

        const plan = await repair(candidates, async () => {
            throw new Error("the clock alone links these files");
        });

        expect(plan.unplaced).toBe(0);
        expect(s1.startUtc).toBe(at(120));
        expect(s2.startUtc).toBe(at(180));
        expect(s1.gpsSpoof).toMatchObject({ reportedStartUtc: SPOOF_T0 + 600, isEstimated: true });
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        expect(tripAllCandidates(trips[0]!).map((c) => c.file.name)).toEqual([
            "A1.MP4",
            "A2.MP4",
            "S1.MP4",
            "S2.MP4",
            "B1.MP4",
        ]);
        expect(
            trips[0]!.records.every((record) => record.unixSeconds < CUTOFF),
            "no spoofed fix in the trip",
        ).toBe(true);
    });

    it("links a fake clock that jumps back by the pictures", async () => {
        // Real 18:30..18:37; the fake clock runs 14:00, 14:01, 14:02, then 13:10, 13:11.
        const a1 = clip({ name: "A1.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        const a2 = clip({ name: "A2.MP4", startUtc: at(60), seconds: realSeconds(at(60)) });
        const spoofed = [0, 60, 120, -3000, -2940].map((offset, i) =>
            clip({ name: `S${i + 1}.MP4`, startUtc: SPOOF_T0 + offset, seconds: spoofSeconds(SPOOF_T0 + offset) }),
        );
        const b1 = clip({ name: "B1.MP4", startUtc: at(420), seconds: realSeconds(at(420)) });
        const order = [a1, a2, ...spoofed, b1];

        const plan = await repair([...order].reverse(), trueOrder(order));

        expect(plan.unplaced).toBe(0);
        expect(spoofed.map((c) => c.startUtc)).toEqual([120, 180, 240, 300, 360].map(at));
        expect(groupTrips(order)).toHaveLength(1);
    });

    it("follows the file counter across a clock jump", async () => {
        const a1 = clip({ name: "2026_1020_100000_000100F.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        const s1 = clip({ name: "2028_0308_140000_000101F.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const s2 = clip({
            name: "2028_0308_131000_000102F.MP4",
            startUtc: SPOOF_T0 - 3000,
            seconds: spoofSeconds(SPOOF_T0 - 3000),
        });

        const plan = await repair([a1, s1, s2]);

        expect(plan.unplaced).toBe(0);
        expect([s1.startUtc, s2.startUtc]).toEqual([at(60), at(120)]);
    });

    it("continues a trip that ends spoofed and places the clips after it", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const s2 = clip({ name: "S2.MP4", startUtc: SPOOF_T0 + 60, seconds: spoofSeconds(SPOOF_T0 + 60) });

        await repair([a1, s1, s2], trueOrder([a1, s1, s2]));

        expect([s1.startUtc, s2.startUtc]).toEqual([at(60), at(120)]);
        expect(groupTrips([a1, s1, s2])).toHaveLength(1);
    });

    it("places clips before a trip that starts spoofed", async () => {
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const s2 = clip({ name: "S2.MP4", startUtc: SPOOF_T0 + 60, seconds: spoofSeconds(SPOOF_T0 + 60) });
        const b1 = clip({ name: "B1.MP4", startUtc: at(120), seconds: realSeconds(at(120)) });

        const plan = await repair([s1, s2, b1], trueOrder([s1, s2, b1]));

        expect(plan.placements.get(vendorFileKey(s2))).toEqual({
            anchorKey: vendorFileKey(b1),
            anchorEdge: "start",
            offsetSec: -CLIP_SEC,
        });
        expect([s1.startUtc, s2.startUtc]).toEqual([at(0), at(60)]);
        expect(groupTrips([s1, s2, b1])).toHaveLength(1);
    });

    it("leaves a trip spoofed from start to end on its own clock", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const s2 = clip({ name: "S2.MP4", startUtc: SPOOF_T0 + 60, seconds: spoofSeconds(SPOOF_T0 + 60) });

        const plan = await repair([a1, s1, s2], async () => 0.6);

        expect(plan).toEqual({ placements: new Map(), unplaced: 2 });
        expect(s1.startUtc).toBe(SPOOF_T0);
        expect(s1.gpsSpoof?.isEstimated).toBe(false);
    });

    it("refuses a picture match without a clear winner", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const s2 = clip({ name: "S2.MP4", startUtc: SPOOF_T0 + 7200, seconds: spoofSeconds(SPOOF_T0 + 7200) });

        const plan = await repair([a1, s1, s2], async (_previous, next) => (next === s1 ? 0.95 : 0.93));

        expect(plan.placements.size).toBe(0);
    });

    it("links a file whose receiver recovered half-way to the spoofed one before it", async () => {
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const recovered = clip({
            name: "R.MP4",
            startUtc: at(60),
            seconds: [...spoofSeconds(SPOOF_T0 + 60, 30), ...realSeconds(at(90), 30)],
        });
        // Starts where the fake clock of the recovered file stopped, by chance.
        const other = clip({ name: "X.MP4", startUtc: SPOOF_T0 + 90, seconds: spoofSeconds(SPOOF_T0 + 90) });

        const plan = await repair([s1, recovered, other]);

        expect(s1.startUtc).toBe(at(0));
        expect(other.startUtc).toBe(SPOOF_T0 + 90);
        expect(plan.unplaced).toBe(1);
    });

    describe("when two days end with the same evidence", () => {
        const DAY = 86_400;
        const scene = () => {
            const days = [0, DAY].map((offset, i) => {
                const day = clip({
                    name: `D${i + 1}.MP4`,
                    startUtc: at(offset),
                    seconds: [...realSeconds(at(offset), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
                });
                day.sequence = 12;
                return day;
            });
            const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
            s1.sequence = 13;
            return { days, s1 };
        };

        it.each([0, 1])("lets the picture pick the day (%i)", async (index) => {
            const { days, s1 } = scene();
            await repair([...days, s1], trueOrder([days[index]!, s1]));
            expect(s1.startUtc).toBe(at(index * DAY + 60));
        });

        it("places nothing when the picture cannot tell", async () => {
            const { days, s1 } = scene();
            const plan = await repair([...days, s1]);
            expect(plan).toEqual({ placements: new Map(), unplaced: 1 });
        });
    });

    it("gives a file that follows a picture to the day that matches best", async () => {
        const days = [0, 86_400].map((offset, i) =>
            clip({ name: `D${i + 1}.MP4`, startUtc: at(offset), seconds: realSeconds(at(offset)) }),
        );
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        await repair([...days, s1], async (previous) => (previous === days[0] ? 0.88 : 0.98));
        expect(s1.startUtc).toBe(at(86_460));
    });

    it.each([
        ["no", 60, false],
        ["too little", 75, false],
        ["enough", 120, true],
    ])("needs room between normal recordings: %s", async (_room, nextStart, isPlaced) => {
        const a1 = clip({
            name: "A1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const b1 = clip({ name: "B1.MP4", startUtc: at(nextStart), seconds: realSeconds(at(nextStart)) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        await repair([a1, s1, b1]);
        expect(s1.startUtc).toBe(isPlaced ? at(60) : SPOOF_T0);
    });

    it("does not leak a trailing spoofed clock to a cold-start opening edge", async () => {
        // 5 s cold start without fixes, 25 s real GPS, then 30 s spoofed at the end.
        const a1 = clip({
            name: "A1.MP4",
            startUtc: at(60),
            seconds: [...realSeconds(at(65), 25), ...spoofSeconds(SPOOF_T0, 30)],
        });
        // Fake clock happens to end where A1's trailing spoofing starts.
        const unrelated = clip({ name: "X.MP4", startUtc: SPOOF_T0 - 60, seconds: spoofSeconds(SPOOF_T0 - 60) });
        const plan = await repair([a1, unrelated]);
        expect(plan.placements.size).toBe(0);
        expect(unrelated.startUtc).toBe(SPOOF_T0 - 60);
    });

    it("does not leak a leading spoofed clock to a trailing signal dropout", async () => {
        // 30 s spoofed at start, 25 s real GPS, then 5 s signal lost at the end.
        const recovered = clip({
            name: "R.MP4",
            startUtc: at(60),
            seconds: [...spoofSeconds(SPOOF_T0, 30), ...realSeconds(at(90), 25)],
        });
        // Fake clock happens to start where R's leading spoofing ended.
        const unrelated = clip({ name: "X.MP4", startUtc: SPOOF_T0 + 30, seconds: spoofSeconds(SPOOF_T0 + 30) });
        const plan = await repair([recovered, unrelated]);
        expect(plan.placements.size).toBe(0);
        expect(unrelated.startUtc).toBe(SPOOF_T0 + 30);
    });

    it("asks for a new plan once GPS, metadata or normal anchors change", async () => {
        const a1 = clip({
            name: "A1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        a1.metadataReady = false;
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: [] });
        clockPass([a1, s1]);
        const before = gpsSpoofPlanKey([a1, s1]);
        clockPass([a1, s1]);
        expect(gpsSpoofPlanKey([a1, s1]), "stable across clock passes").toBe(before);

        a1.metadataReady = true;
        const afterMetadata = gpsSpoofPlanKey([a1, s1]);
        expect(afterMetadata, "changes when an anchor finishes metadata").not.toBe(before);

        const b1 = clip({ name: "B1.MP4", startUtc: at(120), seconds: realSeconds(at(120)) });
        expect(gpsSpoofPlanKey([a1, s1, b1]), "changes when a normal anchor is added").not.toBe(afterMetadata);

        await repair([a1, s1]);
        expect(gpsSpoofPlanKey([a1, s1]), "stable after applying placements").toBe(afterMetadata);

        s1.records = clip({ name: "S1.MP4", startUtc: 0, seconds: realSeconds(at(0)) }).records;
        expect(gpsSpoofPlanKey([a1, s1]), "changes when deferred GPS arrives").not.toBe(afterMetadata);

        const beforeTz = gpsSpoofPlanKey([a1, s1]);
        s1.cameraTzSec = 3 * 3600;
        expect(gpsSpoofPlanKey([a1, s1]), "changes when cameraTzSec updates").not.toBe(beforeTz);
    });

    it("moves another camera's clip with the front clip it was recorded alongside", async () => {
        const a1 = clip({ name: "A1F.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        const s1 = clip({ name: "S1F.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const rear = clip({ name: "S1R.MP4", startUtc: SPOOF_T0 + 1, seconds: [], channel: "rear" });
        // A camera without GPS is spoofed through its file name only.
        await repair([a1, s1, rear], trueOrder([a1, s1]));

        expect(rear.startUtc).toBe(at(61));
        const trips = groupTrips([a1, s1, rear]);
        expect(trips).toHaveLength(1);
        expect(Object.keys(trips[0]!.frames[1]!.channels).sort()).toEqual(["front", "rear"]);
    });

    it("refuses an explicit clock tie when one rival cannot be decoded", async () => {
        const DAY = 86_400;
        const d1 = clip({
            name: "D1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const d2 = clip({
            name: "D2.MP4",
            startUtc: at(DAY),
            seconds: [...realSeconds(at(DAY), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });

        // D2 is undecodable (null); D1 must not win uncontested.
        const plan = await repair([d1, d2, s1], async (previous) => (previous === d1 ? 0.96 : null));
        expect(plan).toEqual({ placements: new Map(), unplaced: 1 });
    });

    it("does not let a later day's replayed fake clock cut off an earlier chain or delete its head", async () => {
        const DAY = 86_400;
        const a1 = clip({
            name: "A1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        // Clock jumped on Day 1: S2 links to S1 by picture.
        const s2 = clip({ name: "S2.MP4", startUtc: SPOOF_T0 - 3000, seconds: spoofSeconds(SPOOF_T0 - 3000) });
        // Day 2 replays the exact same fake minutes and recovers in r2.
        const sDay2 = clip({ name: "SD2.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const rDay2 = clip({
            name: "RD2.MP4",
            startUtc: at(DAY + 60),
            seconds: [...spoofSeconds(SPOOF_T0 + 60, 30), ...realSeconds(at(DAY + 90), 30)],
        });

        const order1 = [a1, s1, s2];
        const order2 = [sDay2, rDay2];
        const follows = (order: readonly VideoCandidate[], previous: VideoCandidate, next: VideoCandidate) => {
            const index = order.indexOf(previous);
            return index >= 0 && order[index + 1] === next;
        };
        const plan = await repair([a1, s1, s2, sDay2, rDay2], async (previous, next) =>
            follows(order1, previous, next) || follows(order2, previous, next) ? 0.97 : 0.55,
        );

        expect(plan.unplaced).toBe(0);
        expect([s1.startUtc, s2.startUtc]).toEqual([at(60), at(120)]);
        expect(sDay2.startUtc).toBe(at(DAY));
    });

    it("does not let a chain's own anchor tail compete against its already-chained clip", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const s2 = clip({ name: "S2.MP4", startUtc: SPOOF_T0 - 3000, seconds: spoofSeconds(SPOOF_T0 - 3000) });

        // Uniform road / traffic light: A1 clearly picks S1 first (0.99 vs 0.92),
        // then on S2, A1 looks within 0.03 of S1 (0.92 vs 0.95) and must not rival it.
        const plan = await repair([a1, s1, s2], async (previous, next) => {
            if (previous === a1 && next === s1) return 0.99;
            if (previous === s1 && next === s2) return 0.95;
            if (previous === a1 && next === s2) return 0.92;
            return 0.5;
        });

        expect(plan.unplaced).toBe(0);
        expect([s1.startUtc, s2.startUtc]).toEqual([at(60), at(120)]);
    });

    it("refuses to guess a rear camera's day when two placed front clips share the same fake time", async () => {
        const DAY = 86_400;
        const d1 = clip({ name: "D1F.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        const d2 = clip({ name: "D2F.MP4", startUtc: at(DAY), seconds: realSeconds(at(DAY)) });
        const s1 = clip({ name: "S1F.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const s2 = clip({ name: "S2F.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const rear = clip({ name: "S2R.MP4", startUtc: SPOOF_T0, seconds: [], channel: "rear" });

        const plan = await repair([d1, d2, s1, s2, rear], async (previous, next) => {
            if (previous === d1 && next === s1) return 0.97;
            if (previous === d2 && next === s2) return 0.97;
            return 0.55;
        });

        expect(s1.startUtc).toBe(at(60));
        expect(s2.startUtc).toBe(at(DAY + 60));
        expect(rear.startUtc, "ambiguous rear clip stays unplaced").toBe(SPOOF_T0);
        expect(plan.unplaced).toBe(1);
    });

    it("moves a GPS-less rear clip alongside its recovered spoofed-name front twin", async () => {
        const fakeStart = SPOOF_T0 + 25;
        const front = clip({
            name: "RF.MP4",
            startUtc: at(0),
            seconds: [...spoofSeconds(fakeStart, 30), ...realSeconds(at(30), 30)],
        });
        const rear = clip({ name: "RR.MP4", startUtc: fakeStart + 1, seconds: [], channel: "rear" });
        const names = new Map([
            [front.file, fakeStart],
            [rear.file, fakeStart + 1],
        ]);
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([front, rear], (candidate) => new Date(names.get(candidate.file)! * 1000));
        placeGpsSpoofCandidates([front, rear]);
        const plan = await planGpsSpoofRepair([front, rear], { cutoffUnix: CUTOFF, continuity: async () => null });
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: plan.placements });
        markGpsSpoofCandidates([front, rear], (candidate) => new Date(names.get(candidate.file)! * 1000));
        placeGpsSpoofCandidates([front, rear]);

        expect(plan.unplaced).toBe(0);
        expect(rear.startUtc).toBe(at(1));
        expect(groupTrips([front, rear])).toHaveLength(1);
    });

    it("keeps the open end of an earlier placed chain competing against a later anchor", async () => {
        const DAY = 86_400;
        // Day 1 tail T1 chains S1 (ending at fake SPOOF_T0 + 60 / seq 10).
        // Day 2 tail T2 also ends at fake SPOOF_T0 + 60 / seq 10.
        // S_ambig starts at SPOOF_T0 + 60 / seq 11 and ties between S1 and T2.
        const t1 = clip({
            name: "T1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        t1.sequence = 9;
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        s1.sequence = 10;
        const t2 = clip({
            name: "T2.MP4",
            startUtc: at(DAY),
            seconds: [...realSeconds(at(DAY), 30), ...spoofSeconds(SPOOF_T0 + 30, 30)],
        });
        t2.sequence = 10;
        const sAmbig = clip({ name: "SA.MP4", startUtc: SPOOF_T0 + 60, seconds: spoofSeconds(SPOOF_T0 + 60) });
        sAmbig.sequence = 11;

        const plan = await repair([t1, s1, t2, sAmbig], async (previous, next) => {
            if (previous === t1 && next === s1) return 0.99;
            if (previous === s1 && next === sAmbig) return 0.92;
            if (previous === t2 && next === sAmbig) return 0.9;
            return 0.5;
        });

        expect(s1.startUtc).toBe(at(60));
        expect(sAmbig.startUtc, "ambiguous clip is not handed to T2 without beating S1").toBe(SPOOF_T0 + 60);
        expect(plan.unplaced).toBe(1);
    });

    it("keeps the open start of an earlier backward chain competing against a later head", async () => {
        const DAY = 86_400;
        // Day 1 head H1 prepends S1 (starting at fake SPOOF_T0 / seq 20).
        // Day 2 head H2 also starts at fake SPOOF_T0 / seq 20.
        // S_ambig ends at SPOOF_T0 / seq 19 and ties between S1 and H2.
        const sAmbig = clip({ name: "SA.MP4", startUtc: SPOOF_T0 - 60, seconds: spoofSeconds(SPOOF_T0 - 60) });
        sAmbig.sequence = 19;
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        s1.sequence = 20;
        const h1 = clip({
            name: "H1.MP4",
            startUtc: at(120),
            seconds: [...spoofSeconds(SPOOF_T0 + 60, 30), ...realSeconds(at(150), 30)],
        });
        h1.sequence = 21;
        const h2 = clip({
            name: "H2.MP4",
            startUtc: at(DAY + 120),
            seconds: [...spoofSeconds(SPOOF_T0, 30), ...realSeconds(at(DAY + 150), 30)],
        });
        h2.sequence = 20;

        const plan = await repair([sAmbig, s1, h1, h2], async (previous, next) => {
            if (previous === s1 && next === h1) return 0.99;
            if (previous === sAmbig && next === s1) return 0.92;
            if (previous === sAmbig && next === h2) return 0.9;
            return 0.5;
        });

        expect(s1.startUtc).toBe(at(60));
        expect(sAmbig.startUtc, "ambiguous clip is not handed to H2 without beating S1").toBe(SPOOF_T0 - 60);
        expect(plan.unplaced).toBe(1);
    });

    it("places a third camera when both front and rear recovered GPS for the same moment", async () => {
        const fakeStart = SPOOF_T0 + 25;
        const front = clip({
            name: "RF.MP4",
            startUtc: at(0),
            seconds: [...spoofSeconds(fakeStart, 30), ...realSeconds(at(30), 30)],
            channel: "front",
        });
        const rear = clip({
            name: "RR.MP4",
            startUtc: at(0),
            seconds: [...spoofSeconds(fakeStart, 30), ...realSeconds(at(30), 30)],
            channel: "rear",
        });
        const interior = clip({
            name: "RI.MP4",
            startUtc: fakeStart,
            seconds: [],
            channel: "interior",
        });
        const names = new Map([
            [front.file, fakeStart],
            [rear.file, fakeStart],
            [interior.file, fakeStart],
        ]);
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([front, rear, interior], (c) => new Date(names.get(c.file)! * 1000));
        placeGpsSpoofCandidates([front, rear, interior]);
        const plan = await planGpsSpoofRepair([front, rear, interior], {
            cutoffUnix: CUTOFF,
            continuity: async () => null,
        });
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: plan.placements });
        markGpsSpoofCandidates([front, rear, interior], (c) => new Date(names.get(c.file)! * 1000));
        placeGpsSpoofCandidates([front, rear, interior]);

        expect(plan.unplaced).toBe(0);
        expect(interior.startUtc).toBe(at(0));
    });

    it("refuses to stack a primary-channel clip from another day onto an already occupied slot", async () => {
        const fakeStart = SPOOF_T0;
        const t1 = clip({
            name: "T1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(fakeStart - 30, 30)],
            channel: "front",
        });
        const s1Front = clip({
            name: "S1F.MP4",
            startUtc: fakeStart,
            seconds: spoofSeconds(fakeStart),
            channel: "front",
        });
        const s1Rear = clip({
            name: "S1R.MP4",
            startUtc: at(60),
            seconds: [...spoofSeconds(fakeStart, 30), ...realSeconds(at(90), 30)],
            channel: "rear",
        });
        // Unplaced front clip from another day carrying the same replayed fake clock.
        const s2Front = clip({
            name: "S2F.MP4",
            startUtc: fakeStart,
            seconds: spoofSeconds(fakeStart),
            channel: "front",
        });
        const names = new Map([
            [t1.file, at(0)],
            [s1Front.file, fakeStart],
            [s1Rear.file, fakeStart],
            [s2Front.file, fakeStart],
        ]);
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([t1, s1Front, s1Rear, s2Front], (c) => new Date(names.get(c.file)! * 1000));
        placeGpsSpoofCandidates([t1, s1Front, s1Rear, s2Front]);
        const plan = await planGpsSpoofRepair([t1, s1Front, s1Rear, s2Front], {
            cutoffUnix: CUTOFF,
            continuity: async (previous, next) => (previous === t1 && next === s1Front ? 0.98 : 0.5),
        });
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: plan.placements });
        markGpsSpoofCandidates([t1, s1Front, s1Rear, s2Front], (c) => new Date(names.get(c.file)! * 1000));
        placeGpsSpoofCandidates([t1, s1Front, s1Rear, s2Front]);

        expect(s1Front.startUtc).toBe(at(60));
        expect(s2Front.startUtc, "does not overwrite s1Front via s1Rear").toBe(fakeStart);
        expect(plan.unplaced).toBe(1);
    });

    it("does not retire a distant return head or ignore a better predecessor before it", async () => {
        // T1 chains S1 (ending at at(120)). H1 starts 15 minutes later (at(1020))
        // with S2 directly preceding H1 by fake clock. Even if S1 and H1 look
        // similar (parked facing the same scene), S2 beats S1 for H1 and H1
        // stays available for the backward pass.
        const t1 = clip({
            name: "T1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const s2 = clip({ name: "S2.MP4", startUtc: SPOOF_T0 + 500, seconds: spoofSeconds(SPOOF_T0 + 500) });
        const h1 = clip({
            name: "H1.MP4",
            startUtc: at(1020),
            seconds: [...spoofSeconds(SPOOF_T0 + 560, 30), ...realSeconds(at(1050), 30)],
        });

        const plan = await repair([t1, s1, s2, h1], async (previous, next) => {
            if (previous === s1 && next === h1) return 0.87;
            if (previous === s2 && next === h1) return 0.96;
            return 0.5;
        });

        expect(plan.unplaced).toBe(0);
        expect(s1.startUtc).toBe(at(60));
        expect(s2.startUtc).toBe(at(960));
    });

    it("does not let a losing clock-tie candidate bypass picture checks after the winner is rejected", async () => {
        const DAY = 86_400;
        const t1 = clip({
            name: "T1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const t2 = clip({
            name: "T2.MP4",
            startUtc: at(DAY),
            seconds: [...realSeconds(at(DAY), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        // Both sA and sB match T1's fake clock; sA belongs to T2, sB belongs to neither.
        const sA = clip({ name: "SA.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const sB = clip({ name: "SB.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });

        const plan = await repair([t1, t2, sA, sB], async (previous, next) => {
            if (previous === t1 && next === sA) return 0.88;
            if (previous === t2 && next === sA) return 0.97;
            return 0.4;
        });

        expect(sA.startUtc).toBe(at(DAY + 60));
        expect(sB.startUtc, "rejected tie loser still needs picture support").toBe(SPOOF_T0);
        expect(plan.unplaced).toBe(1);
    });

    it("does not snap spoofed parking or timelapse clips onto a repaired driving clip", async () => {
        const a1 = clip({
            name: "A1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const b1 = clip({ name: "B1.MP4", startUtc: at(120), seconds: realSeconds(at(120)) });
        const parked = clip({ name: "P1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        parked.recordingMode = "parking";
        const timelapse = clip({ name: "TL1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        timelapse.isTimelapse = true;

        const plan = await repair([a1, s1, b1, parked, timelapse]);

        expect(s1.startUtc).toBe(at(60));
        expect(parked.startUtc, "parking clip is not stacked onto driving clip").toBe(SPOOF_T0);
        expect(timelapse.startUtc, "timelapse clip is not stacked onto driving clip").toBe(SPOOF_T0);
        expect(plan.unplaced).toBe(2);
        // The repaired drive stays intact instead of being split by parked/timelapse.
        expect(groupTrips([a1, s1, b1])).toHaveLength(1);
    });

    it("refuses a picture-only match when an explicit clock rival cannot be decoded", async () => {
        const DAY = 86_400;
        // Forward: T1 (Day 1) has no fake clock link to s1, while T2 (Day 2) has a
        // direct fake clock link to s1 and cannot be decoded (returns null). T1 must
        // not steal s1 on Day 1; T2 gets s1 by its uncontested fake clock.
        const t1 = clip({ name: "T1.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        const t2 = clip({
            name: "T2.MP4",
            startUtc: at(DAY),
            seconds: [...realSeconds(at(DAY), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const forward = await repair([t1, t2, s1], async (previous, next) => {
            if (previous === t1 && next === s1) return 0.96;
            if (previous === t2 && next === s1) return null;
            return 0.4;
        });
        expect(s1.startUtc, "T1 picture match does not steal s1 from undecodable clock rival T2").toBe(at(DAY + 60));
        expect(forward.unplaced).toBe(0);

        // Backward: H1 (Day 1) has no fake clock link to s2, while H2 (Day 2) directly
        // follows s2 by fake clock and cannot be decoded (returns null). H1 must not
        // steal s2; H2 gets s2 by its uncontested fake clock.
        const s2 = clip({ name: "S2.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const h1 = clip({ name: "H1.MP4", startUtc: at(120), seconds: realSeconds(at(120)) });
        const h2 = clip({
            name: "H2.MP4",
            startUtc: at(DAY + 120),
            seconds: [...spoofSeconds(SPOOF_T0 + 60, 30), ...realSeconds(at(DAY + 150), 30)],
        });
        const backward = await repair([s2, h1, h2], async (previous, next) => {
            if (previous === s2 && next === h1) return 0.96;
            if (previous === s2 && next === h2) return null;
            return 0.4;
        });
        expect(s2.startUtc, "H1 picture match does not steal s2 from undecodable clock rival H2").toBe(at(DAY + 60));
        expect(backward.unplaced).toBe(0);
    });

    it("refuses to place a short clip completely inside an already occupied recording slot", async () => {
        // A1 ends at at(60), A2 immediately follows at at(60..120) — zero room after A1.
        // A short 4 s spoofed clip (shorter than REAL_SEAM_TOLERANCE_SEC = 5) must
        // not slip inside A2 even if its fake clock continues A1.
        const a1 = clip({
            name: "A1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const a2 = clip({ name: "A2.MP4", startUtc: at(60), seconds: realSeconds(at(60)) });
        const shortSpoofed = clip({
            name: "SHORT.MP4",
            startUtc: SPOOF_T0,
            durationSec: 4,
            seconds: spoofSeconds(SPOOF_T0, 4),
        });

        const plan = await repair([a1, a2, shortSpoofed]);
        expect(shortSpoofed.startUtc).toBe(SPOOF_T0);
        expect(plan.unplaced).toBe(1);
    });

    it("picks a channel with stream clips when the senior channel only has non-stream spoofed clips", async () => {
        // Front only has a spoofed parking clip; rear has a normal drive + spoofed loop clip.
        const frontParked = clip({
            name: "PF.MP4",
            startUtc: SPOOF_T0,
            seconds: spoofSeconds(SPOOF_T0),
            channel: "front",
        });
        frontParked.recordingMode = "parking";
        const rearNormal = clip({
            name: "R1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
            channel: "rear",
        });
        const rearSpoofed = clip({
            name: "R2.MP4",
            startUtc: SPOOF_T0,
            seconds: spoofSeconds(SPOOF_T0),
            channel: "rear",
        });

        const plan = await repair([frontParked, rearNormal, rearSpoofed]);
        expect(rearSpoofed.startUtc, "rear loop clip is still chained").toBe(at(60));
        expect(frontParked.startUtc).toBe(SPOOF_T0);
        expect(plan.unplaced).toBe(1);
    });

    it("does not decode frames against unrelated pool clips when a clock-linked chain cleanly reaches its return head", async () => {
        const a1 = clip({
            name: "A1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const b1 = clip({ name: "B1.MP4", startUtc: at(124), seconds: realSeconds(at(124)) });
        // Unrelated 60 s spoofed clip from another day sitting in the pool.
        const unrelated = clip({
            name: "U1.MP4",
            startUtc: SPOOF_T0 + 7200,
            seconds: spoofSeconds(SPOOF_T0 + 7200),
        });

        let checkedReturn = false;
        const plan = await repair([a1, s1, b1, unrelated], async (_previous, next) => {
            if (next === b1) checkedReturn = true;
            return null;
        });

        // s1 spreads the 4 s slack across both seams (2 s each) without picture checks on b1.
        expect(s1.startUtc).toBe(at(62));
        expect(unrelated.startUtc).toBe(SPOOF_T0 + 7200);
        expect(plan.unplaced).toBe(1);
        expect(checkedReturn, "occupied chain slot is excluded from isBestReturn rivals").toBe(false);
    });

    it("retires a consumed tail from openTails once its chain closes onto a return head", async () => {
        // Day 1: a1 [0..60] -> s1 [62..122] -> b1 [124..184] (seam = 2 s, closed).
        // Day 2: a2 [DAY..DAY+60] -> sShort (3 s, continuing both a1 and a2 by fake clock).
        // Because a1 is already consumed and closed, it must not compete with a2 for sShort.
        const DAY = 86_400;
        const a1 = clip({
            name: "A1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const b1 = clip({ name: "B1.MP4", startUtc: at(124), seconds: realSeconds(at(124)) });
        const a2 = clip({
            name: "A2.MP4",
            startUtc: at(DAY),
            seconds: [...realSeconds(at(DAY), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const sShort = clip({
            name: "SS.MP4",
            startUtc: SPOOF_T0,
            durationSec: 3,
            seconds: spoofSeconds(SPOOF_T0, 3),
        });

        const plan = await repair([a1, s1, b1, a2, sShort], async (previous, next) => {
            if (previous === a1 && next === s1) return 0.99;
            if (previous === s1 && next === b1) return 0.98;
            if (previous === a2 && next === sShort) return 0.95;
            if (previous === a1 && next === sShort) return 0.94;
            return 0.4;
        });

        expect(s1.startUtc).toBe(at(62));
        expect(sShort.startUtc, "consumed closed a1 does not rival a2 for sShort").toBe(at(DAY + 60));
        expect(plan.unplaced).toBe(0);
    });

    it("does not pull a rejected front or stray mid-clip rear loop clip in via sibling placement", async () => {
        const a1 = clip({
            name: "A1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
            channel: "front",
        });
        const f1 = clip({ name: "F1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0), channel: "front" });
        // Rejected front loop clip 55 s into F1 (|55 - 59| = 4 > CLOCK_SEAM_TOLERANCE_SEC = 3,
        // fails picture check, yet inside 0..60 and within 5 s overlap tolerance of F1's end).
        const fStray = clip({
            name: "FS.MP4",
            startUtc: SPOOF_T0 + 55,
            seconds: spoofSeconds(SPOOF_T0 + 55),
            channel: "front",
        });
        // Stray rear loop clip 30 s into F1 (outside SIBLING_SNAP_SEC = 15).
        const rStray = clip({
            name: "RS.MP4",
            startUtc: SPOOF_T0 + 30,
            seconds: spoofSeconds(SPOOF_T0 + 30),
            channel: "rear",
        });

        const plan = await repair([a1, f1, fStray, rStray], async () => 0.4);
        expect(f1.startUtc).toBe(at(60));
        expect(fStray.startUtc, "rejected primary loop clip stays unplaced").toBe(SPOOF_T0 + 55);
        expect(rStray.startUtc, "mid-clip stray rear loop clip stays unplaced").toBe(SPOOF_T0 + 30);
        expect(plan.unplaced).toBe(2);
    });

    it("does not adopt a shifted stray front clip onto a recovered rear twin whose front twin already exists", async () => {
        const fakeStart = SPOOF_T0;
        const a1 = clip({
            name: "A1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(fakeStart - 30, 30)],
            channel: "front",
        });
        // Short 16 s front + rear pair at at(60..76); stray front clip shifted by +11 s
        // (|11 - 15| = 4 > CLOCK_SEAM_TOLERANCE_SEC, within SIBLING_SNAP_SEC = 15, and
        // only overlapping f1 by 5 s <= 5 s) must be rejected because r1 already has f1.
        const f1 = clip({
            name: "F1.MP4",
            startUtc: fakeStart,
            durationSec: 16,
            seconds: spoofSeconds(fakeStart, 16),
            channel: "front",
        });
        const r1 = clip({
            name: "R1.MP4",
            startUtc: at(60),
            durationSec: 16,
            seconds: [...spoofSeconds(fakeStart, 8), ...realSeconds(at(68), 8)],
            channel: "rear",
        });
        const fStray = clip({
            name: "FS.MP4",
            startUtc: fakeStart + 11,
            durationSec: 60,
            seconds: spoofSeconds(fakeStart + 11),
            channel: "front",
        });
        const names = new Map([
            [a1.file, at(0)],
            [f1.file, fakeStart],
            [r1.file, fakeStart],
            [fStray.file, fakeStart + 11],
        ]);
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([a1, f1, r1, fStray], (c) => new Date(names.get(c.file)! * 1000));
        placeGpsSpoofCandidates([a1, f1, r1, fStray]);
        const plan = await planGpsSpoofRepair([a1, f1, r1, fStray], {
            cutoffUnix: CUTOFF,
            continuity: async () => 0.4,
        });
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: plan.placements });
        markGpsSpoofCandidates([a1, f1, r1, fStray], (c) => new Date(names.get(c.file)! * 1000));
        placeGpsSpoofCandidates([a1, f1, r1, fStray]);

        expect(f1.startUtc).toBe(at(60));
        expect(fStray.startUtc, "r1 already has front twin f1 at at(60)").toBe(fakeStart + 11);
        expect(plan.unplaced).toBe(1);
    });

    it("resolves competing rear siblings independently of file order using sequence or refusing ties", async () => {
        const a1 = clip({
            name: "A1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
            channel: "front",
        });
        a1.sequence = 9;
        const f1 = clip({ name: "2028_0308_140000_000010F.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        f1.sequence = 10;
        // Stray rear clip from another day appears BEFORE the true twin in array order.
        const strayRear = clip({
            name: "2028_0308_140000_000005R.MP4",
            startUtc: SPOOF_T0,
            seconds: spoofSeconds(SPOOF_T0),
            channel: "rear",
        });
        strayRear.sequence = 5;
        const trueRear = clip({
            name: "2028_0308_140000_000010R.MP4",
            startUtc: SPOOF_T0,
            seconds: spoofSeconds(SPOOF_T0),
            channel: "rear",
        });
        trueRear.sequence = 10;

        const withSeq = await repair([a1, f1, strayRear, trueRear]);
        expect(f1.startUtc).toBe(at(60));
        expect(trueRear.startUtc, "sequence-matching rear twin wins regardless of order").toBe(at(60));
        expect(strayRear.startUtc, "wrong-sequence stray rear stays unplaced").toBe(SPOOF_T0);
        expect(withSeq.unplaced).toBe(1);

        // Without distinguishing sequence numbers, two rear clips claiming the same
        // owner are refused symmetrically instead of letting the first one steal the slot.
        const a2 = clip({
            name: "A2.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
            channel: "front",
        });
        const f2 = clip({ name: "F2.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0), channel: "front" });
        const rearA = clip({ name: "RA.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0), channel: "rear" });
        const rearB = clip({ name: "RB.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0), channel: "rear" });
        const tie = await repair([a2, f2, rearA, rearB]);
        expect(f2.startUtc).toBe(at(60));
        expect(rearA.startUtc).toBe(SPOOF_T0);
        expect(rearB.startUtc).toBe(SPOOF_T0);
        expect(tie.unplaced).toBe(2);
    });

    it("keeps valid sequence-matched rear pairs when a stray clip bridges them or rear jitter exceeds 5 s", async () => {
        const a1 = clip({
            name: "A1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
            channel: "front",
        });
        a1.sequence = 10;
        const f1 = clip({
            name: "2028_0308_140000_000011F.MP4",
            startUtc: SPOOF_T0,
            seconds: spoofSeconds(SPOOF_T0),
            channel: "front",
        });
        f1.sequence = 11;
        const f2 = clip({
            name: "2028_0308_140100_000012F.MP4",
            startUtc: SPOOF_T0 + 60,
            seconds: spoofSeconds(SPOOF_T0 + 60),
            channel: "front",
        });
        f2.sequence = 12;
        const r1 = clip({
            name: "2028_0308_140008_000011R.MP4",
            startUtc: SPOOF_T0 + 8,
            seconds: spoofSeconds(SPOOF_T0 + 8),
            channel: "rear",
        });
        r1.sequence = 11;
        const r2 = clip({
            name: "2028_0308_140100_000012R.MP4",
            startUtc: SPOOF_T0 + 60,
            seconds: spoofSeconds(SPOOF_T0 + 60),
            channel: "rear",
        });
        r2.sequence = 12;
        // Stray rear clip overlapping both r1 and r2 must not bridge and discard them.
        const rStray = clip({
            name: "2028_0308_140010_000999R.MP4",
            startUtc: SPOOF_T0 + 10,
            seconds: spoofSeconds(SPOOF_T0 + 10),
            channel: "rear",
        });
        rStray.sequence = 999;

        const plan = await repair([a1, f1, f2, rStray, r1, r2]);
        expect(f1.startUtc).toBe(at(60));
        expect(f2.startUtc).toBe(at(120));
        expect(r1.startUtc, "sequence-matched r1 survives 8 s jitter and stray bridge").toBe(at(68));
        expect(r2.startUtc, "sequence-matched r2 survives stray bridge").toBe(at(120));
        expect(rStray.startUtc, "stray clip stays unplaced").toBe(SPOOF_T0 + 10);
        expect(plan.unplaced).toBe(1);
    });

    it("rejects with AbortError if cancelled during the final continuity check", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([a1, s1], reportedTime);
        placeGpsSpoofCandidates([a1, s1]);
        const controller = new AbortController();

        await expect(
            planGpsSpoofRepair([a1, s1], {
                cutoffUnix: CUTOFF,
                signal: controller.signal,
                continuity: async () => {
                    controller.abort();
                    return 0.97;
                },
            }),
        ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("does not place an ambiguous nameless backward-jump clip by fabricated start/end clock edges", async () => {
        const fakeJump = SPOOF_T0 - 3600;
        const a1 = clip({
            name: "A1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(fakeJump - 30, 30)],
            channel: "front",
        });
        // Nameless spoofed clip: first 30 s at SPOOF_T0, then jumps back to fakeJump for 30 s.
        // Sorted by GPS time, startUtc is fakeJump (matching a1's spoofed tail!), yet spoofedClockEdges
        // returns { start: null, end: null } so toUnit must not fabricate clockStart = fakeJump.
        const namelessJump = clip({
            name: "NJ.MP4",
            startUtc: fakeJump,
            seconds: [...spoofSeconds(SPOOF_T0, 30), ...spoofSeconds(fakeJump, 30)],
            channel: "front",
        });
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([a1, namelessJump], (c) => (c === a1 ? new Date(at(0) * 1000) : null));
        placeGpsSpoofCandidates([a1, namelessJump]);
        const plan = await planGpsSpoofRepair([a1, namelessJump], {
            cutoffUnix: CUTOFF,
            continuity: async () => 0.4,
        });
        expect(plan.placements.has(vendorFileKey(namelessJump))).toBe(false);
        expect(plan.unplaced).toBe(1);
    });

    it("never places failed or unread normal loop clips through the event-copy mid-clip path", async () => {
        const a1 = clip({
            name: "A1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
            channel: "front",
        });
        const f1 = clip({ name: "F1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0), channel: "front" });
        const failedLoop = clip({
            name: "F_BAD.MP4",
            startUtc: SPOOF_T0 + 20,
            seconds: spoofSeconds(SPOOF_T0 + 20),
            channel: "front",
        });
        failedLoop.metadataFailed = true;
        const unreadLoop = clip({
            name: "F_UNREAD.MP4",
            startUtc: SPOOF_T0 + 25,
            seconds: spoofSeconds(SPOOF_T0 + 25),
            channel: "front",
        });
        unreadLoop.metadataReady = false;

        const plan = await repair([a1, f1, failedLoop, unreadLoop], async () => 0.4);
        expect(f1.startUtc).toBe(at(60));
        expect(plan.placements.has(vendorFileKey(failedLoop))).toBe(false);
        expect(plan.placements.has(vendorFileKey(unreadLoop))).toBe(false);
        expect(plan.unplaced).toBe(2);
    });

    it("places a 6-15 s skewed rear sibling next to a normal dual-channel clip", async () => {
        const normalFront = clip({
            name: "NF1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
            channel: "front",
        });
        // Normal rear starts 8 s after front (within SIBLING_SNAP_SEC = 15, > REAL_SEAM_TOLERANCE_SEC = 5).
        const normalRear = clip({
            name: "NR1.MP4",
            startUtc: at(8),
            seconds: realSeconds(at(8)),
            channel: "rear",
        });
        const spoofFront = clip({
            name: "SF2.MP4",
            startUtc: SPOOF_T0,
            seconds: spoofSeconds(SPOOF_T0),
            channel: "front",
        });
        const spoofRear = clip({
            name: "SR2.MP4",
            startUtc: SPOOF_T0 + 8,
            seconds: spoofSeconds(SPOOF_T0 + 8),
            channel: "rear",
        });

        const plan = await repair([normalFront, normalRear, spoofFront, spoofRear]);
        expect(spoofFront.startUtc).toBe(at(60));
        expect(spoofRear.startUtc, "skewed rear sibling clears adjacent normal rear").toBe(at(68));
        expect(plan.unplaced).toBe(0);
    });

    it("does not let a lone anchorless spoofed front clip starve normal and spoofed rear loop clips", async () => {
        const loneSpoofFront = clip({
            name: "SF_LONE.MP4",
            startUtc: SPOOF_T0 + 500,
            seconds: spoofSeconds(SPOOF_T0 + 500),
            channel: "front",
        });
        const normalRear = clip({
            name: "NR1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
            channel: "rear",
        });
        const spoofRear = clip({
            name: "SR2.MP4",
            startUtc: SPOOF_T0,
            seconds: spoofSeconds(SPOOF_T0),
            channel: "rear",
        });

        const plan = await repair([loneSpoofFront, normalRear, spoofRear]);
        expect(spoofRear.startUtc, "rear channel chains against its own normal anchor").toBe(at(60));
        expect(loneSpoofFront.startUtc, "anchorless front clip stays unplaced").toBe(SPOOF_T0 + 500);
        expect(plan.unplaced).toBe(1);
    });

    it("does not treat a longer pool clip that swallows a short active chain as a return rival", async () => {
        const tail = clip({ name: "A1.MP4", startUtc: at(0), durationSec: 100, seconds: realSeconds(at(0), 100) });
        // Short 4 s spoofed clip chaining right after `tail` ([100..104]), returning to `head` at 109.
        const shortChain = clip({
            name: "S1.MP4",
            startUtc: SPOOF_T0,
            durationSec: 4,
            seconds: spoofSeconds(SPOOF_T0, 4),
        });
        // Undecodable 10 s linked pool rival: placing it before `head` ([99..109]) would swallow `shortChain` [100..104].
        const rival = clip({
            name: "S2.MP4",
            startUtc: SPOOF_T0 + 400,
            durationSec: 10,
            seconds: spoofSeconds(SPOOF_T0 + 400, 10),
        });
        const head = clip({
            name: "B1.MP4",
            startUtc: at(109),
            durationSec: 60,
            seconds: [...spoofSeconds(SPOOF_T0 + 410, 10), ...realSeconds(at(119), 50)],
        });

        const plan = await repair([tail, shortChain, rival, head], async (previous, next) => {
            if (previous === rival) return null;
            if (previous === tail && next === shortChain) return 0.98;
            if (previous === shortChain && next === head) return 0.98;
            return 0.5;
        });

        expect(plan.placements.has(vendorFileKey(shortChain))).toBe(true);
        // `shortChain` closed the 5 s slack to `head` (capped at MAX_ESTIMATED_SEAM_SEC = 2 s)
        // rather than getting blocked by `rival` and staying at `at(100)`.
        expect(shortChain.startUtc).toBe(at(102));
        expect(plan.placements.has(vendorFileKey(rival))).toBe(false);
    });

    it("never lets a strictly worse clip win uncontested after a contested winner is rejected (forward and backward)", async () => {
        // Forward case: Day 1 and Day 2 tails end on the same replayed fake clock.
        // tail1->s1 (0.96) beats tail1->s2 (0.89), but tail2->s1 (0.95) contests s1.
        // Rejecting s1 must NOT drop s1 from choices and let tail1 steal s2 (0.89) and swap both days.
        const day2Offset = 86_400;
        const tail1 = clip({
            name: "T1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const tail2 = clip({
            name: "T2.MP4",
            startUtc: at(day2Offset),
            seconds: [...realSeconds(at(day2Offset), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const s2 = clip({ name: "S2.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });

        const forwardPlan = await repair([tail1, tail2, s1, s2], async (previous, next) => {
            if (previous === tail1 && next === s1) return 0.96;
            if (previous === tail1 && next === s2) return 0.89;
            if (previous === tail2 && next === s1) return 0.95;
            if (previous === tail2 && next === s2) return 0.82;
            return 0.4;
        });
        expect(forwardPlan.placements.size, "neither day steals the other's clip").toBe(0);
        expect(forwardPlan.unplaced).toBe(2);

        // Symmetric backward case: Day 1 and Day 2 heads open on the same replayed fake clock.
        const head1 = clip({
            name: "H1.MP4",
            startUtc: at(60),
            seconds: [...spoofSeconds(SPOOF_T0 + 60, 30), ...realSeconds(at(90), 30)],
        });
        const head2 = clip({
            name: "H2.MP4",
            startUtc: at(day2Offset + 60),
            seconds: [...spoofSeconds(SPOOF_T0 + 60, 30), ...realSeconds(at(day2Offset + 90), 30)],
        });
        const b1 = clip({ name: "B1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const b2 = clip({ name: "B2.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });

        const backwardPlan = await repair([head1, head2, b1, b2], async (previous, next) => {
            if (previous === b1 && next === head1) return 0.96;
            if (previous === b2 && next === head1) return 0.89;
            if (previous === b1 && next === head2) return 0.95;
            if (previous === b2 && next === head2) return 0.82;
            return 0.4;
        });
        expect(backwardPlan.placements.size, "backward pass does not swap contested clips either").toBe(0);
        expect(backwardPlan.unplaced).toBe(2);
    });

    it("caps seam overlap and preserves intervening normal clips on long spoofed chains", async () => {
        // 30-clip spoofed chain (30 min): unbounded seamTolerance would reach 35 s,
        // letting clip 30 intrude >15 s into an adjacent normal clip (splitting it in
        // groupTrips) and letting hasClearPath skip right over a 60 s intervening normal clip.
        const tail = clip({
            name: "A00.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const chainClips = Array.from({ length: 30 }, (_, index) =>
            clip({
                name: `S${String(index + 1).padStart(2, "0")}.MP4`,
                startUtc: SPOOF_T0 + index * 60,
                seconds: spoofSeconds(SPOOF_T0 + index * 60),
            }),
        );
        // Existing normal drive starts 25 s before clip 30's end (overlap 25 s > 15 s split tolerance).
        const intruder = clip({
            name: "N1.MP4",
            startUtc: at(60 + 29 * 60 + 35),
            seconds: realSeconds(at(60 + 29 * 60 + 35)),
        });
        // Later normal head beyond `intruder`: must NOT be reached across `intruder`.
        const laterHead = clip({
            name: "N2.MP4",
            startUtc: at(60 + 30 * 60 + 50),
            seconds: realSeconds(at(60 + 30 * 60 + 50)),
        });

        const plan = await repair([tail, ...chainClips, intruder, laterHead], async (previous, next) => {
            if (previous === chainClips[28] && next === laterHead) return 0.98;
            return 0.4;
        });

        // Clips 1..29 fit cleanly before `intruder`, while clip 30 (25 s overlap > 15 s) is refused.
        expect(plan.placements.size).toBe(29);
        expect(plan.placements.has(vendorFileKey(chainClips[29]!))).toBe(false);
        expect(plan.unplaced).toBe(1);
    });

    it("does not skip over a short (<= 5 s) normal clip when returning to a later head", async () => {
        const tail = clip({
            name: "T1.MP4",
            startUtc: at(0),
            seconds: [...realSeconds(at(0), 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const s1 = clip({
            name: "S1.MP4",
            startUtc: SPOOF_T0,
            seconds: spoofSeconds(SPOOF_T0),
        });
        // Short 4 s normal clip sitting right at realEnd = at(120) before `laterHead` at at(128).
        const shortNormal = clip({
            name: "M1.MP4",
            startUtc: at(120),
            durationSec: 4,
            seconds: realSeconds(at(120), 4),
        });
        const laterHead = clip({
            name: "H1.MP4",
            startUtc: at(128),
            seconds: [...spoofSeconds(SPOOF_T0 + 60, 10), ...realSeconds(at(138), 50)],
        });

        const plan = await repair([tail, s1, shortNormal, laterHead], async (previous, next) => {
            if (previous === s1 && next === laterHead) return 0.98;
            return 0.4;
        });

        expect(plan.placements.has(vendorFileKey(s1))).toBe(true);
        // `shortNormal` blocks `hasClearPath(120, 128)`, so `s1` closes cleanly onto
        // `shortNormal` at at(60) instead of shifting to at(62) across `shortNormal` toward `laterHead`.
        expect(s1.startUtc).toBe(at(60));
    });

    it("forgets every placement when the repair is off", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: at(0), seconds: realSeconds(at(0)) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        await repair([a1, s1], trueOrder([a1, s1]));
        expect(s1.startUtc).toBe(at(60));

        const reported = s1.gpsSpoof!.reportedStartUtc;
        setGpsSpoofRepair(null);
        s1.startUtc = reported;
        markGpsSpoofCandidates([a1, s1], reportedTime);

        expect(s1.gpsSpoof).toBeUndefined();
        expect(groupTrips([a1, s1])).toHaveLength(2);
    });
});

describe("frame signatures", () => {
    const W = 16;
    const H = 9;
    function frame(pixel: (x: number, y: number) => number): Uint8ClampedArray {
        const data = new Uint8ClampedArray(W * H * 4);
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const value = pixel(x, y);
                data.set([value, value, value, 255], (y * W + x) * 4);
            }
        }
        return data;
    }
    const scene = (x: number, y: number) => (x * 37 + y * 91) % 200;

    it("scores the same picture 1 regardless of exposure", () => {
        const a = frameSignatureFromRgba(frame(scene), W, H)!;
        const b = frameSignatureFromRgba(
            frame((x, y) => scene(x, y) * 0.5 + 30),
            W,
            H,
        )!;
        // Halving 8-bit values rounds a little.
        expect(frameSignatureSimilarity(a, b)).toBeCloseTo(1, 3);
    });

    it("ignores the bonnet and the burned-in caption at the bottom", () => {
        const a = frameSignatureFromRgba(frame(scene), W, H)!;
        const b = frameSignatureFromRgba(
            frame((x, y) => (y >= 7 ? 255 - scene(x, y) : scene(x, y))),
            W,
            H,
        )!;
        expect(frameSignatureSimilarity(a, b)).toBeCloseTo(1, 5);
    });

    it("scores a different picture low", () => {
        const a = frameSignatureFromRgba(frame(scene), W, H)!;
        const b = frameSignatureFromRgba(
            frame((x, y) => (x * 53 + y * 17) % 200),
            W,
            H,
        )!;
        expect(frameSignatureSimilarity(a, b)!).toBeLessThan(0.5);
    });

    it("has no signature for a flat frame", () => {
        expect(
            frameSignatureFromRgba(
                frame(() => 12),
                W,
                H,
            ),
        ).toBeNull();
    });
});
