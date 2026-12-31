import { lowerBoundBy, nearestIndexBy } from "./sorted-search.js";
// Generic utilities for GpsRecord arrays: distance, binary search for the
// nearest record, position interpolation. Vendor-agnostic.
//
// Vendor-specific parsing lives in src/parsers/<vendor>.ts (see registry).
// Domain types (GpsRecord, ParsedLog, SkippedLine) are defined in
// src/parsers/types.ts; this module re-exports them so existing
// imports `from "./parser.js"` continue to work.

export type { GpsRecord, ParsedLog, SkippedLine } from "./parsers/types.js";

import { mai70NameCore } from "./parsers/filename/_patterns.js";
import { blackvueChannelCloneGroup } from "./parsers/blackvue-clone-group.js";
import type {
    GpsRecord,
    InterpolatedPosition,
    ParsedLog,
    SkippedLine,
    VideoWithRecordingCopies,
} from "./parsers/types.js";
import { vendorFileKey } from "./vendor-file-key.js";
import { hasMeasuredSpeed, hasSpeed, interpolateSpeed, isSameTrackSegment } from "./gps-telemetry.js";
import { haversineKm, wrapDegrees } from "./coordinates.js";

/**
 * Dynamic-acceleration magnitude from a gravity-removed accel triple. Single
 * definition for the max-|G|-wins transplant the merge/dedup layer performs in
 * four places (dedupRecords and thinDenseRecords here, finalizeTrip
 * cross-channel dedup, and registry.mergeAccelSamples), so a
 * collision/downsample never silently drops the strongest impact sample before
 * detectEvents runs. Component form (not a
 * GpsRecord) because mergeAccelSamples compares raw AccelSamples after
 * subtracting the per-file gravity offset. Mirrors events.gMagnitude, but lives
 * here because events.ts imports from this module (importing back would cycle).
 */
export function accelMagnitude(xg: number, yg: number, zg: number): number {
    return Math.hypot(xg, yg, zg);
}

function recordOwnerKey(record: GpsRecord): string {
    if (record.videoKey !== undefined) return record.videoKey;
    const filenameHint = record.filenameAssociation;
    if (filenameHint) {
        return JSON.stringify([
            filenameHint.sourceKey ?? null,
            filenameHint.sourcePath,
            filenameHint.extractorId,
            record.mp4Filename,
        ]);
    }
    const hint = record.timeAssociation;
    return hint ? JSON.stringify([hint.sourceKey ?? null, hint.sourcePath, hint.extractorId]) : record.mp4Filename;
}

/**
 * Deduplicates records by composite key (unixSeconds, lat, lon, video owner).
 * Needed on merge from multiple sources / repeated drag-drops: a re-dropped
 * GPSData file would double brake events, distance, and chart density.
 *
 * Including position and concrete owner allows two files with the same raw
 * basename and timestamp to coexist (equal trees or multi-channel models).
 *
 * On a key collision the first-seen record wins its identity, but the stronger
 * accel triple is transplanted onto it (max-|G| wins). Reason: a parking-mode /
 * cold-start clip without relative offsets keeps identical lat/lon across every
 * row, so its records share one position key and collapse to the first. The
 * impact spike on a later row would be lost, and detectEvents would see no brake.
 * The kept record is cloned rather than mutated: these records are aliased by
 * state.gpsLog buckets and candidate.records, and the raw parser output must
 * stay untouched. Same policy dropTeleportOutliers already applies on drop.
 */
export function dedupRecords(records: GpsRecord[]): GpsRecord[] {
    const indexByKey = new Map<string, number>();
    const out: GpsRecord[] = [];
    for (const r of records) {
        // Relative offsets survive reanchoring and distinguish stationary
        // fixes. Without one, ignore the rewritten placeholder clock so a
        // re-drop still deduplicates against the already-reanchored copy.
        const owner = recordOwnerKey(r);
        const clock = r.timeUnsynced
            ? `u|${Number.isFinite(r.relStartSeconds) ? r.relStartSeconds : ""}`
            : r.unixSeconds;
        const key = `${clock}|${r.lat}|${r.lon}|${owner}|${r.trackSegmentSource ?? ""}|${r.trackSegment ?? ""}`;
        const existingIdx = indexByKey.get(key);
        if (existingIdx === undefined) {
            indexByKey.set(key, out.length);
            out.push(r);
            continue;
        }
        const kept = out[existingIdx]!;
        if (
            accelMagnitude(r.accelXg, r.accelYg, r.accelZg) > accelMagnitude(kept.accelXg, kept.accelYg, kept.accelZg)
        ) {
            out[existingIdx] = { ...kept, accelXg: r.accelXg, accelYg: r.accelYg, accelZg: r.accelZg };
        }
    }
    return out;
}

/**
 * Cap on stored GPS record density. 5 Hz keeps enough sub-second shape for the
 * exported gpmd/GPX tracks and near-exact event timing while still cutting the
 * densest sources (Vueroid ~20 Hz, GoPro ~18 Hz) to a quarter of the memory
 * and index-cache footprint. Thinning only collapses - a source at or below
 * this rate passes through unchanged, nothing is ever interpolated up.
 */
export const GPS_THIN_HZ = 5;

/**
 * Thins records to at most GPS_THIN_HZ per second per file. Denser GPS
 * (Nextbase fmt1 10 Hz, Vueroid ~20 Hz, GoPro ~18 Hz) buys nothing on a
 * map/chart sampled at 1 Hz everywhere else, but multiplies session memory and
 * the IndexedDB index cache by the rate factor - so the merge funnel drops the
 * extras and keeps the one signal that genuinely lives between samples: the
 * strongest gravity-removed accel triple of the bucket is transplanted onto
 * the survivor (max-|G| wins, same policy as dedupRecords), so detectEvents
 * still sees every braking peak.
 *
 * The survivor is the bucket's first record with a valid fix (first record at
 * all when none has one) - a fix acquired mid-bucket must not lose its
 * coordinates to a no-fix placeholder. Records are bucketed by
 * floor(unixSeconds * GPS_THIN_HZ); unsynced records bucket by
 * floor(relStartSeconds * GPS_THIN_HZ) instead (their unixSeconds is a
 * placeholder the time layer rewrites later), and an unsynced record without
 * relStartSeconds passes through untouched - there is no per-record clock to
 * bucket it by, and every such source is 1 Hz anyway.
 *
 * Kept records are referenced, never mutated (they are aliased by state.gpsLog
 * buckets and candidate.records); a transplant clones. Idempotent, so re-merging
 * an already-thinned bucket is a no-op.
 */
export function thinDenseRecords(records: GpsRecord[]): GpsRecord[] {
    const indexByKey = new Map<string, number>();
    const out: GpsRecord[] = [];
    for (const r of records) {
        let bucketKey: string;
        if (r.timeUnsynced) {
            if (r.relStartSeconds === undefined) {
                out.push(r);
                continue;
            }
            // "r|" keeps the relative-offset axis from colliding with a synced
            // record's wall-clock axis in the same bucket.
            bucketKey = `r|${Math.floor(r.relStartSeconds * GPS_THIN_HZ)}`;
        } else {
            bucketKey = String(Math.floor(r.unixSeconds * GPS_THIN_HZ));
        }
        const key = `${bucketKey}|${recordOwnerKey(r)}|${r.trackSegmentSource ?? ""}|${r.trackSegment ?? ""}`;
        const existingIdx = indexByKey.get(key);
        if (existingIdx === undefined) {
            indexByKey.set(key, out.length);
            out.push(r);
            continue;
        }
        const kept = out[existingIdx]!;
        const keptIsStrongest =
            accelMagnitude(kept.accelXg, kept.accelYg, kept.accelZg) >= accelMagnitude(r.accelXg, r.accelYg, r.accelZg);
        if (!isValidGpsFix(kept) && isValidGpsFix(r)) {
            // Fix acquired mid-bucket: this record's coordinates win, but the
            // strongest accel seen so far must ride along (kept already holds
            // the max of every earlier record in this bucket).
            out[existingIdx] = keptIsStrongest
                ? { ...r, accelXg: kept.accelXg, accelYg: kept.accelYg, accelZg: kept.accelZg }
                : r;
        } else if (!keptIsStrongest) {
            out[existingIdx] = { ...kept, accelXg: r.accelXg, accelYg: r.accelYg, accelZg: r.accelZg };
        }
    }
    return out;
}

