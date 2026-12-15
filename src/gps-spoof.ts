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
    const localCutoff = cutoffUnix + DAY_SEC;
    const name = filenameTime?.getTime();
    if (name !== undefined && Number.isFinite(name) && name / 1000 > localCutoff) return true;
    const created = candidate.createdUtc?.getTime();
    return created !== undefined && Number.isFinite(created) && created / 1000 > localCutoff;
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
        candidate.gpsSpoof =
            current && hasSpoofedClock(candidate, parseFilenameTime(candidate), current.cutoffUnix)
                ? { cutoffUnix: current.cutoffUnix, reportedStartUtc: candidate.startUtc, isEstimated: false }
                : undefined;
    }
}

/**
 * Last step of a clock pass, after every start is derived: records each
 * marked recording's own start, then moves the planned ones next to their
 * anchors. An anchor that turned out spoofed itself is ignored.
 */
export function placeGpsSpoofCandidates(candidates: readonly VideoCandidate[]): void {
    const current = repair;
    if (!current) return;
    const byKey = new Map<string, VideoCandidate>();
    for (const candidate of candidates) byKey.set(vendorFileKey(candidate), candidate);
    for (const candidate of candidates) {
        const mark = candidate.gpsSpoof;
        if (!mark) continue;
        mark.reportedStartUtc = candidate.startUtc;
        mark.isEstimated = false;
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
