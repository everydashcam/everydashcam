// Trip-level planning for user-supplied GPX files which survived every
// classifier and basename-sidecar rule. Timestamp overlap is recommendation
// evidence only; the modal still requires the user to confirm every mapping.

import { isTripClockSpoofed } from "../gps-spoof-trip.js";
import { t } from "../i18n/index.js";
import { mergeIntoGpsLog, recordsHaveGps } from "../parser.js";
import { usableCandidateRecords } from "../stale-gps.js";
import type { GpxTimeRange } from "../parsers/sidecars/gpx.js";
import type { GpsRecord, ParsedLog, VendorFile } from "../parsers/types.js";
import { pickFrameChannel, tripAllCandidates, type Trip, type VideoCandidate } from "../trips.js";
import { vendorFileKey } from "../vendor-file-key.js";
import { formatTripTitle } from "./format.js";
import type { LooseGpxChoice, LooseGpxPlan, LooseGpxTarget, ParsedLooseGpx } from "./loose-gpx.js";

function vendorFileForTripAnchor(trip: Trip): VendorFile | null {
    const first = trip.frames[0];
    const picked = first ? pickFrameChannel(first, "front") : null;
    if (!picked) return null;
    return {
        file: picked.candidate.file,
        relativePath: picked.candidate.relativePath,
        sourceKey: picked.candidate.sourceKey,
    };
}

function tripFootageRanges(trip: Trip): GpxTimeRange[] {
    return trip.timeline.segments.map((segment) => ({
        startUnix: segment.wallStart,
        endUnix: segment.wallStart + segment.wallDurationSec,
    }));
}

/** Replacement is safe only on a settled trip whose raw records belong
 *  entirely to one manual assignment on a single recording owner. */
function replaceableTrack(
    candidates: readonly VideoCandidate[],
): { trackKey: string; ownerVideoKey: string } | undefined {
    let trackKey: string | undefined;
    let ownerVideoKey: string | undefined;
    for (const candidate of candidates) {
        // Dense merges can keep earlier manual points in every time bucket.
        // Extractor attribution still protects the parsed camera/log/sidecar.
        if (candidate.metadataReady !== true || candidate.appliedExtractors.length > 0) return;
        for (const record of candidate.records) {
            if (record.externalTrack !== true || !record.externalTrackKey || !record.videoKey) return;
            if (trackKey !== undefined && trackKey !== record.externalTrackKey) return;
            if (ownerVideoKey !== undefined && ownerVideoKey !== record.videoKey) return;
            trackKey = record.externalTrackKey;
            ownerVideoKey = record.videoKey;
        }
    }
    return trackKey && ownerVideoKey ? { trackKey, ownerVideoKey } : undefined;
}

/** One destination per derived trip, never one per clip/channel. Native logs,
 *  exact sidecars and known pending embedded streams protect the whole trip. */
export function looseGpxTargets(
    trips: readonly Trip[],
    protectedGpsVideoKeys: ReadonlySet<string> = new Set(),
): LooseGpxTarget[] {
    const targets: LooseGpxTarget[] = [];
    for (const trip of trips) {
        const anchor = vendorFileForTripAnchor(trip);
        if (!anchor) continue;
        const candidates = tripAllCandidates(trip);
        const videoKey = vendorFileKey(anchor);
        const hasPendingGps = candidates.some((candidate) => protectedGpsVideoKeys.has(vendorFileKey(candidate)));
        const hasUsableGps = candidates.some((candidate) => recordsHaveGps(usableCandidateRecords(candidate)));
        const replaceable = hasUsableGps && !hasPendingGps ? replaceableTrack(candidates) : undefined;
        const isClockSpoofed = isTripClockSpoofed(trip);
        targets.push({
            mp4Filename: anchor.file.name,
            videoKey,
            label: isClockSpoofed ? t("trip.gpsSpoofed.title") : formatTripTitle(trip),
            hasGps: hasUsableGps || hasPendingGps,
            ...(replaceable === undefined
                ? {}
                : { replacement: { ...replaceable, videoKeys: candidates.map(vendorFileKey) } }),
            // Filesystem mtime and unplaced spoofed clocks are not trustworthy
            // recording times for automatic GPX overlap recommendations.
            timeReliable:
                !isClockSpoofed &&
                candidates.every((candidate) => candidate.startSource !== "mtime" && !candidate.hasUncalibratedClock),
            footageRanges: tripFootageRanges(trip),
        });
    }
    return targets;
}

function overlapSeconds(a: readonly GpxTimeRange[], b: readonly GpxTimeRange[]): number {
    let total = 0;
    for (const left of a) {
        for (const right of b) {
            const start = Math.max(left.startUnix, right.startUnix);
            const end = Math.min(left.endUnix, right.endUnix);
            // Inclusive overlap makes a one-point GPX at a valid video instant
            // a match even though its mathematical duration is zero.
            if (end >= start) total += Math.max(0.001, end - start);
        }
    }
    return total;
}

