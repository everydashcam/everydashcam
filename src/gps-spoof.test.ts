import { afterEach, describe, expect, it } from "vitest";
import { NOW_MS, REAL_T0, SPOOF_T0, clip, realSeconds, spoofSeconds } from "./__fixtures__/gps-spoof.js";
import {
    _resetForTests,
    hasSpoofedClock,
    markGpsSpoofCandidates,
    placeGpsSpoofCandidates,
    setGpsSpoofRepair,
    spoofCutoffUnix,
    spoofedClockEdges,
    spoofedStretches,
} from "./gps-spoof.js";
import { usableCandidateRecords } from "./stale-gps.js";
import { rederiveStartUtcForCandidates } from "./trips.js";
import { vendorFileKey } from "./vendor-file-key.js";

const CUTOFF = spoofCutoffUnix(NOW_MS);

afterEach(() => _resetForTests());

describe("hasSpoofedClock", () => {
    it("allows a month of device clock slack", () => {
        expect(CUTOFF).toBe(Date.UTC(2026, 11, 30) / 1000);
    });

    it("finds a spoofed fix, file name or container stamp", () => {
        const real = clip({ name: "A.MP4", startUtc: REAL_T0, seconds: realSeconds(REAL_T0) });
        const spoofed = clip({ name: "S.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0, 1) });
        expect(hasSpoofedClock(real, new Date(REAL_T0 * 1000), CUTOFF)).toBe(false);
        expect(hasSpoofedClock(spoofed, null, CUTOFF)).toBe(true);
        expect(hasSpoofedClock(real, new Date(SPOOF_T0 * 1000), CUTOFF)).toBe(true);
        real.createdUtc = new Date(SPOOF_T0 * 1000);
        expect(hasSpoofedClock(real, null, CUTOFF)).toBe(true);
    });

    it("gives a local-time file name a day of slack past the cutoff", () => {
        const real = clip({ name: "A.MP4", startUtc: REAL_T0, seconds: [] });
        expect(hasSpoofedClock(real, new Date((CUTOFF + 3600) * 1000), CUTOFF)).toBe(false);
    });
});

describe("repair marks", () => {
    it("marks nothing while the repair is off", () => {
        const spoofed = clip({ name: "S.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        markGpsSpoofCandidates([spoofed], () => null);
        expect(spoofed.gpsSpoof).toBeUndefined();
        expect(usableCandidateRecords(spoofed)).toHaveLength(60);
    });

    it("drops only the spoofed fixes of a marked recording", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        const mixed = clip({
            name: "M.MP4",
            startUtc: REAL_T0,
            seconds: [...realSeconds(REAL_T0, 20), ...spoofSeconds(SPOOF_T0, 40)],
        });
        markGpsSpoofCandidates([mixed], () => null);
        expect(usableCandidateRecords(mixed).map((record) => record.unixSeconds)).toEqual(
            realSeconds(REAL_T0, 20).map((second) => ("real" in second ? second.real : 0)),
        );
        expect(mixed.records, "parser records stay intact").toHaveLength(60);
    });

    it("starts a recording at its real file name when only the container stamp is spoofed", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        const mixed = clip({ name: "M.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        mixed.createdUtc = new Date((SPOOF_T0 + 60) * 1000);
        rederiveStartUtcForCandidates([mixed], () => new Date(REAL_T0 * 1000));
        expect(mixed.startUtc).toBe(REAL_T0);
        expect(mixed.gpsSpoof?.reportedStartUtc, "the planner leaves it alone").toBe(REAL_T0);
    });

    it("keeps the fake clock for the planner when the file name is spoofed too", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        const spoofed = clip({ name: "S.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        spoofed.createdUtc = new Date((SPOOF_T0 + 60) * 1000);
        rederiveStartUtcForCandidates([spoofed], () => new Date(SPOOF_T0 * 1000));
        expect(spoofed.startUtc).toBeGreaterThan(CUTOFF);
    });

    it("keeps a real start read after the plan over an older placement", () => {
        const anchor = clip({ name: "A.MP4", startUtc: REAL_T0, seconds: realSeconds(REAL_T0) });
        const late = clip({ name: "S.MP4", startUtc: SPOOF_T0, seconds: [] });
        const names = new Map([
            [anchor.file, REAL_T0],
            [late.file, SPOOF_T0],
        ]);
        const pass = () =>
            rederiveStartUtcForCandidates([anchor, late], (file) => new Date(names.get(file.file)! * 1000));
        const placement = { anchorKey: vendorFileKey(anchor), anchorEdge: "end" as const, offsetSec: 0 };
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map([[vendorFileKey(late), placement]]) });
        pass();
        expect(late.startUtc, "estimated while its GPS is unread").toBe(REAL_T0 + 60);

        late.records = clip({ name: "S.MP4", startUtc: 0, seconds: realSeconds(REAL_T0 + 3600) }).records;
        pass();
        expect(late.startUtc).toBe(REAL_T0 + 3600);
        expect(late.gpsSpoof?.isEstimated).toBe(false);
    });

    it.each([0, 25, 317])(
        "starts a recording with only fake clocks before the fix that recovered it (skew +%is)",
        (skewSec) => {
            setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
            const fakeStart = SPOOF_T0 + skewSec;
            const recovered = clip({
                name: "R.MP4",
                startUtc: fakeStart,
                seconds: [...spoofSeconds(fakeStart, 30), ...realSeconds(REAL_T0 + 30, 30)],
            });
            recovered.createdUtc = new Date((fakeStart + 60) * 1000);
            for (const label of ["first pass", "repeated pass"]) {
                rederiveStartUtcForCandidates([recovered], () => new Date(fakeStart * 1000));
                expect(recovered.startSource, label).toBe("gps");
                expect(recovered.startUtc, label).toBe(REAL_T0);
                expect(recovered.cameraTzSec, `${label} does not poison cameraTzSec`).toBeNull();
            }
        },
    );

    it("does not shift a nameless clip backward when a finalize-stamped createdUtc is spoofed at the end", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        // 30 s of real GPS at start, then 30 s of spoofing at the end; finalize
        // mvhd.creation_time records the spoofed end clock.
        const endedSpoofed = clip({
            name: "INCIDENT.MP4",
            startUtc: REAL_T0,
            seconds: [...realSeconds(REAL_T0, 30), ...spoofSeconds(SPOOF_T0, 30)],
        });
        endedSpoofed.createdUtc = new Date((SPOOF_T0 + 60) * 1000);
        rederiveStartUtcForCandidates([endedSpoofed], () => null);
        expect(endedSpoofed.startSource).toBe("gps");
        expect(endedSpoofed.startUtc).toBe(REAL_T0);
    });

    it("picks the opening spoofed run matching the filename clock when a backward jump adds a later run", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        // Calibrated camera (cameraTzSec = 0 via a normal clip): an exact 1-hour
        // backward jump still unambiguously resolves the opening run.
        const normal = clip({ name: "R1.MP4", startUtc: REAL_T0 - 60, seconds: realSeconds(REAL_T0 - 60) });
        const calibratedJump = clip({
            name: "R2.MP4",
            startUtc: SPOOF_T0,
            seconds: [
                ...spoofSeconds(SPOOF_T0, 25),
                ...realSeconds(REAL_T0 + 25, 30),
                ...spoofSeconds(SPOOF_T0 - 3600, 5),
            ],
        });
        rederiveStartUtcForCandidates([normal, calibratedJump], (c) =>
            c === normal ? new Date((REAL_T0 - 60) * 1000) : new Date(SPOOF_T0 * 1000),
        );
        expect(calibratedJump.cameraTzSec).toBe(0);
        expect(calibratedJump.startSource).toBe("gps");
        expect(calibratedJump.startUtc).toBe(REAL_T0);

        // Uncalibrated camera (cameraTzSec = null): a non-15-minute-grid backward
        // jump resolves unambiguously, whereas an exact +1 h timezone-grid jump
        // in UTC+3 refuses recovery rather than inverting opening and tail runs.
        const uncalibratedNonGrid = clip({
            name: "R2B.MP4",
            startUtc: SPOOF_T0,
            seconds: [
                ...spoofSeconds(SPOOF_T0, 25),
                ...realSeconds(REAL_T0 + 25, 30),
                ...spoofSeconds(SPOOF_T0 - 3723, 5),
            ],
        });
        const tzSec = 3 * 3600;
        const ambiguousGridJump = clip({
            name: "R2C.MP4",
            startUtc: SPOOF_T0 + tzSec,
            seconds: [
                ...spoofSeconds(SPOOF_T0, 25),
                ...realSeconds(REAL_T0 + 25, 30),
                ...spoofSeconds(SPOOF_T0 + 3600, 5),
            ],
        });
        rederiveStartUtcForCandidates([uncalibratedNonGrid], () => new Date(SPOOF_T0 * 1000));
        rederiveStartUtcForCandidates([ambiguousGridJump], () => new Date((SPOOF_T0 + tzSec) * 1000));
        expect(uncalibratedNonGrid.startUtc).toBe(REAL_T0);
        expect(ambiguousGridJump.cameraTzSec).toBeNull();
        expect(ambiguousGridJump.startUtc, "refuses to invert a +1 h UTC+3 jump when cameraTzSec is unknown").toBe(
            REAL_T0 + 25,
        );
    });

    it("picks the timezone-aligned opening run when cameraTzSec is unknown in a positive UTC offset", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        // Camera is in UTC+3 (cameraTzSec = null for a single recovery clip).
        // Opening spoof run starts at SPOOF_T0 (UTC), so filename is SPOOF_T0 + 3 h;
        // a trailing spoof run resumes 55 s later at SPOOF_T0 + 55 (closer in raw
        // seconds to SPOOF_T0 + 3 h, but off the 15-minute timezone grid).
        const tzSec = 3 * 3600;
        const recovered = clip({
            name: "R3.MP4",
            startUtc: SPOOF_T0 + tzSec,
            seconds: [
                ...spoofSeconds(SPOOF_T0, 20),
                ...realSeconds(REAL_T0 + 20, 35),
                ...spoofSeconds(SPOOF_T0 + 55, 5),
            ],
        });
        rederiveStartUtcForCandidates([recovered], () => new Date((SPOOF_T0 + tzSec) * 1000));
        expect(recovered.cameraTzSec).toBeNull();
        expect(recovered.startSource).toBe("gps");
        expect(recovered.startUtc).toBe(REAL_T0);
    });

    it("subtracts a single trailing spoofed run that disagrees with the opening spoofed filename", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        // 10 s silent opening (spoofed filename at SPOOF_T0), 20 s real GPS [REAL_T0+10..REAL_T0+29],
        // then 30 s trailing spoofed run whose clock jumped by an hour + 123 s (not matching filename).
        const recovered = clip({
            name: "R4.MP4",
            startUtc: SPOOF_T0,
            seconds: [...realSeconds(REAL_T0 + 10, 20), ...spoofSeconds(SPOOF_T0 + 3723, 30)],
        });
        rederiveStartUtcForCandidates([recovered], () => new Date(SPOOF_T0 * 1000));
        expect(recovered.startSource).toBe("gps");
        expect(recovered.startUtc).toBe(REAL_T0);
    });

    it("preserves silent opening gaps and subtracts all non-opening spoof runs uniformly", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        // 10 s opening spoof matching filename + 10 s silent dropout + 30 s real GPS + 10 s tail spoof.
        const withSilentTransition = clip({
            name: "R5.MP4",
            startUtc: SPOOF_T0,
            seconds: [
                ...spoofSeconds(SPOOF_T0, 10),
                ...realSeconds(REAL_T0 + 20, 30),
                ...spoofSeconds(SPOOF_T0 + 50, 10),
            ],
        });
        // 15 s silent opening (spoofed filename) + 25 s real GPS + two jumped tail runs (10 s + 10 s).
        const withTwoTailRuns = clip({
            name: "R6.MP4",
            startUtc: SPOOF_T0,
            seconds: [
                ...realSeconds(REAL_T0 + 15, 25),
                ...spoofSeconds(SPOOF_T0 + 500, 10),
                ...spoofSeconds(SPOOF_T0 + 973, 10),
            ],
        });
        rederiveStartUtcForCandidates([withSilentTransition, withTwoTailRuns], () => new Date(SPOOF_T0 * 1000));
        expect(withSilentTransition.startUtc).toBe(REAL_T0);
        expect(withTwoTailRuns.startUtc).toBe(REAL_T0);
    });

    it("keeps opening spoof continuation runs across >2 s dropouts without misclassifying monotonic tail runs", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        // 0..9 s opening spoof + 10..12 s signal dropout + 13..24 s opening spoof continuation + 25..59 s real GPS.
        const withOpeningDropout = clip({
            name: "R7.MP4",
            startUtc: SPOOF_T0,
            seconds: [
                ...spoofSeconds(SPOOF_T0, 10),
                ...spoofSeconds(SPOOF_T0 + 13, 12),
                ...realSeconds(REAL_T0 + 25, 35),
            ],
        });
        // 0..9 s opening spoof + 10..14 s short real GPS + 15..59 s monotonic tail spoof (45 s).
        const withShortRealAndTail = clip({
            name: "R8.MP4",
            startUtc: SPOOF_T0,
            seconds: [
                ...spoofSeconds(SPOOF_T0, 10),
                ...realSeconds(REAL_T0 + 10, 5),
                ...spoofSeconds(SPOOF_T0 + 15, 45),
            ],
        });
        rederiveStartUtcForCandidates([withOpeningDropout, withShortRealAndTail], () => new Date(SPOOF_T0 * 1000));
        expect(withOpeningDropout.startUtc).toBe(REAL_T0);
        expect(withShortRealAndTail.startUtc).toBe(REAL_T0);

        // Internal spoofed stretches sandwiched between real fixes are already counted
        // inside realSpan and must not be subtracted a second time from leadSec.
        const withInternalSpoof = clip({
            name: "R9.MP4",
            startUtc: SPOOF_T0,
            seconds: [
                ...spoofSeconds(SPOOF_T0, 20),
                ...realSeconds(REAL_T0 + 20, 15),
                ...spoofSeconds(SPOOF_T0 + 35, 10),
                ...realSeconds(REAL_T0 + 45, 15),
            ],
        });
        const silentOpeningInternalSpoof = clip({
            name: "R10.MP4",
            startUtc: SPOOF_T0,
            seconds: [
                ...realSeconds(REAL_T0 + 15, 15),
                ...spoofSeconds(SPOOF_T0 + 500, 10),
                ...realSeconds(REAL_T0 + 40, 20),
            ],
        });
        const internalAndTailSpoof = clip({
            name: "R11.MP4",
            startUtc: SPOOF_T0,
            seconds: [
                ...spoofSeconds(SPOOF_T0, 10),
                ...realSeconds(REAL_T0 + 10, 15),
                ...spoofSeconds(SPOOF_T0 + 25, 10),
                ...realSeconds(REAL_T0 + 35, 15),
                ...spoofSeconds(SPOOF_T0 + 50, 10),
            ],
        });
        rederiveStartUtcForCandidates(
            [withInternalSpoof, silentOpeningInternalSpoof, internalAndTailSpoof],
            () => new Date(SPOOF_T0 * 1000),
        );
        expect(withInternalSpoof.startUtc).toBe(REAL_T0);
        expect(silentOpeningInternalSpoof.startUtc).toBe(REAL_T0);
        expect(internalAndTailSpoof.startUtc).toBe(REAL_T0);

        // Once an internal hole is exhausted, subsequent 1-second tail spoof fixes must still be subtracted.
        const exhaustedHolePlus1sTails = clip({
            name: "R12.MP4",
            startUtc: SPOOF_T0,
            seconds: [
                ...realSeconds(REAL_T0 + 15, 15),
                ...spoofSeconds(SPOOF_T0 + 500, 10),
                ...realSeconds(REAL_T0 + 40, 15),
                ...spoofSeconds(SPOOF_T0 + 800, 1),
                ...spoofSeconds(SPOOF_T0 + 810, 1),
                ...spoofSeconds(SPOOF_T0 + 820, 1),
                ...spoofSeconds(SPOOF_T0 + 830, 1),
                ...spoofSeconds(SPOOF_T0 + 840, 1),
            ],
        });
        rederiveStartUtcForCandidates([exhaustedHolePlus1sTails], () => new Date(SPOOF_T0 * 1000));
        expect(exhaustedHolePlus1sTails.startUtc).toBe(REAL_T0);

        // Two internal holes (20 s then 5 s) with backward-ordered non-opening runs (4 s before 19 s):
        // best-fit decreasing places both runs into internal holes instead of subtracting 19 s from leadSec.
        const bestFitInternalHoles = clip({
            name: "R13.MP4",
            startUtc: SPOOF_T0,
            seconds: [
                ...realSeconds(REAL_T0 + 15, 5), // [15..19], followed by 20 s internal hole [20..39]
                ...spoofSeconds(SPOOF_T0 + 400, 4), // appears first in sorted runs
                ...realSeconds(REAL_T0 + 40, 5), // [40..44], followed by 5 s internal hole [45..49]
                ...spoofSeconds(SPOOF_T0 + 500, 19), // appears second in sorted runs
                ...realSeconds(REAL_T0 + 50, 10), // [50..59]
            ],
        });
        rederiveStartUtcForCandidates([bestFitInternalHoles], () => new Date(SPOOF_T0 * 1000));
        expect(bestFitInternalHoles.startUtc).toBe(REAL_T0);
    });

    it("detects and ignores a spoofed embeddedStartUtcHint when real filename or GPS exists", () => {
        const spoofedHintOnly = clip({ name: "E1.MP4", startUtc: REAL_T0, seconds: [] });
        spoofedHintOnly.embeddedStartUtcHint = SPOOF_T0;
        expect(hasSpoofedClock(spoofedHintOnly, new Date(REAL_T0 * 1000), CUTOFF)).toBe(true);

        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        const withRealFilename = clip({
            name: "E2.MP4",
            startUtc: SPOOF_T0,
            seconds: spoofSeconds(SPOOF_T0),
        });
        withRealFilename.embeddedStartUtcHint = SPOOF_T0;
        const withRealGps = clip({
            name: "E3.MP4",
            startUtc: SPOOF_T0,
            seconds: realSeconds(REAL_T0),
        });
        withRealGps.embeddedStartUtcHint = SPOOF_T0;
        rederiveStartUtcForCandidates([withRealFilename, withRealGps], (c) =>
            c === withRealFilename ? new Date(REAL_T0 * 1000) : null,
        );
        expect(withRealFilename.startSource).toBe("name");
        expect(withRealFilename.startUtc).toBe(REAL_T0);
        expect(withRealGps.startSource).toBe("gps");
        expect(withRealGps.startUtc).toBe(REAL_T0);
    });

    it("resolves opening and closing edges cleanly across backward fake-clock jumps", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        // Mixed clip (calibrated UTC camera): 25 s opening spoof at SPOOF_T0, 30 s real GPS, 5 s tail spoof at SPOOF_T0 - 3600.
        const mixedJump = clip({
            name: "MJ.MP4",
            startUtc: REAL_T0,
            seconds: [
                ...spoofSeconds(SPOOF_T0, 25),
                ...realSeconds(REAL_T0 + 25, 30),
                ...spoofSeconds(SPOOF_T0 - 3600, 5),
            ],
        });
        mixedJump.cameraTzSec = 0;
        // Fully spoofed clip (calibrated UTC camera) with backward jump and spoofed opening filename.
        const fullJump = clip({
            name: "FJ.MP4",
            startUtc: SPOOF_T0,
            seconds: [...spoofSeconds(SPOOF_T0, 30), ...spoofSeconds(SPOOF_T0 - 3600, 30)],
        });
        fullJump.cameraTzSec = 0;
        // Fully spoofed clip with backward jump and NO filename clue: refuse swapped edges.
        const namelessJump = clip({
            name: "NJ.MP4",
            startUtc: SPOOF_T0,
            seconds: [...spoofSeconds(SPOOF_T0, 30), ...spoofSeconds(SPOOF_T0 - 3600, 30)],
        });
        // Uncalibrated camera (cameraTzSec = null) in UTC+3 with a +1 h forward jump:
        // both runs hit the 15-minute timezone grid, so edges must stay null rather than invert.
        const tzSec = 3 * 3600;
        const unknownTzForwardJump = clip({
            name: "UFJ.MP4",
            startUtc: SPOOF_T0,
            seconds: [...spoofSeconds(SPOOF_T0, 30), ...spoofSeconds(SPOOF_T0 + 3600, 30)],
        });
        const knownTzForwardJump = clip({
            name: "KFJ.MP4",
            startUtc: SPOOF_T0,
            seconds: [...spoofSeconds(SPOOF_T0, 30), ...spoofSeconds(SPOOF_T0 + 3600, 30)],
        });
        knownTzForwardJump.cameraTzSec = tzSec;
        // Long (>= 15 min) clip with unknown timezone and a 15-minute backward jump:
        // both runs hit the 15-minute timezone grid inside durationSec, so edges stay null.
        const longClipGridJump = clip({
            name: "LGJ.MP4",
            startUtc: SPOOF_T0,
            durationSec: 1200,
            seconds: [...spoofSeconds(SPOOF_T0 + 900, 30), ...spoofSeconds(SPOOF_T0, 30)],
        });
        markGpsSpoofCandidates(
            [mixedJump, fullJump, namelessJump, unknownTzForwardJump, knownTzForwardJump, longClipGridJump],
            (c) => {
                if (c === namelessJump) return null;
                if (c === unknownTzForwardJump || c === knownTzForwardJump) return new Date((SPOOF_T0 + tzSec) * 1000);
                if (c === longClipGridJump) return new Date((SPOOF_T0 + 900) * 1000);
                return new Date(SPOOF_T0 * 1000);
            },
        );

        expect(spoofedClockEdges(mixedJump, CUTOFF)).toEqual({ start: SPOOF_T0, end: SPOOF_T0 - 3596 });
        expect(spoofedClockEdges(fullJump, CUTOFF)).toEqual({ start: SPOOF_T0, end: SPOOF_T0 - 3571 });
        expect(spoofedClockEdges(namelessJump, CUTOFF)).toEqual({ start: null, end: null });
        expect(spoofedClockEdges(unknownTzForwardJump, CUTOFF)).toEqual({ start: null, end: null });
        expect(spoofedClockEdges(knownTzForwardJump, CUTOFF)).toEqual({ start: SPOOF_T0, end: SPOOF_T0 + 3629 });
        expect(spoofedClockEdges(longClipGridJump, CUTOFF)).toEqual({ start: null, end: null });

        // Short backward jump inside durationSec: filename disambiguates opening vs closing.
        const shortBackJump = clip({
            name: "SBJ.MP4",
            startUtc: SPOOF_T0,
            seconds: [...spoofSeconds(SPOOF_T0 + 35, 26), ...spoofSeconds(SPOOF_T0, 32)],
        });
        // 3 runs inside durationSec with filename matching a later run: refuse ambiguous closing run.
        const threeRunBackJump = clip({
            name: "TBJ.MP4",
            startUtc: SPOOF_T0,
            seconds: [
                ...spoofSeconds(SPOOF_T0 + 35, 21),
                ...spoofSeconds(SPOOF_T0, 11),
                ...spoofSeconds(SPOOF_T0 + 15, 11),
            ],
        });
        // Normal clip with real filename, 15 s cold-start silence, 24 s real GPS, and a 2-run spoofed tail.
        const coldStartMultiTail = clip({
            name: "CMT.MP4",
            startUtc: REAL_T0,
            seconds: [
                ...realSeconds(REAL_T0 + 15, 25),
                ...spoofSeconds(SPOOF_T0 + 40, 6),
                ...spoofSeconds(SPOOF_T0 + 50, 10),
            ],
        });
        markGpsSpoofCandidates([shortBackJump, threeRunBackJump, coldStartMultiTail], (c) =>
            c === coldStartMultiTail ? new Date(REAL_T0 * 1000) : new Date((SPOOF_T0 + 35) * 1000),
        );
        expect(spoofedClockEdges(shortBackJump, CUTOFF)).toEqual({ start: SPOOF_T0 + 35, end: SPOOF_T0 + 31 });
        expect(spoofedClockEdges(threeRunBackJump, CUTOFF)).toEqual({ start: null, end: null });
        expect(spoofedClockEdges(coldStartMultiTail, CUTOFF)).toEqual({ start: null, end: SPOOF_T0 + 59 });

        // Two close runs whose combined span exceeds both holes (!fitsLead && !fitsTail) must refuse both edges.
        const exceedsBothHoles = clip({
            name: "EBH.MP4",
            startUtc: REAL_T0,
            seconds: [
                ...realSeconds(REAL_T0 + 18, 25),
                ...spoofSeconds(SPOOF_T0, 11),
                ...spoofSeconds(SPOOF_T0 + 15, 11),
            ],
        });
        exceedsBothHoles.createdUtc = new Date((SPOOF_T0 + 60) * 1000);
        // Silent opening (spoofed filename at SPOOF_T0) + real GPS in middle + mismatched tail run fitting both holes.
        const mismatchedTailRun = clip({
            name: "MTR.MP4",
            startUtc: REAL_T0,
            seconds: [...realSeconds(REAL_T0 + 20, 20), ...spoofSeconds(SPOOF_T0 + 3723, 20)],
        });
        markGpsSpoofCandidates([exceedsBothHoles, mismatchedTailRun], (c) =>
            c === exceedsBothHoles ? new Date(REAL_T0 * 1000) : new Date(SPOOF_T0 * 1000),
        );
        expect(spoofedClockEdges(exceedsBothHoles, CUTOFF)).toEqual({ start: null, end: null });
        expect(spoofedClockEdges(mismatchedTailRun, CUTOFF)).toEqual({ start: null, end: null });
    });

    it("refuses unproven edges on normal clips with zero real fixes or internal holes", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        // Normal clip with real filename, 0 real fixes, partial 40 s spoofed burst:
        // spoofed finalize-stamped createdUtc proves only the closing edge, never start.
        const zeroRealWithSpoofedClose = clip({
            name: "2026_0915_100000_F.MP4",
            startUtc: REAL_T0,
            seconds: spoofSeconds(SPOOF_T0, 40),
        });
        zeroRealWithSpoofedClose.createdUtc = new Date((SPOOF_T0 + 40) * 1000);
        // Same partial 40 s spoofed burst with a real createdUtc proves neither edge.
        const zeroRealWithRealClose = clip({
            name: "2026_0915_100100_F.MP4",
            startUtc: REAL_T0 + 60,
            seconds: spoofSeconds(SPOOF_T0 + 60, 40),
        });
        zeroRealWithRealClose.createdUtc = new Date((REAL_T0 + 60) * 1000);
        // Scenario A: real filename + 20 s cold start + real [20..29] + 15 s mid-clip spoof + real [45..59].
        const coldStartMidSpoof = clip({
            name: "2026_0915_100200_F.MP4",
            startUtc: REAL_T0 + 120,
            seconds: [
                ...realSeconds(REAL_T0 + 140, 10),
                ...spoofSeconds(SPOOF_T0 + 120, 15),
                ...realSeconds(REAL_T0 + 165, 15),
            ],
        });
        // Scenario B: real [0..14] + 15 s mid-clip spoof + real [30..39] + 20 s tail dropout, real createdUtc.
        const midSpoofTailDropout = clip({
            name: "2026_0915_100300_F.MP4",
            startUtc: REAL_T0 + 180,
            seconds: [
                ...realSeconds(REAL_T0 + 180, 15),
                ...spoofSeconds(SPOOF_T0 + 180, 15),
                ...realSeconds(REAL_T0 + 210, 10),
            ],
        });
        midSpoofTailDropout.createdUtc = new Date((REAL_T0 + 180) * 1000);

        const all = [zeroRealWithSpoofedClose, zeroRealWithRealClose, coldStartMidSpoof, midSpoofTailDropout];
        markGpsSpoofCandidates(all, (c) => new Date(c.startUtc * 1000));
        expect(spoofedClockEdges(zeroRealWithSpoofedClose, CUTOFF)).toEqual({ start: null, end: SPOOF_T0 + 39 });
        expect(spoofedClockEdges(zeroRealWithRealClose, CUTOFF)).toEqual({ start: null, end: null });
        expect(spoofedClockEdges(coldStartMidSpoof, CUTOFF)).toEqual({ start: null, end: null });
        expect(spoofedClockEdges(midSpoofTailDropout, CUTOFF)).toEqual({ start: null, end: null });

        // Spoofed-clock clips with missing-signal dropouts must not advertise interior fixes as clip edges.
        const spoofedTailLoss = clip({
            name: "STL.MP4",
            startUtc: SPOOF_T0,
            seconds: spoofSeconds(SPOOF_T0, 30),
        });
        const spoofedInteriorNamed = clip({
            name: "SIN.MP4",
            startUtc: SPOOF_T0,
            seconds: spoofSeconds(SPOOF_T0 + 20, 25),
        });
        const spoofedInteriorNameless = clip({
            name: "SIU.MP4",
            startUtc: SPOOF_T0 + 20,
            seconds: spoofSeconds(SPOOF_T0 + 20, 15),
        });
        markGpsSpoofCandidates([spoofedTailLoss, spoofedInteriorNamed, spoofedInteriorNameless], (c) =>
            c === spoofedInteriorNameless ? null : new Date(SPOOF_T0 * 1000),
        );
        expect(spoofedClockEdges(spoofedTailLoss, CUTOFF)).toEqual({ start: SPOOF_T0, end: null });
        expect(spoofedClockEdges(spoofedInteriorNamed, CUTOFF)).toEqual({ start: null, end: null });
        expect(spoofedClockEdges(spoofedInteriorNameless, CUTOFF)).toEqual({ start: null, end: null });

        // Short real burst (realSpan = 4) and single real fix (realSpan = 0) with a
        // 6 s dropout inside a tail spoof stretch must never stamp a tail run onto start.
        const shortRealSplitTail = clip({
            name: "2026_0915_100400_F.MP4",
            startUtc: REAL_T0 + 240,
            seconds: [
                ...realSeconds(REAL_T0 + 255, 5),
                ...spoofSeconds(SPOOF_T0 + 20, 10),
                ...spoofSeconds(SPOOF_T0 + 36, 24),
            ],
        });
        const singleRealSplitTail = clip({
            name: "2026_0915_100500_F.MP4",
            startUtc: REAL_T0 + 300,
            seconds: [
                ...realSeconds(REAL_T0 + 315, 1),
                ...spoofSeconds(SPOOF_T0 + 120, 10),
                ...spoofSeconds(SPOOF_T0 + 136, 24),
            ],
        });
        markGpsSpoofCandidates([shortRealSplitTail, singleRealSplitTail], (c) => new Date(c.startUtc * 1000));
        expect(spoofedClockEdges(shortRealSplitTail, CUTOFF)).toEqual({ start: null, end: SPOOF_T0 + 59 });
        expect(spoofedClockEdges(singleRealSplitTail, CUTOFF)).toEqual({ start: null, end: SPOOF_T0 + 159 });

        // Internal-hole spoof run + tail spoof run on a clip with real start must keep the valid closing edge.
        const internalPlusTail = clip({
            name: "2026_0915_100600_F.MP4",
            startUtc: REAL_T0 + 360,
            seconds: [
                ...realSeconds(REAL_T0 + 360, 11),
                ...spoofSeconds(SPOOF_T0 + 211, 10),
                ...realSeconds(REAL_T0 + 381, 5),
                ...spoofSeconds(SPOOF_T0 + 226, 34),
            ],
        });
        // Symmetric mirror: opening spoof run + internal-hole spoof run on a clip with real end keeps the opening edge.
        const leadPlusInternal = clip({
            name: "2028_0309_120000_F.MP4",
            startUtc: REAL_T0 + 420,
            seconds: [
                ...spoofSeconds(SPOOF_T0, 20),
                ...realSeconds(REAL_T0 + 440, 10),
                ...spoofSeconds(SPOOF_T0 + 30, 20),
                ...realSeconds(REAL_T0 + 470, 10),
            ],
        });
        // Two internal holes + silent lead (real filename, no spoofed opening clue): both runs could be internal.
        const twoInternalHolesSilentLead = clip({
            name: "2026_0915_100800_F.MP4",
            startUtc: REAL_T0 + 480,
            seconds: [
                ...realSeconds(REAL_T0 + 500, 5),
                ...spoofSeconds(SPOOF_T0, 9),
                ...realSeconds(REAL_T0 + 515, 5),
                ...spoofSeconds(SPOOF_T0 + 15, 9),
                ...realSeconds(REAL_T0 + 530, 10),
            ],
        });
        markGpsSpoofCandidates([internalPlusTail, leadPlusInternal, twoInternalHolesSilentLead], (c) =>
            c === leadPlusInternal ? new Date(SPOOF_T0 * 1000) : new Date(c.startUtc * 1000),
        );
        expect(spoofedClockEdges(internalPlusTail, CUTOFF)).toEqual({ start: null, end: SPOOF_T0 + 259 });
        expect(spoofedClockEdges(leadPlusInternal, CUTOFF)).toEqual({ start: SPOOF_T0, end: null });
        expect(spoofedClockEdges(twoInternalHolesSilentLead, CUTOFF)).toEqual({ start: null, end: null });
    });

    it("keeps spoofedStretches clamped inside the clip and tracks both positive and negative gpsOffsetSec", () => {
        // 30 s real GPS at [REAL_T0..REAL_T0+29], 30 s spoofed at the tail.
        const mixed = clip({
            name: "M.MP4",
            startUtc: REAL_T0,
            seconds: [...realSeconds(REAL_T0, 30), ...spoofSeconds(SPOOF_T0, 30)],
        });
        expect(spoofedStretches(mixed, CUTOFF, 0)).toEqual([[REAL_T0 + 29, REAL_T0 + 60]]);
        // Positive +10 s GPS Sync shift moves only the real boundary forward and never fabricates [0, 10].
        expect(spoofedStretches(mixed, CUTOFF, 10)).toEqual([[REAL_T0 + 39, REAL_T0 + 60]]);
        // Positive +30 s GPS Sync shift (GPS was 30 s early) exposes the real leading spoof stretch [0, 30].
        expect(spoofedStretches(mixed, CUTOFF, 30)).toEqual([[REAL_T0, REAL_T0 + 30]]);
        // Large +120 s GPS Sync shift pushes all real fixes off the clip cleanly without leaking past clipEnd.
        expect(spoofedStretches(mixed, CUTOFF, 120)).toEqual([]);

        // Lagged GPS (+30 s): real fixes for [0..29] arrived stamped [30..59], tail [30..59] was spoofed.
        // Applying gpsOffsetSec = -30 restores real fixes to [0..29] and exposes the trailing [29, 60] spoof stretch.
        const lagged = clip({
            name: "L.MP4",
            startUtc: REAL_T0,
            seconds: [...realSeconds(REAL_T0 + 30, 30), ...spoofSeconds(SPOOF_T0, 30)],
        });
        expect(spoofedStretches(lagged, CUTOFF, -30)).toEqual([[REAL_T0 + 29, REAL_T0 + 60]]);
    });

    it("keeps spoofed fixes out of date-slip and stale-GPS detection", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        const DAY = 86_400;
        // Majority of clips carry a constant frozen spoofed fix with advancing
        // spoofed clocks; two real clips carry one date-slipped recording.
        const healthy1 = clip({ name: "H1.MP4", startUtc: REAL_T0, seconds: realSeconds(REAL_T0) });
        const healthy2 = clip({ name: "H2.MP4", startUtc: REAL_T0 + 60, seconds: realSeconds(REAL_T0 + 60) });
        const slipped = clip({
            name: "H3.MP4",
            startUtc: REAL_T0 + 120,
            seconds: realSeconds(REAL_T0 + 120 + DAY),
        });
        const frozenSpoofed = [0, 60, 120, 180].map((offset, i) => {
            const c = clip({
                name: `S${i + 1}.MP4`,
                startUtc: SPOOF_T0 + offset,
                seconds: Array.from({ length: 10 }, () => ({ spoof: SPOOF_T0 })),
            });
            c.createdUtc = new Date((SPOOF_T0 + offset) * 1000);
            c.recordingMode = "normal";
            return c;
        });
        const names = new Map<File, number>([
            [healthy1.file, REAL_T0],
            [healthy2.file, REAL_T0 + 60],
            [slipped.file, REAL_T0 + 120],
            ...frozenSpoofed.map((c, i) => [c.file, SPOOF_T0 + i * 60] as [File, number]),
        ]);
        rederiveStartUtcForCandidates(
            [healthy1, healthy2, slipped, ...frozenSpoofed],
            (file) => new Date(names.get(file.file)! * 1000),
        );

        expect(slipped.records[0]!.unixSeconds, "date-slip still corrects healthy clips").toBe(REAL_T0 + 120);
        expect(
            frozenSpoofed.every((c) => !c.hasStaleGps),
            "frozen spoofed fixes do not trigger stale-GPS verdicts",
        ).toBe(true);
    });

    it("ignores a spoofed createdUtc when detecting stale GPS carryover on a real-named clip", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        const prev = clip({ name: "P1.MP4", startUtc: REAL_T0, seconds: realSeconds(REAL_T0) });
        prev.createdUtc = new Date(REAL_T0 * 1000);
        prev.recordingMode = "normal";
        const carryover = clip({
            name: "P2.MP4",
            startUtc: REAL_T0 + 120,
            seconds: [...Array.from({ length: 10 }, () => ({ real: REAL_T0 + 59 })), ...spoofSeconds(SPOOF_T0, 10)],
        });
        carryover.createdUtc = new Date((SPOOF_T0 + 60) * 1000);
        carryover.recordingMode = "normal";
        const names = new Map<File, number>([
            [prev.file, REAL_T0],
            [carryover.file, REAL_T0 + 120],
        ]);
        rederiveStartUtcForCandidates([prev, carryover], (file) => new Date(names.get(file.file)! * 1000));

        expect(carryover.hasStaleGps, "spoofed createdUtc does not mask stale carryover").toBe(true);
        expect(usableCandidateRecords(carryover)).toEqual([]);
        expect(carryover.startUtc).toBe(REAL_T0 + 120);
    });

    it("keeps spoofed filename and container clocks out of timezone calibration", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        const tzSec = 3 * 3600;
        const normal = clip({ name: "A.MP4", startUtc: REAL_T0, seconds: realSeconds(REAL_T0) });
        normal.createdUtc = new Date((REAL_T0 + tzSec) * 1000);
        // Starts with real GPS, then container finalize stamp lands in the spoofed future.
        const finalizedSpoofed = clip({
            name: "B.MP4",
            startUtc: REAL_T0 + 60,
            seconds: [...realSeconds(REAL_T0 + 60, 30), ...spoofSeconds(SPOOF_T0, 30)],
        });
        finalizedSpoofed.createdUtc = new Date((SPOOF_T0 + 60) * 1000);
        const recovered = clip({
            name: "C.MP4",
            startUtc: SPOOF_T0 + 60,
            seconds: [...spoofSeconds(SPOOF_T0 + 60, 30), ...realSeconds(REAL_T0 + 150, 30)],
        });
        recovered.createdUtc = new Date((SPOOF_T0 + 120) * 1000);
        const noGps = clip({ name: "D.MP4", startUtc: REAL_T0 + 180, seconds: [] });
        noGps.createdUtc = new Date((REAL_T0 + 180 + tzSec) * 1000);

        const names = new Map([
            [normal.file, REAL_T0 + tzSec],
            [finalizedSpoofed.file, REAL_T0 + 60 + tzSec],
            [recovered.file, SPOOF_T0 + 60],
            [noGps.file, REAL_T0 + 180 + tzSec],
        ]);
        rederiveStartUtcForCandidates(
            [normal, finalizedSpoofed, recovered, noGps],
            (file) => new Date(names.get(file.file)! * 1000),
        );

        expect(normal.cameraTzSec).toBe(tzSec);
        expect(recovered.cameraTzSec).toBe(tzSec);
        expect(recovered.startUtc).toBe(REAL_T0 + 120);
        expect(noGps.startUtc).toBe(REAL_T0 + 180);
    });

    it("recovers start of a spoofed-name clip whose signal was lost before real GPS returned", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        const recovered = clip({
            name: "R.MP4",
            startUtc: SPOOF_T0,
            seconds: realSeconds(REAL_T0 + 20, 40),
        });
        rederiveStartUtcForCandidates([recovered], () => new Date(SPOOF_T0 * 1000));
        expect(recovered.startUtc).toBe(REAL_T0);
        expect(recovered.cameraTzSec).toBeNull();
    });

    it("attaches fake clock edges only to holes wide enough for the spoofed run", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        // 4 s cold start, 26 s real GPS, 30 s spoofed at the end.
        const coldStart = clip({
            name: "A.MP4",
            startUtc: REAL_T0,
            seconds: [...realSeconds(REAL_T0 + 4, 26), ...spoofSeconds(SPOOF_T0, 30)],
        });
        // 30 s spoofed at the start, 25 s real GPS, 5 s signal dropout at the end.
        const tailDropout = clip({
            name: "B.MP4",
            startUtc: REAL_T0 + 60,
            seconds: [...spoofSeconds(SPOOF_T0 + 30, 30), ...realSeconds(REAL_T0 + 90, 25)],
        });
        // Single 15 s spoofed run with 20 s holes on both ends and no clock clue.
        const ambiguous = clip({
            name: "C.MP4",
            startUtc: REAL_T0 + 120,
            seconds: [...realSeconds(REAL_T0 + 140, 20), ...spoofSeconds(SPOOF_T0 + 60, 15)],
        });
        markGpsSpoofCandidates([coldStart, tailDropout, ambiguous], () => null);

        expect(spoofedClockEdges(coldStart, CUTOFF)).toEqual({ start: null, end: SPOOF_T0 + 29 });
        expect(spoofedClockEdges(tailDropout, CUTOFF)).toEqual({ start: SPOOF_T0 + 30, end: null });
        expect(spoofedClockEdges(ambiguous, CUTOFF)).toEqual({ start: null, end: null });
    });

    it("keeps spoofed GPS as the clock anchor on a nameless clip with no createdUtc instead of falling back to mtime", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        // Nameless clip (e.g. REC0001.MP4), null mvhd createdUtc, fresh copy mtime,
        // and spoofed GPS in 2028. Must retain its spoofed startUtc for the planner
        // rather than falling back to mtime and becoming a normal anchor.
        const nameless = clip({
            name: "REC0001.MP4",
            startUtc: SPOOF_T0,
            seconds: spoofSeconds(SPOOF_T0),
        });
        nameless.createdUtc = null;
        rederiveStartUtcForCandidates([nameless], () => null);
        expect(nameless.startUtc).toBeGreaterThan(CUTOFF);
        expect(nameless.gpsSpoof?.reportedStartUtc).toBeGreaterThan(CUTOFF);
    });

    it("refuses to guess end edge from spoofed createdUtc when the filename has no date", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        // Single 15 s spoofed run fitting both 20 s holes, spoofed createdUtc,
        // and NO filename date (start-stamped vs finalize-stamped is unknown).
        const nameless = clip({
            name: "REC0002.MP4",
            startUtc: REAL_T0,
            seconds: [...realSeconds(REAL_T0 + 20, 20), ...spoofSeconds(SPOOF_T0, 15)],
        });
        nameless.createdUtc = new Date((SPOOF_T0 + 60) * 1000);
        // Same layout WITH a real filename date and finalize-stamped createdUtc aligned
        // with the trailing spoof run -> trailing edge; misaligned finalize stamp -> refuse.
        const named = clip({
            name: "2026_1020_100000_F.MP4",
            startUtc: REAL_T0,
            seconds: [...realSeconds(REAL_T0 + 20, 20), ...spoofSeconds(SPOOF_T0, 15)],
        });
        named.createdUtc = new Date((SPOOF_T0 + 15) * 1000);
        const namedMisaligned = clip({
            name: "2026_1020_100100_F.MP4",
            startUtc: REAL_T0 + 60,
            seconds: [...realSeconds(REAL_T0 + 80, 20), ...spoofSeconds(SPOOF_T0, 15)],
        });
        namedMisaligned.createdUtc = new Date((SPOOF_T0 + 60) * 1000);

        markGpsSpoofCandidates([nameless, named, namedMisaligned], (c) =>
            c === nameless ? null : new Date(c.startUtc * 1000),
        );
        expect(spoofedClockEdges(nameless, CUTOFF)).toEqual({ start: null, end: null });
        expect(spoofedClockEdges(named, CUTOFF)).toEqual({ start: null, end: SPOOF_T0 + 14 });
        expect(spoofedClockEdges(namedMisaligned, CUTOFF)).toEqual({ start: null, end: null });

        // Single-sided lead/tail holes must still refuse edges that directly
        // contradict the clip's own spoofed opening filename or finalize createdUtc.
        const leadContradictsName = clip({
            name: "2028_0308_140000_F.MP4",
            startUtc: REAL_T0 + 120,
            seconds: [...spoofSeconds(SPOOF_T0 + 3723, 10), ...realSeconds(REAL_T0 + 140, 40)],
        });
        const tailContradictsFinalize = clip({
            name: "2026_1020_100300_F.MP4",
            startUtc: REAL_T0 + 180,
            seconds: [...realSeconds(REAL_T0 + 180, 20), ...spoofSeconds(SPOOF_T0 + 20, 15)],
        });
        tailContradictsFinalize.createdUtc = new Date((SPOOF_T0 + 60) * 1000);
        markGpsSpoofCandidates([leadContradictsName, tailContradictsFinalize], (c) =>
            c === leadContradictsName ? new Date(SPOOF_T0 * 1000) : new Date(c.startUtc * 1000),
        );
        expect(spoofedClockEdges(leadContradictsName, CUTOFF)).toEqual({ start: null, end: null });
        expect(spoofedClockEdges(tailContradictsFinalize, CUTOFF)).toEqual({ start: null, end: null });

        // Step 3 (resolved jump & wide-hole monotonic): a closing run that also fits
        // an internal hole without a finalize clock proof must not claim the tail edge.
        const jumpedInternalWithSilentTail = clip({
            name: "2028_0308_140500_F.MP4",
            startUtc: REAL_T0 + 240,
            seconds: [
                ...spoofSeconds(SPOOF_T0 + 300, 10), // matches spoofed filename
                ...realSeconds(REAL_T0 + 250, 10),
                ...spoofSeconds(SPOOF_T0, 10), // backward jump inside 20 s internal hole
                ...realSeconds(REAL_T0 + 280, 10), // leaves 10 s silent tail [290..299]
            ],
        });
        jumpedInternalWithSilentTail.cameraTzSec = 0;
        const monotonicInternalWithSilentTail = clip({
            name: "2028_0308_140000_F.MP4",
            startUtc: REAL_T0 + 300,
            seconds: [
                ...spoofSeconds(SPOOF_T0, 6), // 5 s span in 20 s leadHole
                ...realSeconds(REAL_T0 + 320, 6), // [320..325]
                ...spoofSeconds(SPOOF_T0 + 26, 9), // 8 s span in 10 s internal hole; 26 - 5 = 21 >= realSpan(20)
                ...realSeconds(REAL_T0 + 335, 6), // [335..340], leaves 20 s silent tail
            ],
        });
        monotonicInternalWithSilentTail.cameraTzSec = 0;
        markGpsSpoofCandidates([jumpedInternalWithSilentTail, monotonicInternalWithSilentTail], (c) =>
            c === jumpedInternalWithSilentTail ? new Date((SPOOF_T0 + 300) * 1000) : new Date(SPOOF_T0 * 1000),
        );
        expect(spoofedClockEdges(jumpedInternalWithSilentTail, CUTOFF)).toEqual({
            start: SPOOF_T0 + 300,
            end: null,
        });
        expect(spoofedClockEdges(monotonicInternalWithSilentTail, CUTOFF)).toEqual({
            start: SPOOF_T0,
            end: null,
        });
    });

    it("ignores invalid V-status and accel-only (0, 0) rows when finding spoof holes and clock edges", () => {
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        const withAccelTail = clip({
            name: "2026_1020_100000_F.MP4",
            startUtc: REAL_T0,
            seconds: [...realSeconds(REAL_T0, 30), ...spoofSeconds(SPOOF_T0 + 30, 30)],
        });
        // Add 1 Hz invalid/accel-only rows on the real clock during the spoofed tail [30..59].
        const accelOnlyTail = Array.from({ length: 30 }, (_, i) => ({
            unixSeconds: REAL_T0 + 30 + i,
            active: false,
            lat: 0,
            lon: 0,
            speedMs: Number.NaN,
            bearingDeg: Number.NaN,
            accelXg: 0.1,
            accelYg: 0,
            accelZg: 1,
            mp4Filename: withAccelTail.file.name,
        }));
        withAccelTail.records = [
            ...withAccelTail.records.slice(0, 30),
            ...accelOnlyTail,
            ...withAccelTail.records.slice(30),
        ];
        markGpsSpoofCandidates([withAccelTail], () => new Date(REAL_T0 * 1000));

        expect(spoofedStretches(withAccelTail, CUTOFF)).toEqual([[REAL_T0 + 29, REAL_T0 + 60]]);
        expect(spoofedClockEdges(withAccelTail, CUTOFF)).toEqual({ start: null, end: SPOOF_T0 + 59 });

        // Same real-clock accel-only pattern during spoofed-filename start recovery:
        // neither an internal hole nor a spoofed tail may be double-subtracted.
        const makeAccelRows = (startSec: number, count: number, name: string) =>
            Array.from({ length: count }, (_, i) => ({
                unixSeconds: startSec + i,
                active: false,
                lat: 0,
                lon: 0,
                speedMs: Number.NaN,
                bearingDeg: Number.NaN,
                accelXg: 0,
                accelYg: 0,
                accelZg: 1,
                mp4Filename: name,
            }));
        const recoveryInternalAccel = clip({
            name: "R_INT_ACCEL.MP4",
            startUtc: SPOOF_T0,
            seconds: [
                ...realSeconds(REAL_T0 + 15, 15),
                ...spoofSeconds(SPOOF_T0 + 500, 10),
                ...realSeconds(REAL_T0 + 40, 20),
            ],
        });
        recoveryInternalAccel.records = [
            ...recoveryInternalAccel.records.slice(0, 15),
            ...makeAccelRows(REAL_T0 + 30, 10, recoveryInternalAccel.file.name),
            ...recoveryInternalAccel.records.slice(15),
        ];
        const recoveryTailAccel = clip({
            name: "R_TAIL_ACCEL.MP4",
            startUtc: SPOOF_T0,
            seconds: [...realSeconds(REAL_T0 + 15, 30), ...spoofSeconds(SPOOF_T0 + 500, 15)],
        });
        recoveryTailAccel.records = [
            ...recoveryTailAccel.records.slice(0, 30),
            ...makeAccelRows(REAL_T0 + 45, 15, recoveryTailAccel.file.name),
            ...recoveryTailAccel.records.slice(30),
        ];
        rederiveStartUtcForCandidates([recoveryInternalAccel, recoveryTailAccel], () => new Date(SPOOF_T0 * 1000));
        expect(recoveryInternalAccel.startUtc).toBe(REAL_T0);
        expect(recoveryTailAccel.startUtc).toBe(REAL_T0);
    });

    it("ignores a placement whose anchor is spoofed too", () => {
        const a = clip({ name: "A.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const b = clip({ name: "B.MP4", startUtc: SPOOF_T0 + 60, seconds: spoofSeconds(SPOOF_T0 + 60) });
        setGpsSpoofRepair({
            cutoffUnix: CUTOFF,
            placements: new Map([[vendorFileKey(b), { anchorKey: vendorFileKey(a), anchorEdge: "end", offsetSec: 0 }]]),
        });
        markGpsSpoofCandidates([a, b], () => null);
        placeGpsSpoofCandidates([a, b]);
        expect(b.startUtc).toBe(SPOOF_T0 + 60);
        expect(b.gpsSpoof?.isEstimated).toBe(false);
    });
});
