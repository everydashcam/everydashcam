// GPS spoofing repair: policy and session state.
//
// A spoofed receiver reports a fake place AND a fake time. Cameras that set
// their clock from GPS (Viofo and others) then stamp the file name, container
// and GPS track with that time too, so one real drive splits into trips in
// different years and continents. The cheapest reliable signal is a clock far
// in the future of the device that runs the app: real recordings cannot come
// from there.
//
// Nothing here changes a recording until the user agrees. With the repair on:
//  - records stamped after the cutoff stop counting as GPS (they are kept on
//    the candidate for diagnostics, like stale GPS in stale-gps.ts);
//  - a recording whose clock is spoofed takes the start the planner
//    (gps-spoof-plan.ts) estimated from a neighbouring normal recording, so
//    groupTrips puts it back into its real trip.
// The trip-level view of the result (estimated speed, route continuation) is
// in gps-spoof-trip.ts.

import { isValidGpsFix } from "./parser.js";
import type { GpsRecord } from "./parsers/types.js";
import type { VideoCandidate } from "./trips.js";
import { vendorFileKey } from "./vendor-file-key.js";

const DAY_SEC = 86_400;
/** A clock this far past the device clock is spoofed: device clocks drift by
 *  minutes, camera clocks by hours or a wrong year setting into the past, but
 *  nothing real records a month ahead of the viewer. */
export const SPOOF_FUTURE_MARGIN_SEC = 30 * DAY_SEC;
/** Real rows of one recording further apart than this leave a hole; anything
 *  shorter is GPS cadence and rounding. */
const MIN_REAL_HOLE_SEC = 2;

/** Unix seconds after which a recording clock counts as spoofed. */
export function spoofCutoffUnix(nowMs: number = Date.now()): number {
    return Math.floor(nowMs / 1000) + SPOOF_FUTURE_MARGIN_SEC;
}

/**
 * Where a spoofed recording really belongs: a fixed offset from the start
 * ("start") or the end ("end") of a normal recording next to it. Relative, so
 * the placement follows the anchor when a later clock pass (a camera zone
 * choice, a GPS read) moves it.
 */
export interface SpoofPlacement {
    anchorKey: string;
    anchorEdge: "start" | "end";
    offsetSec: number;
}

/** Session verdict on one recording; recomputed by every clock pass. */
export interface GpsSpoofMark {
    cutoffUnix: number;
    /** The start the recording's own clocks gave, before placement. */
    reportedStartUtc: number;
    /** True when startUtc is an estimate from a SpoofPlacement. */
    isEstimated: boolean;
    /** Naive unix seconds of a spoofed filename clock, or null when the
     *  filename is missing or carries a real date. Preserved even when real
     *  GPS recovers startUtc so simultaneous GPS-less cameras can still snap
     *  to this recording. */
    spoofedNameNaiveSec: number | null;
    /** True when the filename carries a non-spoofed date/time (confirming the
     *  camera clock was real at recording start). */
    hasRealFilenameTime: boolean;
}

export interface GpsSpoofRepair {
    cutoffUnix: number;
    placements: ReadonlyMap<string, SpoofPlacement>;
}

let repair: GpsSpoofRepair | null = null;
/** Monotonic revision bumped whenever repair settings or candidate spoof marks/placements change. */
let stateVersion = 0;

/** The active repair, or null while the user has not turned it on. */
export function activeGpsSpoofRepair(): GpsSpoofRepair | null {
    return repair;
}

/** Monotonic version counter for caches derived from spoof repair state and candidate marks. */
export function gpsSpoofStateVersion(): number {
    return stateVersion;
}

/** Turns the repair on (with the placements known so far) or off. The caller
 *  re-runs the clock pass and regroups. */
export function setGpsSpoofRepair(next: GpsSpoofRepair | null): void {
    repair = next;
    stateVersion += 1;
}

/** Whether the recording's own reported clock (before placement) was spoofed. */
export function hasReportedSpoofedClock(candidate: Pick<VideoCandidate, "gpsSpoof">, cutoffUnix?: number): boolean {
    const mark = candidate.gpsSpoof;
    return mark !== undefined && mark.reportedStartUtc > (cutoffUnix ?? mark.cutoffUnix);
}

/** Whether the recording's active `startUtc` is still on a spoofed future clock (not yet placed). */
export function isUnplacedSpoofedClock(
    candidate: Pick<VideoCandidate, "startUtc" | "gpsSpoof">,
    cutoffUnix?: number,
): boolean {
    const mark = candidate.gpsSpoof;
    return mark !== undefined && candidate.startUtc > (cutoffUnix ?? mark.cutoffUnix);
}

