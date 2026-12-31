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

/** The active repair, or null while the user has not turned it on. */
export function activeGpsSpoofRepair(): GpsSpoofRepair | null {
    return repair;
}

/** Turns the repair on (with the placements known so far) or off. The caller
 *  re-runs the clock pass and regroups. */
export function setGpsSpoofRepair(next: GpsSpoofRepair | null): void {
    repair = next;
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
    candidate: Pick<VideoCandidate, "records" | "createdUtc">,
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
 * Whether any clock of the recording is spoofed: a GPS record, the file name
 * or the container stamp. The file name is the camera's local time and the
 * container stamp may be too, so they get a day of slack; the margin dwarfs
 * it. startUtc is not read: with the repair on it may already be an estimate.
 */
export function hasSpoofedClock(
    candidate: Pick<VideoCandidate, "records" | "createdUtc">,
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

/** Mirrors firstSyncedRecord: own clock-synced records regardless of position fix state. */
function syncedOwnRecords(candidate: Pick<VideoCandidate, "records">): GpsRecord[] {
    return candidate.records.filter(
        (record) =>
            !record.timeUnsynced &&
            !record.externalTrack &&
            !record.timeAssociation &&
            Number.isFinite(record.unixSeconds),
    );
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

/** How well `run` matches the start-of-file filename clock (`naiveSec`). Lower is better. */
function openingRunDistance(run: SpoofRun, naiveSec: number, cameraTzSec: number | null): number {
    if (cameraTzSec !== null) return Math.abs(run.first - (naiveSec - cameraTzSec));
    // Without a known camera zone, the opening run's UTC start differs from the
    // local filename time by a real 15-minute timezone offset.
    const delta = naiveSec - run.first;
    const inTzRange = Math.abs(delta) <= 14 * 3600 + 300;
    const tzResidual = Math.abs(delta - Math.round(delta / 900) * 900);
    return (inTzRange ? 0 : DAY_SEC) + tzResidual * 1000 + Math.abs(delta) / 1000;
}

/** Tolerance between a clip's opening filename clock and its opening spoofed GPS fix. */
const FILENAME_START_TOLERANCE_SEC = 15;

/** Whether `run` plausibly starts at `naiveSec` under a valid camera timezone offset (or UTC). */
function matchesFilenameStart(run: SpoofRun, naiveSec: number, cameraTzSec: number | null): boolean {
    const delta = naiveSec - run.first;
    if (Math.abs(delta) <= FILENAME_START_TOLERANCE_SEC) return true;
    if (cameraTzSec !== null) return Math.abs(delta - cameraTzSec) <= FILENAME_START_TOLERANCE_SEC;
    return (
        Math.abs(delta) <= 14 * 3600 + FILENAME_START_TOLERANCE_SEC &&
        Math.abs(delta - Math.round(delta / 900) * 900) <= FILENAME_START_TOLERANCE_SEC
    );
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
    if (runs.at(-1)!.last - runs[0]!.first <= durationSec + 3) {
        return { opening: runs[0]!, closing: runs.at(-1)! };
    }
    if (runs.length === 2 && naiveSec !== null) {
        const [a, b] = [runs[0]!, runs[1]!];
        const aMatches = matchesFilenameStart(a, naiveSec, cameraTzSec);
        const bMatches = matchesFilenameStart(b, naiveSec, cameraTzSec);
        if (aMatches && !bMatches) return { opening: a, closing: b };
        if (bMatches && !aMatches) return { opening: b, closing: a };
        if (aMatches && bMatches) {
            const opening =
                openingRunDistance(a, naiveSec, cameraTzSec) <= openingRunDistance(b, naiveSec, cameraTzSec) ? a : b;
            return { opening, closing: opening === a ? b : a };
        }
    }
    return { opening: null, closing: null };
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
    if (spoofed.length === 0) return { start: null, end: null };
    const start = candidate.gpsSpoof?.reportedStartUtc ?? candidate.startUtc;
    const duration = candidate.wallDurationSec ?? candidate.durationSec;
    const runs = spoofedRuns(spoofed);
    const { opening, closing } = resolveEdgeRuns(
        runs,
        duration,
        candidate.gpsSpoof?.spoofedNameNaiveSec ?? null,
        candidate.cameraTzSec,
    );
    const isSpoofed = candidate.gpsSpoof !== undefined && start > cutoffUnix;
    const real = synced.filter((record) => !isSpoofedRecord(record, cutoffUnix));
    if (isSpoofed || real.length === 0) {
        return { start: opening?.first ?? null, end: closing?.last ?? null };
    }

    const end = start + duration;
    const leadHole = real[0]!.unixSeconds - start;
    const tailHole = end - real.at(-1)!.unixSeconds;
    // Allow 1 s of boundary rounding: 1 Hz fixes at [0..29] span 29 s inside a 30 s hole.
    let canStart = opening !== null && leadHole > MIN_REAL_HOLE_SEC && leadHole + 1 >= opening.last - opening.first;
    let canEnd = closing !== null && tailHole > MIN_REAL_HOLE_SEC && tailHole + 1 >= closing.last - closing.first;
    if (runs.length === 1 && canStart && canEnd) {
        if (candidate.gpsSpoof?.spoofedNameNaiveSec !== null && candidate.gpsSpoof?.spoofedNameNaiveSec !== undefined) {
            canEnd = false;
        } else if (candidate.gpsSpoof?.hasRealFilenameTime && isSpoofedLocalTime(candidate.createdUtc, cutoffUnix)) {
            canStart = false;
        } else {
            // One spoofed run fits both ends with no unambiguous start-vs-end clock clue: refuse rather than guess.
            canStart = false;
            canEnd = false;
        }
    }
    return { start: canStart && opening ? opening.first : null, end: canEnd && closing ? closing.last : null };
}

/**
 * Stretches of the recording that its spoofed fixes cover, on its own real
 * clock. Records are sorted by their GPS time, so spoofed ones always come
 * last, wherever in the file they were written: only the holes they leave
 * between the real rows say where they belong. `offsetSec` moves the real rows
 * onto the clock of a GPS-calibrated trip.
 */
export function spoofedStretches(
    candidate: Pick<VideoCandidate, "records" | "startUtc" | "durationSec" | "wallDurationSec">,
    cutoffUnix: number,
    offsetSec = 0,
): [start: number, end: number][] {
    const synced = syncedOwnRecords(candidate);
    const spoofed = synced.filter((record) => isSpoofedRecord(record, cutoffUnix));
    if (spoofed.length === 0) return [];
    const real = synced.filter((record) => !isSpoofedRecord(record, cutoffUnix));
    const clipStart = candidate.startUtc;
    const clipEnd = clipStart + (candidate.wallDurationSec ?? candidate.durationSec);
    if (real.length === 0) {
        return clipEnd > clipStart ? [[clipStart, clipEnd]] : [];
    }
    // Find holes on the unshifted footage axis first so a manual GPS Sync
    // offset cannot manufacture a fake leading/trailing hole or leak past the clip.
    const holes: Array<{ start: number; end: number; hasRealBefore: boolean; hasRealAfter: boolean }> = [];
    let previous = clipStart;
    let hasRealBefore = false;
    for (const record of real) {
        const time = record.unixSeconds;
        if (time - previous > MIN_REAL_HOLE_SEC) {
            holes.push({ start: previous, end: time, hasRealBefore, hasRealAfter: true });
        }
        if (time >= previous) {
            previous = time;
            hasRealBefore = true;
        }
    }
    if (clipEnd - previous > MIN_REAL_HOLE_SEC) {
        holes.push({ start: previous, end: clipEnd, hasRealBefore, hasRealAfter: false });
    }
    const runs = spoofedRuns(spoofed);
    let selected = holes;
    if (runs.length === 1) {
        const runDur = runs[0]!.last - runs[0]!.first;
        const fitting = holes.filter((hole) => hole.end - hole.start + 1 >= runDur);
        if (fitting.length > 0) selected = fitting;
    }
    const clamp = (t: number) => Math.max(clipStart, Math.min(clipEnd, t));
    const out: [number, number][] = [];
    for (const hole of selected) {
        const from = hole.hasRealBefore ? clamp(hole.start + offsetSec) : clipStart;
        const to = hole.hasRealAfter ? clamp(hole.end + offsetSec) : clipEnd;
        if (to - from > MIN_REAL_HOLE_SEC) out.push([from, to]);
    }
    return out;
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
    const real = synced.filter((record) => !isSpoofedRecord(record, mark.cutoffUnix));
    if (real.length === 0) return null;
    const firstReal = real[0]!.unixSeconds;
    const duration = candidate.wallDurationSec ?? candidate.durationSec;
    // Real fixes normally run to the end of the file (last second has no fix
    // after it). Without tail fixes to distinguish a silent end dropout from an
    // opening dropout, all unfixed time is attributed to the lead stretch unless
    // a spoofed run in the tail bounds it below.
    let leadSec = duration - 1 - (real.at(-1)!.unixSeconds - firstReal);
    const runs = spoofedRuns(spoofed);
    const naiveSec = mark.spoofedNameNaiveSec;
    if (runs.length === 1) {
        // A single spoofed run that does not match the opening filename clock
        // belongs to the tail (after real GPS recovered), so subtract it.
        if (!matchesFilenameStart(runs[0]!, naiveSec, candidate.cameraTzSec)) {
            leadSec -= runs[0]!.last - runs[0]!.first + 1;
        }
    } else if (runs.length > 1) {
        // Spoofed again later: only the opening run (matching the start filename clock)
        // comes before real GPS; a backward clock jump puts the tail run first in `spoofed`.
        let openingRun = runs[0]!;
        let bestScore = openingRunDistance(openingRun, naiveSec, candidate.cameraTzSec);
        for (let i = 1; i < runs.length; i++) {
            const score = openingRunDistance(runs[i]!, naiveSec, candidate.cameraTzSec);
            if (score < bestScore) {
                bestScore = score;
                openingRun = runs[i]!;
            }
        }
        leadSec = Math.min(leadSec, openingRun.last - openingRun.first + 1);
    }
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
export function placeGpsSpoofCandidates(candidates: readonly VideoCandidate[]): void {
    const current = repair;
    if (!current) return;
    const byKey = new Map<string, VideoCandidate>();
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
}