function choiceFor(track: ParsedLooseGpx, target: LooseGpxTarget): LooseGpxChoice {
    if (!track.hasExplicitTimezone || !target.timeReliable) {
        return { target, timeMatch: "uncertain", overlapSec: 0 };
    }
    const overlapSec = overlapSeconds(track.timeRanges, target.footageRanges);
    return { target, timeMatch: overlapSec > 0 ? "overlap" : "none", overlapSec };
}

function choiceRank(track: ParsedLooseGpx, choice: LooseGpxChoice): number {
    if (choice.target.hasGps) return canAssignLooseGpx(track, choice.target) ? 3 : 4;
    if (choice.timeMatch === "overlap") return 0;
    if (choice.timeMatch === "uncertain") return 1;
    return 2;
}

/** Builds per-track choices and conservative one-to-one recommendations. A
 *  pair is preselected only when it is the track's sole reliable overlap and
 *  no other track also overlaps that destination. */
export function planLooseGpxAssignments(
    tracks: readonly ParsedLooseGpx[],
    targets: readonly LooseGpxTarget[],
): LooseGpxPlan[] {
    const plans: LooseGpxPlan[] = tracks.map((track) => {
        const choices = targets.map((target) => choiceFor(track, target));
        choices.sort((a, b) => choiceRank(track, a) - choiceRank(track, b) || b.overlapSec - a.overlapSec);
        return { track, choices, recommendedVideoKey: null };
    });

    const overlapOwners = new Map<string, number>();
    for (const plan of plans) {
        if (!recordsHaveGps(plan.track.records)) continue;
        for (const choice of plan.choices) {
            if (choice.target.hasGps || choice.timeMatch !== "overlap") continue;
            overlapOwners.set(choice.target.videoKey, (overlapOwners.get(choice.target.videoKey) ?? 0) + 1);
        }
    }
    for (const plan of plans) {
        if (!recordsHaveGps(plan.track.records)) continue;
        const matches = plan.choices.filter((choice) => !choice.target.hasGps && choice.timeMatch === "overlap");
        if (matches.length !== 1) continue;
        const key = matches[0]!.target.videoKey;
        if (overlapOwners.get(key) === 1) plan.recommendedVideoKey = key;
    }
    return plans;
}

export interface LooseGpxAssignment {
    track: ParsedLooseGpx;
    target: LooseGpxTarget;
}

/** Every assignment requires a usable GPS fix. Replacements are never
 *  suggested by the match planner and require a different source track. */
export function canAssignLooseGpx(track: ParsedLooseGpx, target: LooseGpxTarget): boolean {
    if (!recordsHaveGps(track.records)) return false;
    return !target.hasGps || (target.replacement !== undefined && target.replacement.trackKey !== track.trackKey);
}

function isManualTrackRecord(record: GpsRecord, trackKey: string): boolean {
    return record.externalTrack === true && record.externalTrackKey === trackKey;
}

/** Commits confirmed assignments in one merge. A replacement rebuilds the
 *  existing indexes after removing just the old source at its exact owner. */
export function applyLooseGpxAssignments(
    log: ParsedLog | null,
    assignments: readonly LooseGpxAssignment[],
): { log: ParsedLog | null; assignedFiles: number } {
    const records: GpsRecord[] = [];
    const usedTargets = new Set<string>();
    const replacements = new Map<string, string>();
    for (const { track, target } of assignments) {
        if (!canAssignLooseGpx(track, target) || usedTargets.has(target.videoKey)) continue;
        if (target.replacement) {
            const { trackKey, ownerVideoKey } = target.replacement;
            if (replacements.has(ownerVideoKey)) continue;
            const current = log?.byVideoKey.get(ownerVideoKey);
            if (!current?.length || !current.every((record) => isManualTrackRecord(record, trackKey))) continue;
            if (ownerVideoKey !== target.videoKey && log?.byVideoKey.get(target.videoKey)?.length) continue;
            replacements.set(ownerVideoKey, trackKey);
        }
        usedTargets.add(target.videoKey);
        for (const record of track.records) {
            records.push({
                ...record,
                mp4Filename: target.mp4Filename,
                videoKey: target.videoKey,
                externalTrack: true,
                externalTrackKey: track.trackKey,
            });
        }
    }

    if (records.length === 0) return { log, assignedFiles: 0 };
    if (log && replacements.size > 0) {
        return {
            log: mergeIntoGpsLog(null, {
                ...log,
                records: log.records
                    .filter((record) => {
                        const oldTrackKey =
                            record.videoKey === undefined ? undefined : replacements.get(record.videoKey);
                        return oldTrackKey === undefined || !isManualTrackRecord(record, oldTrackKey);
                    })
                    .concat(records),
            }),
            assignedFiles: usedTargets.size,
        };
    }
    return {
        log: mergeIntoGpsLog(log, { records, appliedExtractors: [], skipped: [] }),
        assignedFiles: usedTargets.size,
    };
}