/** A record whose own clock says it was written after `cutoffUnix`. Unsynced
 *  rows carry placeholder clocks and an attached track has its own, so
 *  neither is evidence. */
export function isSpoofedRecord(record: GpsRecord, cutoffUnix: number): boolean {
    return (
        !record.externalTrack &&
        !record.timeUnsynced &&
        Number.isFinite(record.unixSeconds) &&
        record.unixSeconds > cutoffUnix
    );
}

/**
 * Highest clock reading on the recording, in comparable UTC seconds (local-time
 * file names and container stamps subtract a day of timezone slack). Comparing
 * this value against a cutoff decides whether any clock is spoofed, and lets
 * the UI cache detection cleanly even as the live cutoff advances each second.
 */
export function maxRecordedClockUnix(
    candidate: Pick<VideoCandidate, "records" | "createdUtc"> & { embeddedStartUtcHint?: number | null },
    filenameTime: Date | null,
): number {
    let max = Number.NEGATIVE_INFINITY;
    for (const record of candidate.records) {
        if (
            !record.externalTrack &&
            !record.timeUnsynced &&
            Number.isFinite(record.unixSeconds) &&
            record.unixSeconds > max
        ) {
            max = record.unixSeconds;
        }
    }
    if (
        candidate.embeddedStartUtcHint !== undefined &&
        candidate.embeddedStartUtcHint !== null &&
        Number.isFinite(candidate.embeddedStartUtcHint) &&
        candidate.embeddedStartUtcHint > max
    ) {
        max = candidate.embeddedStartUtcHint;
    }
    for (const localTime of [filenameTime, candidate.createdUtc]) {
        const ms = localTime?.getTime();
        if (ms !== undefined && Number.isFinite(ms)) {
            const normalized = ms / 1000 - DAY_SEC;
            if (normalized > max) max = normalized;
        }
    }
    return max;
}

/**
 * Whether any clock of the recording is spoofed: a GPS record, an embedded
 * frame-0 UTC hint, the file name or the container stamp. The file name is
 * the camera's local time and the container stamp may be too, so they get a
 * day of slack; the margin dwarfs it. startUtc is not read: with the repair
 * on it may already be an estimate.
 */
export function hasSpoofedClock(
    candidate: Pick<VideoCandidate, "records" | "createdUtc"> & { embeddedStartUtcHint?: number | null },
    filenameTime: Date | null,
    cutoffUnix: number,
): boolean {
    return maxRecordedClockUnix(candidate, filenameTime) > cutoffUnix;
}

function isSpoofedLocalTime(time: Date | null, cutoffUnix: number): boolean {
    const ms = time?.getTime();
    return ms !== undefined && Number.isFinite(ms) && ms / 1000 > cutoffUnix + DAY_SEC;
}

/** Returns `time` unless `cutoffUnix` marks it as a spoofed local clock. */
export function nonSpoofedLocalTime(time: Date | null, cutoffUnix: number): Date | null {
    return isSpoofedLocalTime(time, cutoffUnix) ? null : time;
}

function syncedOwnRecords(candidate: Pick<VideoCandidate, "records">): GpsRecord[] {
    return candidate.records.filter(
        (record) =>
            !record.timeUnsynced &&
            !record.externalTrack &&
            !record.timeAssociation &&
            Number.isFinite(record.unixSeconds),
    );
}

/** Valid real position fixes among a recording's own synced records (excluding V-status / accel-only rows). */
function realOwnFixRecords(synced: readonly GpsRecord[], cutoffUnix: number): GpsRecord[] {
    return synced.filter((record) => !isSpoofedRecord(record, cutoffUnix) && isValidGpsFix(record));
}

interface SpoofRun {
    first: number;
    last: number;
}

function spoofedRuns(spoofed: readonly GpsRecord[]): SpoofRun[] {
    const runs: SpoofRun[] = [];
    for (const record of spoofed) {
        const last = runs.at(-1);
        if (last && record.unixSeconds >= last.last && record.unixSeconds - last.last <= MIN_REAL_HOLE_SEC) {
            last.last = record.unixSeconds;
        } else {
            runs.push({ first: record.unixSeconds, last: record.unixSeconds });
        }
    }
    return runs;
}

/** Tolerance between a clip's opening filename clock and its opening spoofed GPS fix. */
const FILENAME_START_TOLERANCE_SEC = 15;