/**
 * First record whose GPS clock was synced (a real wall-clock time). Cold-start
 * records (`timeUnsynced`) carry a near-epoch placeholder written before the
 * chip decoded satellite time; manually attached external tracks carry another
 * device's clock. Directory-log rows were selected using the video's clock,
 * so using them to calibrate it would be circular. None may anchor the video.
 * Returns null when every record is in one of these categories.
 */
export function firstSyncedRecord(records: GpsRecord[] | null | undefined): GpsRecord | null {
    if (!records) return null;
    for (const r of records) {
        if (!r.timeUnsynced && !r.externalTrack && !r.timeAssociation) return r;
    }
    return null;
}

/** Last record whose GPS clock may anchor the video. Counterpart to
 *  firstSyncedRecord; null when no record may anchor the video. */
export function lastSyncedRecord(records: GpsRecord[] | null | undefined): GpsRecord | null {
    if (!records) return null;
    for (let i = records.length - 1; i >= 0; i--) {
        const record = records[i]!;
        if (!record.timeUnsynced && !record.externalTrack && !record.timeAssociation) return record;
    }
    return null;
}

/**
 * Total trip distance via haversine over all valid GPS fixes.
 * Only isValidGpsFix records are counted - lost-fix points produce
 * coordinate jumps that inflate distance.
 *
 * Accuracy is ~5-15% at 1 Hz with good sky visibility - sufficient for
 * the "distance driven" display, not for precise measurement.
 *
 * Returns distance in km, 0 if fewer than two records.
 */
export function totalDistanceKm(records: GpsRecord[] | null | undefined): number {
    if (!records || records.length < 2) return 0;
    let prev: GpsRecord | null = null;
    let sum = 0;
    for (const r of records) {
        if (!isValidGpsFix(r)) continue;
        if (prev !== null && isSameTrackSegment(prev, r)) {
            sum += haversineKm(prev.lat, prev.lon, r.lat, r.lon);
        }
        prev = r;
    }
    return sum;
}

/**
 * Running distance in km from the first record to each one, aligned
 * index-for-index with `records`. Same rule as totalDistanceKm - only
 * valid fixes advance the total, so a lost-fix jump does not
 * inflate it, and the last element equals totalDistanceKm(records).
 *
 * Precomputed per trip on purpose: the readout row wants "distance so far" at
 * every playhead position, and re-summing haversine over the whole track at
 * timeupdate rate is not something a playback path can afford.
 *
 * Empty input returns an empty array.
 */
export function cumulativeDistanceKm(records: GpsRecord[] | null | undefined): Float64Array {
    if (!records || records.length === 0) return new Float64Array(0);
    const out = new Float64Array(records.length);
    let prev: GpsRecord | null = null;
    let sum = 0;
    for (let i = 0; i < records.length; i++) {
        const r = records[i]!;
        if (isValidGpsFix(r)) {
            if (prev !== null && isSameTrackSegment(prev, r)) sum += haversineKm(prev.lat, prev.lon, r.lat, r.lon);
            prev = r;
        }
        out[i] = sum;
    }
    return out;
}

/**
 * True iff the records carry at least one valid GPS fix. Receiver status alone
 * is insufficient; missing/invalid positions do not count. This is the single
 * gate for every GPS-dependent export option - the GPS-track-only mode, the
 * embedded telemetry track, the .gpx sidecar, and the speed/coords/map overlays
 * - none of which produce anything without a fix. The export panel disables the
 * matching controls and the export pipeline ignores them on a trip that fails
 * this check.
 */
export function recordsHaveGps(records: GpsRecord[] | null | undefined): boolean {
    return !!records && records.some(isValidGpsFix);
}

/** A fix must be safe to project even when a malformed record escapes parsing.
 * Cameras can report (0, 0) during signal loss while still marking it active;
 * a single zero coordinate remains valid on the equator or prime meridian. */
export function isValidGpsFix(record: GpsRecord): boolean {
    return (
        record.active &&
        (record.lat !== 0 || record.lon !== 0) &&
        Number.isFinite(record.lat) &&
        Number.isFinite(record.lon) &&
        Math.abs(record.lat) <= 90 &&
        Math.abs(record.lon) <= 180
    );
}

/** A valid fix with a speed, recorded or estimated from positions: what the
 *  speed readout, the speed chart and its sparkline read. */
export function isSpeedReading(record: GpsRecord): boolean {
    return isValidGpsFix(record) && hasSpeed(record);
}

/** A valid fix with recorded speed: what derived G and the inferred driving
 *  events read, since differentiating a speed estimated from positions
 *  amplifies GPS noise. */
export function isMeasuredSpeedReading(record: GpsRecord): boolean {
    return isValidGpsFix(record) && hasMeasuredSpeed(record);
}

/**
 * Fills bearingDeg in-place using initial bearing toward the next
 * sufficiently distant point. Use ONLY for formats that do not carry course
 * (GoPro GPMF GPS5/GPS9). NMEA-based vendors (70mai, Novatek, BlackVue,
 * Thinkware) carry bearing from RMC - do not overwrite.
 *
 * Look-ahead is needed because GoPro writes 18 Hz sub-points: at 1.5 m/s
 * adjacent points are ~8 cm apart and atan2 on that noise gives a random angle.
 * Scans forward to the first point at distance >= MIN_BEARING_DIST_DEG (~1 m),
 * computes bearing to it, copy-forwards to all intermediate points.
 *
 * Stationary points (speedMs < MIN_BEARING_SPEED_MS) inherit the last valid
 * bearing so the marker does not jitter on coordinate noise.
 * Missing fixes and source boundaries stop the look-ahead; their coordinates
 * cannot supply a heading for the valid track.
 *
 * Mutates input array in place.
 */
export function fillForwardBearings(records: GpsRecord[]): void {
    const MIN_BEARING_DIST_DEG = 1e-5; // ~1.1 m in latitude
    const MIN_BEARING_SPEED_MS = 0.5;
    // Look-ahead cap. Without it, slow movement or GPS noise on a stationary
    // car turns the inner loop into O(n^2): at GoPro 18 Hz for a 1-hour clip
    // (~65k records) a long stall scans tens of millions of pairs per record.
    // 120 samples = ~6.7 s at 18 Hz / ~120 s at 1 Hz - enough to clear 1 m of
    // displacement at any reasonable bearing-bearing speed. Beyond the cap,
    // we treat the segment as stationary noise and inherit lastValid.
    const LOOKAHEAD_CAP = 120;
    let lastValid = 0;
    for (let i = 0; i < records.length; i++) {
        const cur = records[i]!;
        if (!isValidGpsFix(cur)) continue;
        if (cur.speedMs < MIN_BEARING_SPEED_MS) {
            cur.bearingDeg = lastValid;
            continue;
        }
        // Scan forward for enough displacement.
        let next: GpsRecord | null = null;
        const jEnd = Math.min(records.length, i + 1 + LOOKAHEAD_CAP);
        for (let j = i + 1; j < jEnd; j++) {
            const cand = records[j]!;
            if (!isValidGpsFix(cand) || !isSameTrackSegment(cur, cand)) break;
            const dLat = cand.lat - cur.lat;
            const dLon = cand.lon - cur.lon;
            if (Math.hypot(dLat, dLon) >= MIN_BEARING_DIST_DEG) {
                next = cand;
                break;
            }
        }
        if (!next) {
            cur.bearingDeg = lastValid;
            continue;
        }
        // Initial bearing (forward azimuth).
        const lat1 = (cur.lat * Math.PI) / 180;
        const lat2 = (next.lat * Math.PI) / 180;
        const dLonRad = ((next.lon - cur.lon) * Math.PI) / 180;
        const y = Math.sin(dLonRad) * Math.cos(lat2);
        const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLonRad);
        let bearing = (Math.atan2(y, x) * 180) / Math.PI;
        if (bearing < 0) bearing += 360;
        cur.bearingDeg = bearing;
        lastValid = bearing;
    }
}

/**
 * Threshold below which a record is treated as stationary for bearing
 * purposes. 1.0 m/s (~3.6 km/h) covers GPS coordinate drift on a parked car
 * and slow rollback while still letting parking-lot maneuvers (5+ km/h) keep
 * their real heading.
 */
const STATIONARY_SPEED_MS = 1.0;

/**
 * Forces bearingDeg to inherit the last "moving" bearing for every record
 * with speedMs < STATIONARY_SPEED_MS. Reason: NMEA-RMC and similar native
 * course fields are noise on a stopped car (the GPS chip emits random
 * directions when the velocity vector is below its own threshold), which
 * makes the map arrow spin in place. Coordinates stay untouched - only
 * the displayed heading is stabilized.
 *
 * Records expected pre-sorted by unixSeconds. Idempotent.
 *
 * Initial lastValid is the first valid fix's bearingDeg, so a trip that starts
 * stationary at least holds one stable angle until the first movement
 * arrives and overwrites lastValid with real data.
 *
 * Mutates input in place.
 */
