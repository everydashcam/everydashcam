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
    /** True when the file name is spoofed: the camera's clock was already fake
     *  when the recording began. */
    hasSpoofedName: boolean;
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
    if (candidate.records.some((record) => isSpoofedRecord(record, cutoffUnix))) return true;
    return isSpoofedLocalTime(filenameTime, cutoffUnix) || isSpoofedLocalTime(candidate.createdUtc, cutoffUnix);
}

function isSpoofedLocalTime(time: Date | null, cutoffUnix: number): boolean {
    const ms = time?.getTime();
    return ms !== undefined && Number.isFinite(ms) && ms / 1000 > cutoffUnix + DAY_SEC;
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

/** The fake clock of a recording's first and last spoofed fix; null without any. */
export function spoofedClockRange(
    candidate: Pick<VideoCandidate, "records">,
    cutoffUnix: number,
): [first: number, last: number] | null {
    const spoofed = syncedOwnRecords(candidate).filter((record) => isSpoofedRecord(record, cutoffUnix));
    return spoofed.length > 0 ? [spoofed[0]!.unixSeconds, spoofed.at(-1)!.unixSeconds] : null;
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
    const real = synced.filter((record) => !isSpoofedRecord(record, cutoffUnix));
    if (real.length === synced.length) return [];
    const end = candidate.startUtc + (candidate.wallDurationSec ?? candidate.durationSec);
    const out: [number, number][] = [];
    let previous = candidate.startUtc;
    for (const time of [...real.map((record) => record.unixSeconds + offsetSec), end]) {
        if (time - previous > MIN_REAL_HOLE_SEC) out.push([previous, time]);
        previous = Math.max(previous, time);
    }
    return out;
}

/**
 * Start of a recording whose clocks all lied until its receiver recovered. Its
 * only anchor is then the first real fix, which came after the spoofed stretch
 * the file opens with; null when that does not apply.
 */
function startBeforeRecovery(candidate: VideoCandidate, mark: GpsSpoofMark): number | null {
    if (!mark.hasSpoofedName || candidate.startSource !== "gps") return null;
    const synced = syncedOwnRecords(candidate);
    const spoofed = synced.filter((record) => isSpoofedRecord(record, mark.cutoffUnix));
    const real = synced.filter((record) => !isSpoofedRecord(record, mark.cutoffUnix));
    if (spoofed.length === 0 || real.length === 0) return null;
    const firstReal = real[0]!.unixSeconds;
    const duration = candidate.wallDurationSec ?? candidate.durationSec;
    // Real fixes run to the end of the file, whose last second has no fix after it.
    let leadSec = duration - 1 - (real.at(-1)!.unixSeconds - firstReal);
    // Spoofed again later: only the first run of the fake clock comes before.
    const jump = spoofed.findIndex(
        (record, i) => i > 0 && record.unixSeconds - spoofed[i - 1]!.unixSeconds > MIN_REAL_HOLE_SEC,
    );
    if (jump > 0) leadSec = Math.min(leadSec, spoofed[jump - 1]!.unixSeconds - spoofed[0]!.unixSeconds + 1);
    return leadSec > 0 ? firstReal - leadSec : null;
}

/**
 * The container stamp a clock pass may use. Some cameras name a file before
 * the fake time reaches their clock and stamp the container after: the name
 * then still holds the real start, and the spoofed stamp must not override
 * it. With a spoofed or missing name the stamp stays, so the recording keeps
 * its fake clock and goes to the planner.
 */
export function usableCreatedUtc(
    candidate: Pick<VideoCandidate, "createdUtc" | "gpsSpoof">,
    filenameTime: Date | null,
): Date | null {
    const mark = candidate.gpsSpoof;
    if (!mark || !candidate.createdUtc || !filenameTime) return candidate.createdUtc;
    const localCutoffMs = (mark.cutoffUnix + DAY_SEC) * 1000;
    return candidate.createdUtc.getTime() > localCutoffMs && filenameTime.getTime() <= localCutoffMs
        ? null
        : candidate.createdUtc;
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
        candidate.gpsSpoof = {
            cutoffUnix,
            reportedStartUtc: candidate.startUtc,
            isEstimated: false,
            hasSpoofedName: isSpoofedLocalTime(filenameTime, cutoffUnix),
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
        candidate.startUtc = startBeforeRecovery(candidate, mark) ?? candidate.startUtc;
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