/** Residual in seconds between `utcSec` and local/UTC `naiveSec` under a valid
 *  camera timezone offset, or `null` when they do not plausibly match. */
function clockEdgeResidual(utcSec: number, naiveSec: number, cameraTzSec: number | null): number | null {
    const delta = naiveSec - utcSec;
    if (cameraTzSec !== null) {
        const residual = Math.min(Math.abs(delta), Math.abs(delta - cameraTzSec));
        return residual <= FILENAME_START_TOLERANCE_SEC ? residual : null;
    }
    if (Math.abs(delta) > 14 * 3600 + FILENAME_START_TOLERANCE_SEC) return null;
    const residual = Math.abs(delta - Math.round(delta / 900) * 900);
    return residual <= FILENAME_START_TOLERANCE_SEC ? residual : null;
}

/** Whether `utcSec` plausibly matches local/UTC `naiveSec` under a valid camera timezone offset. */
function matchesClockEdge(utcSec: number, naiveSec: number, cameraTzSec: number | null): boolean {
    return clockEdgeResidual(utcSec, naiveSec, cameraTzSec) !== null;
}

/** Whether `run` plausibly starts at `naiveSec` under a valid camera timezone offset (or UTC). */
function matchesFilenameStart(run: SpoofRun, naiveSec: number, cameraTzSec: number | null): boolean {
    return matchesClockEdge(run.first, naiveSec, cameraTzSec);
}

/**
 * Picks the unique run matching `naiveSec`.
 * - `"clock-jump"`: multiple matches span more than `2 * FILENAME_START_TOLERANCE_SEC`
 *   (e.g. a 15-minute or 1-hour jump hitting another valid timezone hypothesis),
 *   so callers must refuse rather than fall back to timestamp order.
 * - `"tie"`: multiple matches sit within one opening window with identical residuals.
 */
function findUniqueOpeningRun(
    runs: readonly SpoofRun[],
    naiveSec: number,
    cameraTzSec: number | null,
): { run: SpoofRun | null; ambiguity: "none" | "tie" | "clock-jump" } {
    const matches: Array<{ run: SpoofRun; residual: number }> = [];
    for (const run of runs) {
        const residual = clockEdgeResidual(run.first, naiveSec, cameraTzSec);
        if (residual !== null) matches.push({ run, residual });
    }
    if (matches.length === 0) return { run: null, ambiguity: "none" };
    if (matches.length === 1) return { run: matches[0]!.run, ambiguity: "none" };
    if (matches.at(-1)!.run.first - matches[0]!.run.first > FILENAME_START_TOLERANCE_SEC * 2) {
        return { run: null, ambiguity: "clock-jump" };
    }
    matches.sort((a, b) => a.residual - b.residual);
    if (matches[0]!.residual === matches[1]!.residual) return { run: null, ambiguity: "tie" };
    return { run: matches[0]!.run, ambiguity: "none" };
}

/**
 * Resolves which spoofed run opened and closed the file when `runs` may have
 * jumped backwards (so timestamp order in `runs` does not match file order).
 * Monotonic runs spanning at most the clip duration (brief dropouts) keep their
 * natural order; a 2-run jump uses the start filename clock; ambiguous jumps
 * return null so the planner falls back to picture continuity.
 */
function resolveEdgeRuns(
    runs: readonly SpoofRun[],
    durationSec: number,
    naiveSec: number | null,
    cameraTzSec: number | null,
): { opening: SpoofRun | null; closing: SpoofRun | null } {
    if (runs.length === 0) return { opening: null, closing: null };
    if (runs.length === 1) return { opening: runs[0]!, closing: runs[0]! };
    if (runs.length === 2 && naiveSec !== null) {
        const match = findUniqueOpeningRun(runs, naiveSec, cameraTzSec);
        if (match.run) {
            return { opening: match.run, closing: match.run === runs[0]! ? runs[1]! : runs[0]! };
        }
        if (match.ambiguity === "clock-jump") return { opening: null, closing: null };
    }
    if (runs.at(-1)!.last - runs[0]!.first <= durationSec + 3) {
        if (naiveSec !== null) {
            // Refuse when multiple runs match across a timezone-grid jump (even
            // inside a >= 15 min clip), or when 3+ runs contradict runs[0].
            const match = findUniqueOpeningRun(runs, naiveSec, cameraTzSec);
            if (match.ambiguity === "clock-jump") return { opening: null, closing: null };
            if (
                !matchesFilenameStart(runs[0]!, naiveSec, cameraTzSec) &&
                runs.slice(1).some((run) => matchesFilenameStart(run, naiveSec, cameraTzSec))
            ) {
                return { opening: null, closing: null };
            }
        }
        return { opening: runs[0]!, closing: runs.at(-1)! };
    }
    return { opening: null, closing: null };
}