export function freezeStationaryBearings(records: GpsRecord[]): void {
    let lastValid = records.find(isValidGpsFix)?.bearingDeg ?? 0;
    for (const r of records) {
        if (!isValidGpsFix(r)) continue;
        if (r.speedMs < STATIONARY_SPEED_MS) {
            r.bearingDeg = lastValid;
        } else {
            lastValid = r.bearingDeg;
        }
    }
}

/** Keeps bearing stabilization inside one owner and continuous track segment. */
function freezeStationaryBearingsByOwner(records: GpsRecord[]): void {
    if (records.length < 2) {
        freezeStationaryBearings(records);
        return;
    }
    const bearingScope = (record: GpsRecord): string =>
        JSON.stringify([recordOwnerKey(record), record.trackSegmentSource ?? null, record.trackSegment ?? null]);
    const firstOwner = bearingScope(records[0]!);
    if (records.every((record) => bearingScope(record) === firstOwner)) {
        freezeStationaryBearings(records);
        return;
    }
    const recordsByOwner = new Map<string, GpsRecord[]>();
    for (const record of records) {
        // All records in this caller already share mp4Filename. Unowned rows
        // therefore form one safe legacy bucket; concrete owners stay isolated.
        const owner = bearingScope(record);
        let owned = recordsByOwner.get(owner);
        if (!owned) {
            owned = [];
            recordsByOwner.set(owner, owned);
        }
        owned.push(record);
    }
    for (const owned of recordsByOwner.values()) freezeStationaryBearings(owned);
}

/**
 * Calls fillForwardBearings on a per-file batch only when no valid fix carries
 * a non-zero bearing - i.e. the parser does not extract course at all.
 *
 * Used as a centralized normalization step in the dispatcher so individual
 * parsers do not need to remember to forward-fill (PNDM, Navitel gps0,
 * LigoGPS, GPX without <course>, etc.). A parser that does write course
 * (NMEA RMC, 70mai CSV, freeGPS, RVMI) keeps its values untouched because
 * at least one record will have bearingDeg != 0.
 *
 * Edge case: a real track strictly heading north (bearingDeg == 0 on every
 * sample) would also trigger the fill, but the forward-fill result there is
 * the same answer geometrically - no harm done.
 *
 * Must run per-file before records are merged across files; cross-file
 * forward-fill would use one file's last coordinate to bearing into the next
 * file's first coordinate, which is meaningless across recording gaps.
 */
export function forwardFillBearingsIfAllZero(records: GpsRecord[]): void {
    if (records.length < 2) return;
    for (const r of records) {
        if (isValidGpsFix(r) && r.bearingDeg !== 0) return;
    }
    fillForwardBearings(records);
}

/** Tuning knobs for dropTeleportOutliers. */
export interface TeleportFilterOptions {
    /** Implied-speed gate, m/s. 100 m/s = 360 km/h - no dashcam-bearing vehicle reaches it. */
    maxImpliedSpeedMs: number;
    /**
     * Distance floor, metres. Protects high-rate noisy data: at 18 Hz GoPro
     * with ±10 m urban-canyon jitter the implied speed alone is ~180 m/s
     * (10 m / 0.055 s) - jitter never reaches 200 m of displacement, so the
     * floor is what keeps those samples. Do NOT lower it without re-deriving
     * this bound.
     */
    minJumpMeters: number;
    /**
     * Max consecutive eligible teleport records to look past when confirming
     * whether the track returns to the anchor (or outvoting a leading/trailing
     * glitch cluster). Defaults to 5.
     */
    maxClusterSize?: number;
}

const DEFAULT_MAX_TELEPORT_CLUSTER = 5;
const DEFAULT_TELEPORT_FILTER: TeleportFilterOptions = {
    maxImpliedSpeedMs: 100,
    minJumpMeters: 200,
    maxClusterSize: DEFAULT_MAX_TELEPORT_CLUSTER,
};

/**
 * Trip-level teleport/spike filter: drops records whose position jump from the
 * last kept fix is physically impossible. Generalization of the navitel gps0
 * Pass-B continuity check (src/parsers/internal/navitel-gps0.ts
 * dropPositionOutliers, battle-tested on real iBOX data) with a distance floor
 * for rate-independence; navitel keeps its own in-primitive pass (it needs raw
 * row order + SkippedLine reporting), and this filter is idempotent on its
 * output.
 *
 * Input must be sorted by unixSeconds (finalizeTrip sorts right before the
 * call). Returns a NEW array - the input is never mutated, so candidate-level
 * records and state.gpsLog keep the raw parser output and re-grouping stays
 * reversible.
 *
 * Algorithm - anchor chain walk with bounded cluster lookahead:
 *   - Only valid fixes whose time measures elapsed time participate:
 *     GPS-clock rows and timeUnsynced rows that reanchorUnsyncedTimes placed
 *     at startUtc + relStartSeconds (`unsyncedTimePlacement === "offset"`).
 *     The latter matter for a camera that stamps every row with its own clock
 *     (HP f491x): without them one equator row adds thousands of km to the
 *     trip distance.
 *     Missing/invalid fixes and every other timeUnsynced row are ALWAYS kept
 *     with their telemetry, never become anchors, and are skipped by the
 *     lookahead. Spread rows are evenly spaced over the video window, so a GPS
 *     gap squeezed into one even step would read as a teleport; clamped rows
 *     share one time at the window edge; rows not yet re-anchored still carry
 *     the parser's placeholder or camera clock.
 *   - Initial anchor validation: before locking onto the first eligible record
 *     (`anchor === null`), check a bounded leading window (up to
 *     `maxClusterSize` leading records). If a short prefix teleports relative
 *     to an immediately following strictly longer continuous run and never
 *     reconnects within the window, drop the leading spike(s) instead of
 *     anchoring on a cold-start glitch (e.g. a torn first fix at lon=0).
 *   - A record is a drop candidate only when BOTH gates trip: displacement
 *     from the anchor > minJumpMeters AND implied speed > maxImpliedSpeedMs.
 *     Legit driving cannot trip both (>200 m jump AND >360 km/h); a recording
 *     resumed far away has a large dt, so its implied speed stays low.
 *   - dt <= 0 (cross-channel same-second merge) -> kept unconditionally, but
 *     such records do NOT replace the anchor: a same-second teleported
 *     duplicate that became anchor could wrongly drop a legitimate LAST
 *     record through the trailing-spike branch below.
 *   - Candidate confirmation via a bounded lookahead of up to `maxClusterSize`
 *     eligible records (skipping the ineligible rows above): drop if any record in
 *     the lookahead restores continuity with `anchor` (catches 1..maxClusterSize
 *     consecutive glitches, e.g. 2-second firmware bursts to lon=0), or if the
 *     track ends in a trailing spike / short trailing cluster strictly shorter
 *     than the established track. If no record in the full lookahead agrees
 *     with `anchor`, the candidate is a genuine new anchor (recording resumed
 *     elsewhere, constant super-threshold motion) and is kept.
 *   - Trailing-spike exception: when the anchor itself was accepted through
 *     the new-anchor branch, motion is already in a super-threshold regime
 *     (e.g. constant 250 m/s synthetic), so a follower-less candidate
 *     continues that motion and is kept - only a candidate that breaks a
 *     NORMAL regime is dropped as a trailing spike.
 *   - Accel transplant on drop: accel lives ON the GpsRecord, and a hard
 *     impact can plausibly coincide with the very GPS glitch this filter
 *     drops - deleting the record whole would erase the auto-detected impact
 *     marker and the chart G spike (detectEvents runs AFTER this filter).
 *     When the dropped record's |G| exceeds the nearest kept eligible
 *     neighbor's, that neighbor is replaced by a clone carrying the dropped
 *     accel triple (max-|G|-wins; position/time of the neighbor untouched,
 *     input array never mutated).
 *
 * Diagnostics: trip-level drops intentionally bypass SkippedLine reporting -
 * the caller logs a debug count instead (finalizeTrip in trips.ts). The
 * asymmetry with navitel's in-primitive SkippedLine reporting is deliberate:
 * this filter re-runs on every regroup, and its drops are reversible
 * presentation-level cleanup, not parse-time data loss.
 */
export function dropTeleportOutliers(
    records: GpsRecord[],
    opts: TeleportFilterOptions = DEFAULT_TELEPORT_FILTER,
): GpsRecord[] {
    const maxCluster = Math.max(1, opts.maxClusterSize ?? DEFAULT_MAX_TELEPORT_CLUSTER);
    const isEligible = (r: GpsRecord): boolean =>
        isValidGpsFix(r) && (!r.timeUnsynced || r.unsyncedTimePlacement === "offset");
    // Thin record-shaped adapter over the shared accelMagnitude helper.
    const accelMag = (r: GpsRecord): number => accelMagnitude(r.accelXg, r.accelYg, r.accelZg);
    const out: GpsRecord[] = [];
    // Output indices of kept eligible fixes (for phase-2 accel transplant onto
    // the nearest surviving eligible fix by timestamp).
    const keptEligibleOutIndices: number[] = [];
    // Dropped eligible fixes carrying non-zero accel, transplanted after all
    // keep/drop decisions settle so a peak is never routed onto a fix that is
    // itself dropped later or skips a same-second sibling camera fix.
    const droppedWithAccel: GpsRecord[] = [];
    let anchor: GpsRecord | null = null;
    let keptEligibleCount = 0;
    // True when the current anchor was accepted via the new-anchor branch -
    // i.e. motion is already super-threshold (see the trailing-spike exception).
    let anchorWasCandidate = false;
    // Active confirmed-cluster drop state: once lookahead confirms an interior
    // glitch cluster returning at `confirmedClusterEnd` (or a short trailing
    // cluster via `droppingTrailingCluster`), drop the entire cluster
    // atomically without re-testing later points against `anchor`, so growing
    // `dt` cannot dilute `dist / dt` below `maxImpliedSpeedMs` mid-cluster.
    let confirmedClusterEnd: GpsRecord | null = null;
    let droppingTrailingCluster = false;

    const recordDropped = (rec: GpsRecord): void => {
        if (accelMag(rec) > 0) droppedWithAccel.push(rec);
    };

    const collectEligibleFrom = (startIdx: number, limit: number): GpsRecord[] => {
        const res: GpsRecord[] = [];
        for (let j = startIdx; j < records.length && res.length < limit; j++) {
            const candidate = records[j]!;
            if (isEligible(candidate)) res.push(candidate);
        }
        return res;
    };

    const jumpMetersBetween = (a: GpsRecord, b: GpsRecord): number => haversineKm(a.lat, a.lon, b.lat, b.lon) * 1000;

    // True when `rec` trips BOTH gates relative to `from` - the only
    // combination treated as a teleport. Requires dt > 0 to be judgeable.
    const isTeleportFrom = (from: GpsRecord, rec: GpsRecord, dt: number): boolean => {
        if (dt <= 0) return false;
        const jumpMeters = jumpMetersBetween(from, rec);
        return jumpMeters > opts.minJumpMeters && jumpMeters / dt > opts.maxImpliedSpeedMs;
    };

    // Checks whether any record in `followers` genuinely reconnects to `origin`
    // after `clusterStart` teleported away from it. A continuous run sitting at
    // `clusterStart` (e.g. a 450 m step change followed by 5 stationary
    // seconds, where 450 / 5 = 90 m/s <= maxImpliedSpeedMs) must NOT count as
    // reconnecting merely because elapsed time diluted the implied speed:
    // reconnection requires an explicit jump back on the entering step
    // (`prev -> later`), landing back within `minJumpMeters` of `origin`
    // closer to `origin` than to `prev`, or (when `isEstablishedAnchor` is set
    // in the main loop) either a triangle detour > `minJumpMeters` showing
    // `prev` was an out-and-back excursion from `origin -> later`, or arriving
    // after a GPS dropout/pause when every prior cluster fix was unreachable.
    //
    // Explicit trackSegment boundaries stop the search so independent GPX
    // <wpt>/<trkseg> entries cannot be bridged into a false cluster. The only
    // cross-segment match allowed is an isolated 1-point teleport split into
    // its own segment by speed estimation, where the immediate next point
    // reconnects to `origin` and at least one side has multi-point context.
    const findClusterReconnection = (
        origin: GpsRecord,
        clusterStart: GpsRecord,
        followers: readonly GpsRecord[],
        isEstablishedAnchor: boolean,
        originHasSameSegmentHistory: boolean,
    ): GpsRecord | null => {
        const sameSegAsOrigin = isSameTrackSegment(origin, clusterStart);
        if (!sameSegAsOrigin) {
            const firstFollower = followers[0];
            if (!firstFollower) return null;
            const hasMultiPointContext =
                originHasSameSegmentHistory ||
                isSameTrackSegment(origin, firstFollower) ||
                (followers.length > 1 && isSameTrackSegment(firstFollower, followers[1]!));
            if (!hasMultiPointContext) return null;
        }
        const initialDt = clusterStart.unixSeconds - origin.unixSeconds;
        let prev = clusterStart;
        let allPriorUnreachable = true;
        const maxChecks = sameSegAsOrigin ? followers.length : 1;
        for (let fi = 0; fi < maxChecks; fi++) {
            const later = followers[fi]!;
            if (sameSegAsOrigin && !isSameTrackSegment(origin, later)) break;
            const stepDt = later.unixSeconds - prev.unixSeconds;
            let distFromPrev = Number.POSITIVE_INFINITY;
            let stepJumped = false;
            let afterPause = false;
            let prevDistToOrigin = 0;
            if (stepDt > 0) {
                prevDistToOrigin = jumpMetersBetween(origin, prev);
                distFromPrev = jumpMetersBetween(prev, later);
                stepJumped = distFromPrev > opts.minJumpMeters && distFromPrev / stepDt > opts.maxImpliedSpeedMs;
                afterPause =
                    isEstablishedAnchor &&
                    allPriorUnreachable &&
                    stepDt > GPS_POSITION_TOLERANCE_SEC &&
                    stepDt > initialDt * 3;
                prev = later;
            }
            const laterDt = later.unixSeconds - origin.unixSeconds;
            if (laterDt <= 0) continue;
            const distToOrigin = jumpMetersBetween(origin, later);
            const teleportToOrigin =
                distToOrigin > opts.minJumpMeters && distToOrigin / laterDt > opts.maxImpliedSpeedMs;
            if (teleportToOrigin) continue;
            const significantDetour =
                isEstablishedAnchor &&
                stepDt > 0 &&
                prevDistToOrigin + distFromPrev - distToOrigin > opts.minJumpMeters;
            if (
                stepJumped ||
                afterPause ||
                significantDetour ||
                (distToOrigin <= opts.minJumpMeters && distToOrigin < distFromPrev)
            ) {
                return later;
            }
            allPriorUnreachable = false;
        }
        return null;
    };

    // When anchor is null, checks whether the leading eligible record at
    // `startIdx` is part of a short leading glitch prefix (1..maxCluster)
    // followed by a strictly longer continuous real track. Returns true when
    // the leading record should be dropped, or false when it should be accepted
    // as the anchor.
    const isLeadingOutlier = (startIdx: number): boolean => {
        const win = collectEligibleFrom(startIdx, 2 * maxCluster + 1);
        if (win.length < 3) return false;
        const first = win[0]!;
        const maxSplit = Math.min(maxCluster, win.length - 1);
        for (let split = 1; split <= maxSplit; split++) {
            const candidate = win[split]!;
            // Never cross an explicit trackSegment boundary at the start of a
            // track (e.g. an independent GPX <wpt> followed 1 s later by a
            // <trkseg>). Dashcam MP4 streams leave trackSegment undefined on
            // every record, so isSameTrackSegment stays true for them.
            if (!isSameTrackSegment(first, candidate)) continue;
            const dtToCandidate = candidate.unixSeconds - first.unixSeconds;
            if (dtToCandidate <= 0 || !isTeleportFrom(first, candidate, dtToCandidate)) continue;

            // If `first` reconnects to any record after a cluster of up to
            // maxCluster glitches (indices split..split+maxCluster-1, return at
            // split+maxCluster), `first` is the real track and `candidate` is
            // the start of an interior spike cluster that the main loop drops.
            const reconnectEnd = Math.min(win.length, split + maxCluster + 1);
            if (findClusterReconnection(first, candidate, win.slice(split + 1, reconnectEnd), false, false) !== null) {
                return false;
            }

            // Measure the continuous run starting at `candidate`. Only positive
            // dt advances the run so same-second duplicates cannot inflate it,
            // stop at a trackSegment boundary so independent GPX <wpt> entries
            // cannot gang up to drop the first waypoint, and break across a
            // long GPS dropout/pause regardless of distance so a pre-pause
            // glitch near the eventual post-pause position cannot borrow
            // post-pause fixes to outvote valid leading fixes.
            let runAnchor = candidate;
            let runLen = 1;
            for (let k = split + 1; k < win.length && runLen <= split; k++) {
                const next = win[k]!;
                if (!isSameTrackSegment(runAnchor, next)) break;
                const stepDt = next.unixSeconds - runAnchor.unixSeconds;
                if (stepDt <= 0) continue;
                const stepDist = jumpMetersBetween(runAnchor, next);
                if (stepDist > opts.minJumpMeters && stepDist / stepDt > opts.maxImpliedSpeedMs) break;
                if (stepDt > GPS_POSITION_TOLERANCE_SEC && stepDt > dtToCandidate * 3) {
                    break;
                }
                runAnchor = next;
                runLen++;
            }
            if (runLen > split) return true;
        }
        return false;
    };

    for (let i = 0; i < records.length; i++) {
        const rec = records[i]!;
        if (!isEligible(rec)) {
            out.push(rec);
            continue;
        }
        if (anchor === null) {
            if (isLeadingOutlier(i)) {
                recordDropped(rec);
                continue;
            }
            out.push(rec);
            keptEligibleOutIndices.push(out.length - 1);
            anchor = rec;
            keptEligibleCount = 1;
            continue;
        }
        if (confirmedClusterEnd !== null) {
            if (rec === confirmedClusterEnd) {
                confirmedClusterEnd = null;
            } else {
                recordDropped(rec);
                continue;
            }
        } else if (droppingTrailingCluster) {
            recordDropped(rec);
            continue;
        }
        const dt = rec.unixSeconds - anchor.unixSeconds;
        if (dt <= 0) {
            out.push(rec); // kept, but never an anchor (see contract)
            keptEligibleOutIndices.push(out.length - 1);
            continue;
        }
        const isCandidate = isTeleportFrom(anchor, rec, dt);
        if (isCandidate) {
            const lookahead = collectEligibleFrom(i + 1, maxCluster);
            // A multi-point segment distinct from anchor's segment (e.g. an
            // explicit GPX <trkseg> starting with 2+ points) is a separate
            // route segment, not a teleport cluster inside anchor's segment.
            // A 1-point distinct segment still goes through confirmation
            // because speed estimation splits an isolated teleport into its
            // own 1-point segment.
            const startsDistinctMultiPointSegment =
                !isSameTrackSegment(anchor, rec) && lookahead.length > 0 && isSameTrackSegment(rec, lookahead[0]!);
            if (!startsDistinctMultiPointSegment) {
                const confirmer = findClusterReconnection(anchor, rec, lookahead, true, keptEligibleCount >= 2);
                const trailingClusterSize = 1 + lookahead.length;
                // Only drop a multi-point trailing tail when every remaining
                // point is also in anchor's source segment and unreachable from
                // anchor; reachable trailing fixes (e.g. normal driving after a
                // single jump) must not be wiped with the rest of the tail.
                // A segment boundary introduced internally by speed estimation
                // (trackSegmentSplitBySpeed) is still part of anchor's source
                // segment, unlike an explicit GPX <wpt> or separate <trkseg>.
                const inSameSourceSegment = (other: GpsRecord): boolean =>
                    isSameTrackSegment(anchor!, other) || other.trackSegmentSplitBySpeed === true;
                const allTrailingUnreachable = lookahead.every(
                    (later) =>
                        inSameSourceSegment(later) &&
                        isTeleportFrom(anchor!, later, later.unixSeconds - anchor!.unixSeconds),
                );
                const isTrailingSpike =
                    confirmer === null &&
                    !anchorWasCandidate &&
                    inSameSourceSegment(rec) &&
                    (lookahead.length === 0 ||
                        (trailingClusterSize <= maxCluster &&
                            trailingClusterSize < keptEligibleCount &&
                            allTrailingUnreachable));
                if (confirmer !== null || isTrailingSpike) {
                    // drop: skipping restores continuity / trailing spike. The
                    // dropped position is garbage but its accel sample is real -
                    // phase 2 below moves max |G| onto the nearest surviving fix.
                    if (confirmer !== null) confirmedClusterEnd = confirmer;
                    else droppingTrailingCluster = true;
                    recordDropped(rec);
                    continue;
                }
            }
            // No record in the lookahead agrees with the anchor (or
            // super-threshold motion continues past the last record) - a
            // genuine new reality; fall through and accept as the new anchor.
        }
        const sameSegment = isSameTrackSegment(anchor, rec);
        out.push(rec);
        keptEligibleOutIndices.push(out.length - 1);
        anchor = rec;
        keptEligibleCount = sameSegment ? keptEligibleCount + 1 : 1;
        anchorWasCandidate = sameSegment ? isCandidate : false;
    }

    // Phase 2: transplant peak accel from each dropped fix onto the nearest
    // finally-kept eligible fix by timestamp (same-second sibling camera fix
    // has dt = 0 and wins over neighboring seconds; ties prefer the earlier
    // fix; max |G| wins; input records are never mutated).
    if (droppedWithAccel.length > 0 && keptEligibleOutIndices.length > 0) {
        const transplants = new Map<number, GpsRecord>();
        for (const dropped of droppedWithAccel) {
            const pos = lowerBoundBy(keptEligibleOutIndices, dropped.unixSeconds, (outIdx) => out[outIdx]!.unixSeconds);
            let targetOutIdx: number;
            if (pos <= 0) {
                targetOutIdx = keptEligibleOutIndices[0]!;
            } else if (pos >= keptEligibleOutIndices.length) {
                targetOutIdx = keptEligibleOutIndices[keptEligibleOutIndices.length - 1]!;
            } else {
                const leftIdx = keptEligibleOutIndices[pos - 1]!;
                const rightIdx = keptEligibleOutIndices[pos]!;
                const leftDt = Math.abs(dropped.unixSeconds - out[leftIdx]!.unixSeconds);
                const rightDt = Math.abs(out[rightIdx]!.unixSeconds - dropped.unixSeconds);
                targetOutIdx = rightDt < leftDt ? rightIdx : leftIdx;
            }
            const current = transplants.get(targetOutIdx) ?? out[targetOutIdx]!;
            if (accelMag(dropped) > accelMag(current)) {
                transplants.set(targetOutIdx, dropped);
            }
        }
        for (const [outIdx, donor] of transplants) {
            out[outIdx] = {
                ...out[outIdx]!,
                accelXg: donor.accelXg,
                accelYg: donor.accelYg,
                accelZg: donor.accelZg,
            };
        }
    }
    return out;
}