function fitsHole(holeSec: number, spanSec: number): boolean {
    // Allow 1 s of boundary rounding: 1 Hz fixes at [0..29] span 29 s inside a 30 s hole.
    return holeSec > MIN_REAL_HOLE_SEC && holeSec + 1 >= spanSec;
}

function runSpan(run: SpoofRun): number {
    return run.last - run.first;
}

interface MixedEdgeContext {
    opening: SpoofRun;
    closing: SpoofRun;
    runCount: number;
    durationSec: number;
    leadHole: number;
    tailHole: number;
    maxInternalHole: number;
    secondInternalHole: number;
    realSpan: number;
    hasSpoofedOpeningClue: boolean;
    hasSpoofedClosingEdge: boolean;
    startBlockedByClock: boolean;
    endBlockedByClock: boolean;
}

/**
 * Resolves edge clocks for a mixed clip (both real and spoofed fixes) from the
 * geometry of its missing-fix holes and its opening/closing clock proofs.
 */
function resolveMixedClockEdges(ctx: MixedEdgeContext): { start: number | null; end: number | null } {
    const {
        opening,
        closing,
        runCount,
        durationSec,
        leadHole,
        tailHole,
        maxInternalHole,
        secondInternalHole,
        realSpan,
        hasSpoofedOpeningClue,
        hasSpoofedClosingEdge,
        startBlockedByClock,
        endBlockedByClock,
    } = ctx;
    const totalSpan = closing.last - opening.first;
    const isMonotonic = runCount === 1 || (closing.first >= opening.last && totalSpan <= durationSec + 3);
    const fitsLead = fitsHole(leadHole, totalSpan);
    const fitsTail = fitsHole(tailHole, totalSpan);
    const fitsInternal = fitsHole(maxInternalHole, totalSpan);

    // 1. Single-hole placement: a sole run, or a monotonic stretch that could
    //    live wholly inside one hole without contradicting an edge clock proof.
    const canFitSingleHole =
        runCount === 1 ||
        (isMonotonic &&
            ((fitsLead && !hasSpoofedClosingEdge) ||
                (fitsTail && !hasSpoofedOpeningClue) ||
                (fitsInternal && !hasSpoofedOpeningClue && !hasSpoofedClosingEdge)));
    if (canFitSingleHole) {
        if (fitsLead && !fitsTail && !fitsInternal) {
            return { start: startBlockedByClock ? null : opening.first, end: null };
        }
        if (fitsTail && !fitsLead && !fitsInternal) {
            return { start: null, end: endBlockedByClock ? null : closing.last };
        }
        if (fitsLead && !startBlockedByClock && hasSpoofedOpeningClue) {
            return { start: opening.first, end: null };
        }
        if (fitsTail && !endBlockedByClock && hasSpoofedClosingEdge) {
            return { start: null, end: closing.last };
        }
        return { start: null, end: null };
    }

    const openingFitsLead = !startBlockedByClock && fitsHole(leadHole, runSpan(opening));
    const closingFitsTail = !endBlockedByClock && fitsHole(tailHole, runSpan(closing));

    // 2. Monotonic multi-hole placement whose gap between opening and closing
    //    is shorter than `realSpan` cannot straddle real fixes (lead + tail is
    //    impossible), so at most one edge can pair with an internal hole.
    if (isMonotonic && closing.first - opening.last < realSpan) {
        const openingSpan = runSpan(opening);
        const closingSpan = runSpan(closing);
        const bothFitInternal =
            fitsHole(secondInternalHole, Math.min(openingSpan, closingSpan)) &&
            fitsHole(maxInternalHole, Math.max(openingSpan, closingSpan));
        const canLeadWithInternal =
            openingFitsLead && fitsHole(maxInternalHole, closingSpan) && (!bothFitInternal || hasSpoofedOpeningClue);
        const canTailWithInternal =
            closingFitsTail && fitsHole(maxInternalHole, openingSpan) && (!bothFitInternal || hasSpoofedClosingEdge);
        if (canLeadWithInternal && !canTailWithInternal) return { start: opening.first, end: null };
        if (canTailWithInternal && !canLeadWithInternal) return { start: null, end: closing.last };
        if (canLeadWithInternal && canTailWithInternal) {
            if (hasSpoofedOpeningClue) return { start: opening.first, end: null };
            if (hasSpoofedClosingEdge) return { start: null, end: closing.last };
        }
        return { start: null, end: null };
    }

    // 3. Straddling monotonic runs (gap >= realSpan) or a resolved clock jump:
    //    an edge run claims its outer hole only if it does not also fit an
    //    internal real-GPS hole without an opening/closing clock proof.
    const openingClearOfInternal = hasSpoofedOpeningClue || !fitsHole(maxInternalHole, runSpan(opening));
    const closingClearOfInternal = hasSpoofedClosingEdge || !fitsHole(maxInternalHole, runSpan(closing));
    return {
        start: openingFitsLead && openingClearOfInternal ? opening.first : null,
        end: closingFitsTail && closingClearOfInternal ? closing.last : null,
    };
}