export { haversineKm } from "./coordinates.js";

/**
 * Binary search for the record nearest to targetUnixSeconds in a sorted array.
 * The player calls this on every timeupdate; linear scan over thousands of
 * points would be measurable.
 *
 * Returns the index of the nearest record (by absolute timestamp delta),
 * or -1 for an empty array.
 */
export function findNearestIndex(sortedRecords: GpsRecord[], targetUnixSeconds: number): number {
    return nearestIndexBy(sortedRecords, targetUnixSeconds, (record) => record.unixSeconds, "earlier");
}

export const GPS_POSITION_TOLERANCE_SEC = 5;

/**
 * How far from the target, in seconds, a lookup looks past instants that hold
 * no reading. A camera without a fix keeps writing a row every second for
 * minutes, and lookups run on every frame, so the scan has to stop somewhere.
 * 30 s covers external tracks that log a point every few seconds. Readings of
 * such a track further apart than this are not joined across another source's
 * rows: each one stands alone, as at a track end.
 */
const READING_SKIP_LIMIT_SEC = 30;

/**
 * Records a value at one instant is read from. "single" is one record: an
 * exact match, a track end, or a reading of a track too sparse to join. A
 * "pair" brackets the target; callers still check that both lie on one track
 * segment.
 */
export type ReadingNeighbors =
    | { kind: "single"; index: number }
    | { kind: "pair"; prevIndex: number; nextIndex: number };

/** Fix nearest to target among those interpolatePosition reads, so the readout
 *  and the map marker show the same sample. The endpoint tolerance stays with
 *  interpolatePosition; this returns -1 only when no fix applies at all.
 *  Equal distances pick the earlier fix. */
export function findNearestPositionIndex(records: GpsRecord[], target: number): number {
    const fixes = findReadingNeighbors(records, target, isValidPositionRecord);
    if (!fixes) return -1;
    if (fixes.kind === "single") return fixes.index;
    const prev = records[fixes.prevIndex]!;
    const next = records[fixes.nextIndex]!;
    return next.unixSeconds - target < target - prev.unixSeconds ? fixes.nextIndex : fixes.prevIndex;
}

/**
 * Linearly interpolated position between adjacent GPS samples.
 * GPS runs at ~1 Hz; the map marker needs to move at 60 fps.
 *
 * Linear coordinate interpolation over short segments (tens to hundreds of
 * meters) is visually indistinguishable from geodesic. Longitude and bearing
 * take the shortest arc through their wrap boundary.
 *
 * A row without a fix breaks the track of the source that wrote it and no
 * other: the camera's own rows are one source, each attached external track
 * another (see findReadingNeighbors). Exact valid samples remain visible,
 * including the first fix after a gap. Endpoints have a 5 s tolerance,
 * including a one-record track, to avoid carrying a stale fix past its clock.
 */
export function interpolatePosition(
    sortedRecords: GpsRecord[],
    targetUnixSeconds: number,
): InterpolatedPosition | null {
    const fixes = findReadingNeighbors(sortedRecords, targetUnixSeconds, isValidPositionRecord);
    if (!fixes) return null;
    if (fixes.kind === "single") {
        const record = sortedRecords[fixes.index]!;
        if (Math.abs(record.unixSeconds - targetUnixSeconds) > GPS_POSITION_TOLERANCE_SEC) return null;
        return positionFromRecord(record);
    }

    const prev = sortedRecords[fixes.prevIndex]!;
    const next = sortedRecords[fixes.nextIndex]!;
    if (!isSameTrackSegment(prev, next)) return null;
    const span = next.unixSeconds - prev.unixSeconds;
    if (span <= 0) return positionFromRecord(prev);
    const t = Math.max(0, Math.min(1, (targetUnixSeconds - prev.unixSeconds) / span));

    const lat = prev.lat + (next.lat - prev.lat) * t;
    const lon = wrapDegrees(prev.lon + wrapDegrees(next.lon - prev.lon) * t);
    const speed = interpolateSpeed(prev, next, t);

    const bearingDeg = (wrapDegrees(prev.bearingDeg + wrapDegrees(next.bearingDeg - prev.bearingDeg) * t) + 360) % 360;

    return { lat, lon, bearingDeg, ...speed };
}

function isValidPositionRecord(record: GpsRecord): boolean {
    return (
        isValidGpsFix(record) &&
        Number.isFinite(record.unixSeconds) &&
        Number.isFinite(record.bearingDeg) &&
        Number.isFinite(record.speedMs) &&
        record.speedMs >= 0
    );
}

/**
 * Records a value at target is read from, or null when none applies. A record
 * passing `isReading` is a reading: a valid fix for positions, a fix with
 * speed for speed surfaces.
 *
 * Trip records interleave sources: an attached external track (often a point
 * every few seconds) sits between the camera's own rows, which may carry no
 * fix. A row without a reading interrupts only its own source's series, so the
 * lookup passes over rows of other sources to the nearest reading on each side.
 * A passed row from one reading's own source cuts that reading off; the other
 * one, when its series is intact, then stands alone as at a track end, so an
 * attached track keeps its end tolerance even when the camera's next fix
 * follows the camera's own rows without one. The camera's rows from every clip
 * and channel count as one source, so a camera gap never joins its own
 * readings. A concurrent row at a reading's own instant does not interrupt it:
 * channels can disagree at the same moment.
 *
 * The nearest instant on each side is always read, so adjacent readings pair
 * at any distance. Instants beyond it are read only within
 * READING_SKIP_LIMIT_SEC, which bounds the work in long stretches without a
 * reading. A pair joined across other sources' rows and spanning more than
 * that limit yields the nearer reading.
 */
export function findReadingNeighbors(
    records: readonly GpsRecord[],
    target: number,
    isReading: (record: GpsRecord) => boolean,
): ReadingNeighbors | null {
    if (records.length === 0 || !Number.isFinite(target)) return null;
    const firstAtOrAfter = lowerBoundBy(records, target, (record) => record.unixSeconds);
    const after = scanForReading(records, firstAtOrAfter, 1, target, isReading);
    // Rows passed before an exact match share its instant, so they never interrupt it.
    if (after.readingIndex >= 0 && records[after.readingIndex]!.unixSeconds === target) {
        return { kind: "single", index: after.readingIndex };
    }
    const before = scanForReading(records, firstAtOrAfter - 1, -1, target, isReading);
    if (before.readingIndex >= 0 && after.readingIndex >= 0) {
        const run = judgeRunBetween(records, before.readingIndex, after.readingIndex);
        if (run === "interrupted") return null;
        if (run === "joined") return { kind: "pair", prevIndex: before.readingIndex, nextIndex: after.readingIndex };
        if (run === "prev-only") return { kind: "single", index: before.readingIndex };
        if (run === "next-only") return { kind: "single", index: after.readingIndex };
        const prev = records[before.readingIndex]!;
        const next = records[after.readingIndex]!;
        const nearer = next.unixSeconds - target < target - prev.unixSeconds ? after : before;
        return { kind: "single", index: nearer.readingIndex };
    }
    const onlyIndex = before.readingIndex >= 0 ? before.readingIndex : after.readingIndex;
    if (onlyIndex < 0) return null;
    // The walk toward the missing side passed rows too; one from this
    // reading's own source ends its series before the target.
    const source = positionSourceOf(records[onlyIndex]!);
    if (passedRowFrom(records, before, source) || passedRowFrom(records, after, source)) return null;
    return { kind: "single", index: onlyIndex };
}

/**
 * Per record, 1 where the series of readings breaks: a row without a reading
 * that interrupts its own source's series under the findReadingNeighbors rule,
 * or one before the first or after the last reading. Readings, rows concurrent
 * with a reading, and other sources' rows the series passes over are 0. One
 * pass, for surfaces that draw the whole series at once.
 */
export function markReadingGaps(records: readonly GpsRecord[], isReading: (record: GpsRecord) => boolean): Uint8Array {
    const gaps = new Uint8Array(records.length);
    let prevIndex = -1;
    for (let index = 0; index <= records.length; index++) {
        const isPastEnd = index === records.length;
        if (!isPastEnd && !isReading(records[index]!)) continue;
        if (index - prevIndex > 1) {
            // Rows prevIndex+1 .. index-1 hold no reading.
            const nextIndex = isPastEnd ? -1 : index;
            const isJoined =
                prevIndex >= 0 && nextIndex >= 0 && judgeRunBetween(records, prevIndex, nextIndex) === "joined";
            if (!isJoined) {
                const prevTime = prevIndex >= 0 ? records[prevIndex]!.unixSeconds : Number.NaN;
                const nextTime = nextIndex >= 0 ? records[nextIndex]!.unixSeconds : Number.NaN;
                for (let gapIndex = prevIndex + 1; gapIndex < index; gapIndex++) {
                    const time = records[gapIndex]!.unixSeconds;
                    if (time !== prevTime && time !== nextTime) gaps[gapIndex] = 1;
                }
            }
        }
        prevIndex = index;
    }
    return gaps;
}

/**
 * Whether the readings from fromIndex to toIndex form one series: every run of
 * rows without a reading between two consecutive readings joins them under the
 * findReadingNeighbors rule. Precondition: both ends are readings.
 */
export function isReadingSeriesUnbroken(
    records: readonly GpsRecord[],
    fromIndex: number,
    toIndex: number,
    isReading: (record: GpsRecord) => boolean,
): boolean {
    let prevIndex = fromIndex;
    for (let index = fromIndex + 1; index <= toIndex; index++) {
        if (!isReading(records[index]!)) continue;
        if (index - prevIndex > 1 && judgeRunBetween(records, prevIndex, index) !== "joined") return false;
        prevIndex = index;
    }
    return true;
}

/**
 * How the readings at prevIndex and nextIndex relate across the rows between
 * them, none of which is a reading. A row at either reading's own instant is
 * a concurrent channel and never counts. Any other row from a reading's own
 * source cuts that reading off: "prev-only" and "next-only" name the reading
 * whose series stays intact, "interrupted" means neither does. Rows of other
 * sources are passed over, unless the readings lie more than
 * READING_SKIP_LIMIT_SEC apart. This is the one definition
 * findReadingNeighbors, markReadingGaps and isReadingSeriesUnbroken share.
 */