/**
 * Fake clock at the start and end edges of a recording when spoofed fixes
 * actually touch those edges. Records are sorted by GPS time, so a normal clip
 * with mixed fixes only carries a fake clock on an edge whose missing-fix hole
 * is wide enough to hold the spoofed run; an unrelated cold-start or tail
 * dropout cannot steal the fake clock from the opposite end.
 */
export function spoofedClockEdges(
    candidate: Pick<
        VideoCandidate,
        "records" | "startUtc" | "durationSec" | "wallDurationSec" | "createdUtc" | "cameraTzSec" | "gpsSpoof"
    >,
    cutoffUnix: number,
): { start: number | null; end: number | null } {
    const synced = syncedOwnRecords(candidate);
    const spoofed = synced.filter((record) => isSpoofedRecord(record, cutoffUnix));
    const start = candidate.gpsSpoof?.reportedStartUtc ?? candidate.startUtc;
    const duration = candidate.wallDurationSec ?? candidate.durationSec;
    const isSpoofed = hasReportedSpoofedClock(candidate, cutoffUnix);
    if (spoofed.length === 0) {
        // A spoofed clip with no spoofed GPS fixes (filename/container clock only)
        // still carries its fake reported span; a clip WITH spoofed fixes relies on
        // resolveEdgeRuns so ambiguous jumps intentionally return null edges.
        return isSpoofed ? { start, end: start + duration } : { start: null, end: null };
    }
    const runs = spoofedRuns(spoofed);
    const spoofedNameNaiveSec = candidate.gpsSpoof?.spoofedNameNaiveSec ?? null;
    const { opening, closing } = resolveEdgeRuns(runs, duration, spoofedNameNaiveSec, candidate.cameraTzSec);
    if (!opening || !closing) return { start: null, end: null };
    const hasRealOpeningClock = candidate.gpsSpoof?.hasRealFilenameTime === true;
    const hasSpoofedOpeningClue =
        spoofedNameNaiveSec !== null && matchesFilenameStart(opening, spoofedNameNaiveSec, candidate.cameraTzSec);
    // A spoofed finalize-stamped container alongside a real filename proves
    // spoofing arrived after recording started (suppressing `start`); asserting
    // `end` also requires `closing.last` to align with that finalize stamp.
    const hasSpoofedClosingStamp = hasRealOpeningClock && isSpoofedLocalTime(candidate.createdUtc, cutoffUnix);
    const hasSpoofedClosingEdge =
        hasSpoofedClosingStamp &&
        matchesClockEdge(closing.last, candidate.createdUtc!.getTime() / 1000, candidate.cameraTzSec);
    // Never advertise an edge clock that directly contradicts the clip's own
    // spoofed opening filename or finalize-stamped container clock.
    const startBlockedByClock = hasSpoofedClosingStamp || (spoofedNameNaiveSec !== null && !hasSpoofedOpeningClue);
    const endBlockedByClock = hasSpoofedClosingStamp && !hasSpoofedClosingEdge;

    const real = realOwnFixRecords(synced, cutoffUnix);
    if (isSpoofed || real.length === 0) {
        const isMonotonic =
            runs.length === 1 || (closing.first >= opening.last && closing.last - opening.first <= duration + 3);
        const spanSec = isMonotonic
            ? closing.last - opening.first + 1
            : runs.reduce((sum, run) => sum + (run.last - run.first + 1), 0);
        const spansFullClip = spanSec >= duration - MIN_REAL_HOLE_SEC;
        const canStart = !startBlockedByClock && (spansFullClip || hasSpoofedOpeningClue);
        const canEnd = !endBlockedByClock && (spansFullClip || hasSpoofedClosingEdge);
        return { start: canStart ? opening.first : null, end: canEnd ? closing.last : null };
    }

    const end = start + duration;
    let maxInternalHole = 0;
    let secondInternalHole = 0;
    for (let i = 1; i < real.length; i++) {
        const gap = real[i]!.unixSeconds - real[i - 1]!.unixSeconds;
        if (gap >= maxInternalHole) {
            secondInternalHole = maxInternalHole;
            maxInternalHole = gap;
        } else if (gap > secondInternalHole) {
            secondInternalHole = gap;
        }
    }
    return resolveMixedClockEdges({
        opening,
        closing,
        runCount: runs.length,
        durationSec: duration,
        leadHole: real[0]!.unixSeconds - start,
        tailHole: end - real.at(-1)!.unixSeconds,
        maxInternalHole,
        secondInternalHole,
        realSpan: real.at(-1)!.unixSeconds - real[0]!.unixSeconds,
        hasSpoofedOpeningClue,
        hasSpoofedClosingEdge,
        startBlockedByClock,
        endBlockedByClock,
    });
}