function judgeRunBetween(
    records: readonly GpsRecord[],
    prevIndex: number,
    nextIndex: number,
): "joined" | "too-wide" | "prev-only" | "next-only" | "interrupted" {
    const prev = records[prevIndex]!;
    const next = records[nextIndex]!;
    const prevSource = positionSourceOf(prev);
    const nextSource = positionSourceOf(next);
    let isPrevCut = false;
    let isNextCut = false;
    let hasPassedRow = false;
    for (let index = prevIndex + 1; index < nextIndex; index++) {
        const record = records[index]!;
        if (record.unixSeconds === prev.unixSeconds || record.unixSeconds === next.unixSeconds) continue;
        const source = positionSourceOf(record);
        if (source === prevSource) isPrevCut = true;
        if (source === nextSource) isNextCut = true;
        if (isPrevCut && isNextCut) return "interrupted";
        hasPassedRow = true;
    }
    if (isPrevCut) return "next-only";
    if (isNextCut) return "prev-only";
    return hasPassedRow && next.unixSeconds - prev.unixSeconds > READING_SKIP_LIMIT_SEC ? "too-wide" : "joined";
}

/** Result of walking from the target toward one end of the records. */
interface ReadingScan {
    startIndex: number;
    step: 1 | -1;
    /** Nearest reading in this direction, or -1. Among rows sharing one
     *  instant it is the first reading the walk reaches. */
    readingIndex: number;
    /** Rows walked past from startIndex at instants without a reading. Rows
     *  at the found reading's own instant are not counted. */
    passedCount: number;
}

function scanForReading(
    records: readonly GpsRecord[],
    startIndex: number,
    step: 1 | -1,
    target: number,
    isReading: (record: GpsRecord) => boolean,
): ReadingScan {
    let index = startIndex;
    let instantStart = startIndex;
    for (; index >= 0 && index < records.length; index += step) {
        const record = records[index]!;
        // A non-finite time fails the limit check, so it never extends the walk.
        if (index !== startIndex && record.unixSeconds !== records[instantStart]!.unixSeconds) {
            if (!(Math.abs(record.unixSeconds - target) <= READING_SKIP_LIMIT_SEC)) break;
            instantStart = index;
        }
        if (isReading(record)) {
            return { startIndex, step, readingIndex: index, passedCount: Math.abs(instantStart - startIndex) };
        }
    }
    return { startIndex, step, readingIndex: -1, passedCount: Math.abs(index - startIndex) };
}

/** Embedded rows share one source; each attached external track is its own. */
function positionSourceOf(record: GpsRecord): string | null {
    return record.externalTrack === true ? (record.externalTrackKey ?? "") : null;
}

function passedRowFrom(records: readonly GpsRecord[], scan: ReadingScan, source: string | null): boolean {
    for (let offset = 0; offset < scan.passedCount; offset++) {
        if (positionSourceOf(records[scan.startIndex + offset * scan.step]!) === source) return true;
    }
    return false;
}

function positionFromRecord(record: GpsRecord): InterpolatedPosition {
    return {
        lat: record.lat,
        lon: wrapDegrees(record.lon),
        bearingDeg: (wrapDegrees(record.bearingDeg) + 360) % 360,
        speedMs: record.speedMs,
        ...(record.speedSource ? { speedSource: record.speedSource } : {}),
    };
}

/**
 * Re-keys log records whose mp4Filename matches NO loaded video onto the one
 * loaded video that shares the same 70mai name core (see mai70NameCore: the
 * firmware renames locked clips across mode prefixes and can append garbage
 * after ".MP4" in the log row, so the exact-name byFilename join misses them
 * and event clips silently lose their GPS). Mutates the records in place and
 * returns how many were re-keyed; on a non-zero result the caller must
 * rebuild the log (the byFilename buckets are stale). A core shared by more
 * than one loaded video (hand-renamed copies) is ambiguous - skipped rather
 * than guessed. Non-70mai names have no core and are never touched.
 */
export function rebindOrphanLogRecords(log: ParsedLog, loadedVideoNames: Iterable<string>): number {
    const loaded = new Set(loadedVideoNames);
    // Core -> the unique loaded video carrying it; null marks an ambiguous core.
    const coreToName = new Map<string, string | null>();
    for (const name of loaded) {
        const core = mai70NameCore(name);
        if (core === null) continue;
        coreToName.set(core, coreToName.has(core) ? null : name);
    }
    if (coreToName.size === 0) return 0;

    let rebound = 0;
    for (const [bucketName, bucket] of log.byFilename) {
        if (loaded.has(bucketName)) continue;
        const core = mai70NameCore(bucketName);
        if (core === null) continue;
        const target = coreToName.get(core);
        if (target === undefined || target === null) continue;
        for (const rec of bucket) {
            if (rec.filenameAssociation !== undefined) continue;
            rec.mp4Filename = target;
            rebound++;
        }
    }
    return rebound;
}

/**
 * Clones GPS records across the channels of a multi-channel recording so all of
 * them anchor identically.
 *
 * A BlackVue `.gps` sidecar is shared by the front/rear/interior clips of one
 * recording but classifies against a single clip (matchBlackvueSidecarBasename).
 * Left alone, only that clip carries GPS: the other channels fall back to a
 * filename anchor with NO measured clock offset, so their startUtc diverges from
 * the GPS-anchored clip by the camera's clock error and frame grouping (the 30 s
 * snap in groupTrips) splits front from rear into separate frames. Copying the
 * records onto the sibling clips makes the per-fingerprint clock-offset
 * measurement and the resulting startUtc symmetric across channels; the
 * duplicate track is collapsed later by Trip.records' (unixSeconds, lat, lon)
 * dedup, which keeps the max-|G| accel copy.
 *
 * Channels sharing a recording are keyed by source-local path plus
 * `date_time_mode` (channel dropped). Matched physical copies retain that
 * membership even when the playback survivor has a different mode or source.
 * Cloned rows always belong to the surviving recording. Only clones onto
 * siblings that carry no native records, so it never overwrites a channel with
 * its own embedded GPS and is idempotent across re-ingest. Manually assigned
 * external tracks (`externalTrack: true`) never calibrate clocks and stay owned
 * by their trip anchor rather than being duplicated onto sibling channels.
 * Mutates `log.records`; the caller must rebuild the byFilename buckets (they
 * are now stale). Returns the number of cloned records.
 */
export function cloneRecordsAcrossChannels(log: ParsedLog, loadedVideos: Iterable<VideoWithRecordingCopies>): number {
    // Source + normalized parent path isolate equal BlackVue names from another
    // folder/card; the channel-group key then joins only one recording's F/R/I.
    const owners = new Map<string, VideoWithRecordingCopies>();
    const physicalOwners = new Map<string, string | null>();
    const nameOwners = new Map<string, Set<string>>();
    for (const video of loadedVideos) {
        const ownerKey = vendorFileKey(video);
        owners.set(ownerKey, video);
        for (const physical of [video, ...(video.recordingCopies ?? [])]) {
            const physicalKey = vendorFileKey(physical);
            if (physicalOwners.has(physicalKey) && physicalOwners.get(physicalKey) !== ownerKey) {
                physicalOwners.set(physicalKey, null);
            } else {
                physicalOwners.set(physicalKey, ownerKey);
            }
            let named = nameOwners.get(physical.file.name);
            if (!named) {
                named = new Set();
                nameOwners.set(physical.file.name, named);
            }
            named.add(ownerKey);
        }
    }

    const groups = new Map<string, Set<string>>();
    const groupsByOwner = new Map<string, Set<string>>();
    const recordsByOwner = new Map<string, GpsRecord[]>();
    for (const [ownerKey, video] of owners) {
        for (const physical of [video, ...(video.recordingCopies ?? [])]) {
            const physicalKey = vendorFileKey(physical);
            if (physicalOwners.get(physicalKey) !== ownerKey) continue;
            // Both raw alias records and already-canonicalized records can be
            // present, depending on when a log or a copy joined the ingest.
            if (!recordsByOwner.has(ownerKey)) {
                const owned = (log.byVideoKey.get(physicalKey) ?? []).filter((record) => record.externalTrack !== true);
                const records =
                    owned.length > 0
                        ? owned
                        : nameOwners.get(physical.file.name)?.size === 1
                          ? (log.byFilename.get(physical.file.name) ?? []).filter(
                                (record) =>
                                    record.videoKey === undefined &&
                                    record.filenameAssociation === undefined &&
                                    record.externalTrack !== true,
                            )
                          : [];
                if (records.length > 0) recordsByOwner.set(ownerKey, records);
            }
            const recordingKey = blackvueChannelCloneGroup(physical);
            if (recordingKey === null) continue;
            const groupKey = `${physical.sourceKey ?? ""}\0${recordingKey}`;
            let siblings = groups.get(groupKey);
            if (!siblings) {
                siblings = new Set();
                groups.set(groupKey, siblings);
            }
            siblings.add(ownerKey);
            let ownerGroups = groupsByOwner.get(ownerKey);
            if (!ownerGroups) {
                ownerGroups = new Set();
                groupsByOwner.set(ownerKey, ownerGroups);
            }
            ownerGroups.add(groupKey);
        }
    }

    let cloned = 0;
    const pending = [...groups.keys()];
    const queued = new Set(pending);
    for (let cursor = 0; cursor < pending.length; cursor++) {
        const groupKey = pending[cursor]!;
        queued.delete(groupKey);
        const siblings = groups.get(groupKey)!;
        if (siblings.size < 2) continue;
        const source = [...siblings].find((ownerKey) => recordsByOwner.has(ownerKey));
        if (source === undefined) continue;
        const sourceRecords = recordsByOwner.get(source)!;
        for (const siblingKey of siblings) {
            if (recordsByOwner.has(siblingKey)) continue;
            const sibling = owners.get(siblingKey)!;
            const records = sourceRecords.map((record) => ({
                ...record,
                mp4Filename: sibling.file.name,
                videoKey: siblingKey,
            }));
            for (const record of records) log.records.push(record);
            cloned += records.length;
            recordsByOwner.set(siblingKey, records);
            // A physical copy can join another mode/source group. Revisit that
            // group after its first GPS arrives, independent of input order.
            for (const linked of groupsByOwner.get(siblingKey) ?? []) {
                if (linked === groupKey || queued.has(linked)) continue;
                pending.push(linked);
                queued.add(linked);
            }
        }
    }
    return cloned;
}

/**
 * Rebuilds a ParsedLog after manually merging records (e.g. dedupe across
 * ingest sources). Groups by mp4Filename and sorts each bucket by unixSeconds
 * so the player can binary-search a file's records in O(log n).
 *
 * Idempotent: calling it on an already-sorted/grouped log returns an
 * equivalent log with freshly built byFilename buckets.
 */
export function rebuildLog(appliedExtractors: string[], records: GpsRecord[], skipped: SkippedLine[]): ParsedLog {
    const byFilename = new Map<string, GpsRecord[]>();
    const byVideoKey = new Map<string, GpsRecord[]>();
    const pendingByFilename = new Map<string, GpsRecord[]>();
    for (const rec of records) {
        let bucket = byFilename.get(rec.mp4Filename);
        if (!bucket) {
            bucket = [];
            byFilename.set(rec.mp4Filename, bucket);
        }
        bucket.push(rec);
        if (
            rec.recordingAssociation !== undefined ||
            (rec.timeAssociation !== undefined && rec.videoKey === undefined)
        ) {
            pendingByFilename.set(rec.mp4Filename, bucket);
        }
    }
    for (const arr of byFilename.values()) {
        arr.sort((a, b) => a.unixSeconds - b.unixSeconds);
        // Per-bucket so the freeze never leaks bearing across recording gaps
        // or between channels of a multi-channel camera.
        freezeStationaryBearingsByOwner(arr);
        for (const rec of arr) {
            if (rec.videoKey === undefined) continue;
            let owned = byVideoKey.get(rec.videoKey);
            if (!owned) {
                owned = [];
                byVideoKey.set(rec.videoKey, owned);
            }
            owned.push(rec);
        }
    }
    return { appliedExtractors, records, byFilename, byVideoKey, pendingByFilename, skipped };
}

/**
 * Union of two string arrays without duplicates, preserving first-occurrence
 * order. Used to merge ParsedLog.appliedExtractors when records from
 * multiple extraction passes (log + sidecar + embedded) land in one log.
 */
export function unionStringArrays(a: string[], b: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const s of a) {
        if (!seen.has(s)) {
            seen.add(s);
            out.push(s);
        }
    }
    for (const s of b) {
        if (!seen.has(s)) {
            seen.add(s);
            out.push(s);
        }
    }
    return out;
}

/**
 * Merges a freshly parsed batch of GPS records into an existing ParsedLog, or
 * builds the first one when `existing` is null. Centralizes the merge every
 * ingest source uses (logs, sidecars and embedded tracks): dedupe
 * the combined records, union the applied-extractor labels, and concatenate
 * skipped-line diagnostics. Callers without extractor labels or skipped lines
 * (sidecars) pass empty arrays.
 */
export function mergeIntoGpsLog(
    existing: ParsedLog | null,
    batch: { records: GpsRecord[]; appliedExtractors: string[]; skipped: SkippedLine[] },
): ParsedLog {
    if (!existing) {
        return rebuildLog(batch.appliedExtractors, thinDenseRecords(dedupRecords(batch.records)), batch.skipped);
    }

    // A positive extractor result may carry only a clock hint/label and no GPS
    // rows. Preserve the existing record indexes by reference instead of copying
    // and flattening the complete log for an empty data batch.
    if (batch.records.length === 0) {
        if (batch.appliedExtractors.length === 0 && batch.skipped.length === 0) return existing;
        return {
            ...existing,
            appliedExtractors:
                batch.appliedExtractors.length === 0
                    ? existing.appliedExtractors
                    : unionStringArrays(existing.appliedExtractors, batch.appliedExtractors),
            skipped: batch.skipped.length === 0 ? existing.skipped : existing.skipped.concat(batch.skipped),
        };
    }

    // Incremental merge. The dedup key carries videoKey when known (and the raw
    // filename otherwise), so concrete files never collide. Dedup is effectively
    // per basename bucket, with ownership isolation inside it. That lets
    // us re-dedup/sort/freeze ONLY the byFilename buckets this batch touches and
    // reuse every untouched bucket by reference. This keeps each progressive
    // batch proportional to the files it changed instead of the full log.
    const batchByFile = new Map<string, GpsRecord[]>();
    for (const rec of batch.records) {
        let arr = batchByFile.get(rec.mp4Filename);
        if (!arr) {
            arr = [];
            batchByFile.set(rec.mp4Filename, arr);
        }
        arr.push(rec);
    }

    const byFilename = new Map<string, GpsRecord[]>(existing.byFilename);
    for (const [filename, batchRecs] of batchByFile) {
        const existingBucket = byFilename.get(filename);
        // dedupRecords over just this file's existing + incoming records yields
        // the same survivors (first-seen identity + max-|G| transplant) the
        // global dedup would, since no cross-file key can collide. Sort + freeze
        // only this one bucket. Bearing stabilization is applied independently
        // per concrete video owner, so equal basenames cannot leak headings.
        // Thin AFTER dedup: dedup keys on exact (time, position), thinning on
        // coarser time buckets - the wider net must see the deduped survivors so
        // its max-|G| transplant compounds instead of racing. Existing bucket
        // goes first, so an already-thinned survivor keeps its identity across
        // re-merges of the same source.
        const mergedBucket = thinDenseRecords(
            existingBucket ? dedupRecords(existingBucket.concat(batchRecs)) : dedupRecords(batchRecs),
        );
        mergedBucket.sort((a, b) => a.unixSeconds - b.unixSeconds);
        freezeStationaryBearingsByOwner(mergedBucket);
        byFilename.set(filename, mergedBucket);
    }

    // Flat records[] view. Order is not part of the contract (consumers read it
    // by length or through byFilename), so concatenating the buckets is
    // stable for consumers and keeps record identity shared
    // with the buckets - mergeAccelSamples mutates these same objects in place.
    const records: GpsRecord[] = [];
    const byVideoKey = new Map<string, GpsRecord[]>();
    const pendingByFilename = new Map<string, GpsRecord[]>();
    for (const bucket of byFilename.values()) {
        for (const rec of bucket) {
            records.push(rec);
            if (
                rec.recordingAssociation !== undefined ||
                (rec.timeAssociation !== undefined && rec.videoKey === undefined)
            ) {
                pendingByFilename.set(rec.mp4Filename, bucket);
            }
            if (rec.videoKey === undefined) continue;
            let owned = byVideoKey.get(rec.videoKey);
            if (!owned) {
                owned = [];
                byVideoKey.set(rec.videoKey, owned);
            }
            owned.push(rec);
        }
    }

    return {
        appliedExtractors: unionStringArrays(existing.appliedExtractors, batch.appliedExtractors),
        records,
        byFilename,
        byVideoKey,
        pendingByFilename,
        skipped: existing.skipped.concat(batch.skipped),
    };
}