/**
 * Stretches of the recording that lack real GPS due to spoofing, on its own
 * real clock. Records are sorted by GPS time, so spoofed fixes always come
 * last, wherever in the file they were written: only the holes they leave
 * between the real rows say where they belong. For a `gpsSpoof`-marked clip
 * whose spoofing left no spoofed GPS fixes (clock-only spoofing, signal loss,
 * rear-only clip, or directory-log `timeAssociation` clip), the unfixed holes
 * on `[clipStart, clipEnd]` are returned directly so trip-level spans still
 * carve out any real fixes cleanly. `offsetSec` moves the real rows onto the
 * clock of a GPS-calibrated trip.
 */
export function spoofedStretches(
    candidate: Pick<VideoCandidate, "records" | "startUtc" | "durationSec" | "wallDurationSec" | "gpsSpoof">,
    cutoffUnix: number,
    offsetSec = 0,
): [start: number, end: number][] {
    const synced = syncedOwnRecords(candidate);
    const spoofed = synced.filter((record) => isSpoofedRecord(record, cutoffUnix));
    if (spoofed.length === 0 && !candidate.gpsSpoof) return [];
    const real = realOwnFixRecords(synced, cutoffUnix);
    const clipStart = candidate.startUtc;
    const clipEnd = clipStart + (candidate.wallDurationSec ?? candidate.durationSec);
    if (clipEnd <= clipStart) return [];
    if (real.length === 0) return [[clipStart, clipEnd]];
    // If GPS Sync shifted every real fix completely off this clip, do not
    // fabricate a full-clip spoof stretch out of the empty window.
    if (
        !real.some((record) => record.unixSeconds + offsetSec >= clipStart && record.unixSeconds + offsetSec < clipEnd)
    ) {
        return [];
    }
    // Place real fixes on the calibrated footage axis, clamped to [clipStart, clipEnd]
    // so neither positive nor negative GPS Sync offsets can leak past the clip or hide
    // a real stretch exposed at either edge.
    const holes: [number, number][] = [];
    let previous = clipStart;
    for (const record of real) {
        const time = Math.max(clipStart, Math.min(clipEnd, record.unixSeconds + offsetSec));
        if (time - previous > MIN_REAL_HOLE_SEC) holes.push([previous, time]);
        if (time > previous) previous = time;
    }
    if (clipEnd - previous > MIN_REAL_HOLE_SEC) holes.push([previous, clipEnd]);
    if (holes.length <= 1 || spoofed.length === 0) return holes;
    const runs = spoofedRuns(spoofed);
    if (runs.length !== 1) return holes;
    const runDur = runs[0]!.last - runs[0]!.first;
    const fitting = holes.filter(([a, b]) => b - a + 1 >= runDur);
    if (fitting.length > 0) return fitting;
    // A GPS Sync shift can trim the sole spoofed stretch below `runDur` while
    // opening a smaller margin at the opposite edge; keep the longest hole(s)
    // so one spoofed run does not manufacture a second span at that margin.
    const maxDur = Math.max(...holes.map(([a, b]) => b - a));
    return holes.filter(([a, b]) => b - a >= maxDur - 1);
}

/**
 * Start of a recording whose filename clock lied at recording start until its
 * receiver recovered. Its only anchor is then the first real fix, which came
 * after the spoofed or lost stretch the file opens with; null when that does
 * not apply. A spoofed container stamp alone is not enough because many
 * cameras write `mvhd.creation_time` on file close (spoofing at the end).
 */
function recoverSpoofedStartUtc(candidate: VideoCandidate): number | null {
    const mark = candidate.gpsSpoof;
    if (!mark || mark.spoofedNameNaiveSec === null || candidate.startSource !== "gps") return null;
    const synced = syncedOwnRecords(candidate);
    const spoofed = synced.filter((record) => isSpoofedRecord(record, mark.cutoffUnix));
    // Prefer valid real fixes so real-clock V-status / accel-only rows emitted
    // alongside spoofed stretches cannot hide internal/tail holes; fall back to
    // clock-synced real rows only when the clip has no valid real position fix.
    const realFixes = realOwnFixRecords(synced, mark.cutoffUnix);
    const real =
        realFixes.length > 0 ? realFixes : synced.filter((record) => !isSpoofedRecord(record, mark.cutoffUnix));
    if (real.length === 0) return null;
    const firstReal = real[0]!.unixSeconds;
    const duration = candidate.wallDurationSec ?? candidate.durationSec;
    // Real fixes normally run to the end of the file (last second has no fix
    // after it). Without tail fixes to distinguish a silent end dropout from an
    // opening dropout, all unfixed time is attributed to the lead stretch unless
    // a spoofed run in the tail bounds it below.
    const realSpan = real.at(-1)!.unixSeconds - firstReal;
    const initialLeadSec = duration - 1 - realSpan;
    let leadSec = initialLeadSec;
    const runs = spoofedRuns(spoofed);
    const naiveSec = mark.spoofedNameNaiveSec;
    // Any spoofed run that does not belong to the opening spoof stretch came
    // from the tail (after real GPS recovered), so subtract its duration from
    // `leadSec`; silent gaps and brief dropouts inside the opening spoof stay.
    const openingMatch = findUniqueOpeningRun(runs, naiveSec, candidate.cameraTzSec);
    let openingRun = openingMatch.run;
    if (openingMatch.ambiguity === "clock-jump") return null;
    if (openingMatch.ambiguity === "tie") {
        // Tied within one opening window: keep the earliest matching run on a
        // monotonic clip, otherwise refuse.
        if (
            runs.length > 0 &&
            runs.at(-1)!.last - runs[0]!.first <= duration + 3 &&
            matchesFilenameStart(runs[0]!, naiveSec, candidate.cameraTzSec)
        ) {
            openingRun = runs[0]!;
        } else {
            return null;
        }
    }
    const openingRuns = new Set<SpoofRun>();
    let minOpeningSec = 0;
    if (openingRun) {
        openingRuns.add(openingRun);
        let openingEnd = openingRun.last;
        for (const run of runs) {
            // A subsequent run on the same fake clock separated by less than the
            // real-GPS span cannot lie after real GPS — it continues the opening
            // spoof stretch across a brief (>2 s) signal dropout.
            if (
                run.first > openingEnd &&
                run.first - openingEnd < realSpan &&
                run.last - openingRun.first <= initialLeadSec
            ) {
                openingRuns.add(run);
                openingEnd = run.last;
            }
        }
        minOpeningSec = openingEnd - openingRun.first + 1;
    }
    // Missing-fix holes inside `real` are already counted inside `realSpan`,
    // so non-opening spoof runs that fit inside those internal holes must not
    // be subtracted a second time from `leadSec`.
    const internalHoles: number[] = [];
    for (let i = 1; i < real.length; i++) {
        const gap = real[i]!.unixSeconds - real[i - 1]!.unixSeconds;
        if (gap > MIN_REAL_HOLE_SEC) internalHoles.push(gap - 1);
    }
    // Match non-opening runs by best-fit decreasing so backward-jumped run order
    // cannot waste a wide internal hole on a short run and starve a longer one.
    const nonOpeningRuns = runs
        .filter((run) => !openingRuns.has(run))
        .map((run) => run.last - run.first + 1)
        .sort((a, b) => b - a);
    for (const runSec of nonOpeningRuns) {
        let bestIdx = -1;
        let bestHole = Number.POSITIVE_INFINITY;
        for (let i = 0; i < internalHoles.length; i++) {
            const hole = internalHoles[i]!;
            if (hole > 0 && hole + 1 >= runSec && hole < bestHole) {
                bestHole = hole;
                bestIdx = i;
            }
        }
        if (bestIdx >= 0) {
            const remaining = internalHoles[bestIdx]! - runSec;
            if (remaining > 0) internalHoles[bestIdx] = remaining;
            else internalHoles.splice(bestIdx, 1);
            continue;
        }
        leadSec -= runSec;
    }
    leadSec = Math.max(minOpeningSec, leadSec);
    return leadSec > 0 ? firstReal - leadSec : null;
}

/**
 * Container stamp when it is not spoofed under the active repair; null once
 * the repair marks it as a future fake stamp.
 */
export function realCreatedUtc(candidate: Pick<VideoCandidate, "createdUtc" | "gpsSpoof">): Date | null {
    const mark = candidate.gpsSpoof;
    if (!mark || !candidate.createdUtc) return candidate.createdUtc;
    return nonSpoofedLocalTime(candidate.createdUtc, mark.cutoffUnix);
}

/** Embedded frame-0 UTC hint when it is not spoofed under the active repair. */
export function realEmbeddedStartUtcHint(
    candidate: Pick<VideoCandidate, "embeddedStartUtcHint" | "gpsSpoof">,
): number | null {
    const mark = candidate.gpsSpoof;
    const hint = candidate.embeddedStartUtcHint;
    if (!mark || hint === null) return hint;
    return Number.isFinite(hint) && hint > mark.cutoffUnix ? null : hint;
}

/** Records that still count as GPS for a recording the repair marked. */
export function withoutSpoofedRecords(candidate: Pick<VideoCandidate, "records" | "gpsSpoof">): GpsRecord[] {
    const mark = candidate.gpsSpoof;
    if (!mark) return candidate.records;
    return candidate.records.filter((record) => !isSpoofedRecord(record, mark.cutoffUnix));
}

/**
 * First step of a clock pass: marks the recordings with a spoofed clock while
 * the repair is on and clears every mark otherwise. Must run before any clock
 * estimate reads records, so spoofed fixes cannot calibrate a zone.
 */
export function markGpsSpoofCandidates(
    candidates: readonly VideoCandidate[],
    parseFilenameTime: (candidate: VideoCandidate) => Date | null,
): void {
    stateVersion += 1;
    const current = repair;
    for (const candidate of candidates) {
        candidate.gpsSpoof = undefined;
        if (!current) continue;
        const { cutoffUnix } = current;
        const filenameTime = parseFilenameTime(candidate);
        if (!hasSpoofedClock(candidate, filenameTime, cutoffUnix)) continue;
        const isSpoofedName = isSpoofedLocalTime(filenameTime, cutoffUnix);
        candidate.gpsSpoof = {
            cutoffUnix,
            reportedStartUtc: candidate.startUtc,
            isEstimated: false,
            spoofedNameNaiveSec: isSpoofedName ? filenameTime!.getTime() / 1000 : null,
            hasRealFilenameTime: filenameTime !== null && !isSpoofedName,
        };
    }
}

/**
 * Last step of a clock pass, after every start is derived: records each
 * marked recording's own start, then moves the planned ones next to their
 * anchors. An anchor that turned out spoofed itself is ignored, and so is the
 * placement of a recording that has a real start of its own by now: GPS read
 * after the plan knows better than an estimate.
 */
export function placeGpsSpoofCandidates(
    candidates: readonly VideoCandidate[],
    anchorPool: readonly VideoCandidate[] = candidates,
): void {
    const current = repair;
    if (!current) return;
    stateVersion += 1;
    const byKey = new Map<string, VideoCandidate>();
    if (anchorPool !== candidates) {
        for (const candidate of anchorPool) {
            byKey.set(vendorFileKey(candidate), candidate);
        }
    }
    for (const candidate of candidates) {
        byKey.set(vendorFileKey(candidate), candidate);
        const mark = candidate.gpsSpoof;
        if (!mark) continue;
        candidate.startUtc = recoverSpoofedStartUtc(candidate) ?? candidate.startUtc;
        mark.reportedStartUtc = candidate.startUtc;
        mark.isEstimated = false;
    }
    for (const candidate of candidates) {
        const mark = candidate.gpsSpoof;
        if (!mark || mark.reportedStartUtc <= current.cutoffUnix) continue;
        const placement = current.placements.get(vendorFileKey(candidate));
        if (!placement) continue;
        const anchor = byKey.get(placement.anchorKey);
        if (!anchor || anchor.startUtc > current.cutoffUnix) continue;
        const edge =
            placement.anchorEdge === "end"
                ? anchor.startUtc + (anchor.wallDurationSec ?? anchor.durationSec)
                : anchor.startUtc;
        candidate.startUtc = edge + placement.offsetSec;
        mark.isEstimated = true;
    }
}

export function _resetForTests(): void {
    repair = null;
    stateVersion += 1;
}
