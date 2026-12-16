// Puts recordings with a spoofed clock back into the trips they were recorded
// in. See gps-spoof.ts for the policy; this module only decides placements.
//
// A loop-recording camera cuts one continuous stream into files, so every
// file has a real predecessor and successor. Two kinds of evidence link them:
//  - the spoofed clock itself: inside one spoofed stretch the fake clock still
//    advances, so the next file starts about where the previous one ended
//    (also across the file where spoofing began, whose last fixes already
//    carry the fake clock);
//  - the picture: the last frame of a file and the first frame of the next are
//    a fraction of a second apart. This links files across a jump of the fake
//    clock (spoofers move it back and forth) and across the seams between
//    real and fake time.
// A file counter in the name, where the camera writes one, orders files as
// well as the clock does. Clock and counter continuity are preferred; pictures
// decide when they cannot, and a placement needs one clear winner. Anything
// left unlinked keeps its own clock: a guess could move a recording into the
// wrong trip.

import { throwIfCancelled } from "./abort-signals.js";
import { isSpoofedRecord, type SpoofPlacement } from "./gps-spoof.js";
import type { Channel, GpsRecord } from "./parsers/types.js";
import { CHANNEL_PRIORITY, candidateGroupingKey, type VideoCandidate } from "./trips.js";
import { vendorFileKey } from "./vendor-file-key.js";

/** Fake-clock seam between consecutive files: about one second of GPS cadence
 *  plus rounding on either side. */
const CLOCK_SEAM_TOLERANCE_SEC = 3;
/** Real-time seam between a normal recording and the next one in the same
 *  stream; more than this and the first one ends its stretch of footage. */
const REAL_SEAM_TOLERANCE_SEC = 5;
/** Each estimated file can be off by its own seam; the tolerance for meeting a
 *  normal recording again grows with the chain. */
const REAL_SEAM_TOLERANCE_PER_FILE_SEC = 1;
/** Estimated seams are spread over a run that has normal recordings on both
 *  sides, but never wider than a camera's own seam: a larger remainder is
 *  missing footage and stays a pause. */
const MAX_ESTIMATED_SEAM_SEC = 2;
/** How far past the estimated end of a run a returning normal recording may
 *  start when only the picture links them (a few lost files). */
const MAX_PICTURE_RETURN_SEC = 3600;
/** Normalized correlation of downscaled frames. Consecutive frames of one
 *  stream score near 1; dashcam scenes share a horizon and a road, so
 *  unrelated frames still score well above 0. */
export const MIN_FRAME_CONTINUITY = 0.85;
/** A picture match must beat the runner-up by this much. */
export const FRAME_CONTINUITY_MARGIN = 0.05;
/** Same-moment siblings on other cameras start within this of each other. */
const SIBLING_SNAP_SEC = 15;

/**
 * How well the last frame of `previous` continues into the first frame of
 * `next`: 1 for the same picture, lower for different ones; null when either
 * frame cannot be read.
 */
export type FrameContinuity = (previous: VideoCandidate, next: VideoCandidate) => Promise<number | null>;

export interface GpsSpoofPlanOptions {
    cutoffUnix: number;
    continuity: FrameContinuity;
    signal?: AbortSignal;
}

export interface GpsSpoofPlan {
    placements: Map<string, SpoofPlacement>;
    /** Spoofed recordings that found no place and keep their own clock. */
    unplaced: number;
}

interface Unit {
    candidate: VideoCandidate;
    key: string;
    /** Start from the recording's own clocks (spoofed for a spoofed unit). */
    start: number;
    duration: number;
    isSpoofed: boolean;
    /** Fake clock at the first and last frame, when the unit carries one. */
    clockStart: number | null;
    clockEnd: number | null;
    /** File counter from the name; it advances with the stream, not the clock. */
    sequence: number | null;
}

function reportedStart(candidate: VideoCandidate): number {
    return candidate.gpsSpoof?.reportedStartUtc ?? candidate.startUtc;
}

function wallDuration(candidate: VideoCandidate): number {
    return candidate.wallDurationSec ?? candidate.durationSec;
}

function syncedRecords(candidate: VideoCandidate): GpsRecord[] {
    return candidate.records.filter(
        (record) =>
            !record.timeUnsynced &&
            !record.externalTrack &&
            !record.timeAssociation &&
            Number.isFinite(record.unixSeconds),
    );
}

/** Loop footage only: event copies and time-lapse clips do not tile the stream. */
function isStreamRecording(candidate: VideoCandidate): boolean {
    return (
        candidate.metadataReady !== false &&
        !candidate.metadataFailed &&
        !candidate.isTimelapse &&
        (candidate.recordingMode === null || candidate.recordingMode === "normal") &&
        Number.isFinite(candidate.durationSec) &&
        wallDuration(candidate) > 0
    );
}

function toUnit(candidate: VideoCandidate, cutoffUnix: number): Unit {
    const start = reportedStart(candidate);
    const duration = wallDuration(candidate);
    const isSpoofed = candidate.gpsSpoof !== undefined && start > cutoffUnix;
    const synced = syncedRecords(candidate);
    const first = synced[0];
    const last = synced[synced.length - 1];
    const firstSpoofed = first && isSpoofedRecord(first, cutoffUnix) ? first.unixSeconds : null;
    const lastSpoofed = last && isSpoofedRecord(last, cutoffUnix) ? last.unixSeconds : null;
    return {
        candidate,
        key: vendorFileKey(candidate),
        start,
        duration,
        isSpoofed,
        clockStart: firstSpoofed ?? (isSpoofed ? start : null),
        clockEnd: lastSpoofed ?? (isSpoofed ? start + duration : null),
        sequence: candidate.sequence,
    };
}

function primaryChannel(candidates: readonly VideoCandidate[]): Channel {
    const present = new Set(candidates.map((candidate) => candidate.channel ?? "front"));
    return CHANNEL_PRIORITY.find((channel) => present.has(channel)) ?? "front";
}

interface Scored {
    unit: Unit;
    score: number | null;
}

async function scoreAll(
    options: readonly Unit[],
    score: (unit: Unit) => Promise<number | null>,
    signal: AbortSignal | undefined,
): Promise<Scored[]> {
    const scored: Scored[] = [];
    for (const unit of options) {
        throwIfCancelled(signal);
        scored.push({ unit, score: await score(unit) });
    }
    return scored;
}

/**
 * The one option the picture clearly prefers. Among options the clock already
 * admits, the best readable picture wins; otherwise it must also pass the
 * continuity floor and beat the runner-up.
 */
function clearWinner(scored: readonly Scored[], isClockAdmitted: boolean): Unit | null {
    const readable = scored
        .filter((entry): entry is { unit: Unit; score: number } => entry.score !== null)
        .sort((a, b) => b.score - a.score);
    const best = readable[0];
    if (!best) return null;
    const runnerUp = readable[1]?.score ?? Number.NEGATIVE_INFINITY;
    if (best.score - runnerUp < FRAME_CONTINUITY_MARGIN) return null;
    if (!isClockAdmitted && best.score < MIN_FRAME_CONTINUITY) return null;
    return best.unit;
}

function nearClock(a: number | null, b: number | null): boolean {
    return a !== null && b !== null && Math.abs(a - b) <= CLOCK_SEAM_TOLERANCE_SEC;
}

/** Whether the clock or the file counter says `next` directly follows `previous`. */
function continuesStream(previous: Unit, next: Unit): boolean {
    return (
        nearClock(next.clockStart, previous.clockEnd) ||
        (previous.sequence !== null && next.sequence === previous.sequence + 1)
    );
}

/**
 * Plans where each spoofed recording belongs. Pure apart from `continuity`,
 * which the caller backs with frame decoding; candidates must have been
 * through a clock pass with the repair on, so spoofed ones carry gpsSpoof.
 */
export async function planGpsSpoofRepair(
    candidates: readonly VideoCandidate[],
    options: GpsSpoofPlanOptions,
): Promise<GpsSpoofPlan> {
    const { cutoffUnix, continuity, signal } = options;
    const placements = new Map<string, SpoofPlacement>();
    let unplaced = 0;

    const groups = new Map<string, VideoCandidate[]>();
    for (const candidate of candidates) {
        const key = candidateGroupingKey(candidate);
        const group = groups.get(key) ?? [];
        group.push(candidate);
        groups.set(key, group);
    }

    for (const group of groups.values()) {
        const spoofed = group.filter((candidate) => candidate.gpsSpoof && reportedStart(candidate) > cutoffUnix);
        if (spoofed.length === 0) continue;
        const channel = primaryChannel(spoofed);
        const units = group
            .filter((candidate) => (candidate.channel ?? "front") === channel && isStreamRecording(candidate))
            .map((candidate) => toUnit(candidate, cutoffUnix));
        const pool = new Set(units.filter((unit) => unit.isSpoofed));
        const normals = units.filter((unit) => !unit.isSpoofed).sort((a, b) => a.start - b.start);
        const end = (unit: Unit) => unit.start + unit.duration;
        // A stretch of normal footage ends where no normal recording continues
        // it and begins where none leads into it. Spoofing can only hide there.
        const tails = normals.filter(
            (unit) =>
                unit.clockEnd !== null ||
                !normals.some(
                    (other) => other !== unit && Math.abs(other.start - end(unit)) <= REAL_SEAM_TOLERANCE_SEC,
                ),
        );
        const heads = new Set(
            normals.filter(
                (unit) =>
                    unit.clockStart !== null ||
                    !normals.some(
                        (other) => other !== unit && Math.abs(end(other) - unit.start) <= REAL_SEAM_TOLERANCE_SEC,
                    ),
            ),
        );
        const placed = new Map<Unit, { anchor: Unit; edge: "start" | "end"; offsetSec: number }>();

        // Forward from every stretch end: spoofing in the middle or at the end.
        for (const tail of tails.sort((a, b) => end(a) - end(b))) {
            if (pool.size === 0) break;
            const chain: Unit[] = [];
            let current = tail;
            let realEnd = end(tail);
            let returnHead: Unit | null = null;
            for (;;) {
                throwIfCancelled(signal);
                const isChained = chain.length > 0;
                const seamTolerance = REAL_SEAM_TOLERANCE_SEC + chain.length * REAL_SEAM_TOLERANCE_PER_FILE_SEC;
                const returning = isChained
                    ? [...heads].filter((head) => head.start >= realEnd - seamTolerance && head !== tail)
                    : [];
                const from = current;
                const byClock = [
                    ...[...pool].filter((unit) => continuesStream(from, unit)),
                    ...returning.filter(
                        (head) => continuesStream(from, head) || Math.abs(head.start - realEnd) <= seamTolerance,
                    ),
                ];
                let next: Unit | null = byClock.length === 1 ? byClock[0]! : null;
                if (!next) {
                    const choices =
                        byClock.length > 1
                            ? byClock
                            : [...pool, ...returning.filter((head) => head.start <= realEnd + MAX_PICTURE_RETURN_SEC)];
                    const scored = await scoreAll(
                        choices,
                        (unit) => continuity(from.candidate, unit.candidate),
                        signal,
                    );
                    next = clearWinner(scored, byClock.length > 1);
                }
                if (!next) break;
                if (!next.isSpoofed) {
                    // Only a run that already holds spoofed footage may return.
                    if (isChained) returnHead = next;
                    break;
                }
                pool.delete(next);
                chain.push(next);
                current = next;
                realEnd += next.duration;
            }
            if (chain.length === 0) continue;
            const total = chain.reduce((sum, unit) => sum + unit.duration, 0);
            let seam = 0;
            if (returnHead) {
                heads.delete(returnHead);
                const slack = returnHead.start - end(tail) - total;
                if (slack > 0) seam = Math.min(slack / (chain.length + 1), MAX_ESTIMATED_SEAM_SEC);
            }
            let offset = seam;
            for (const unit of chain) {
                placed.set(unit, { anchor: tail, edge: "end", offsetSec: offset });
                offset += unit.duration + seam;
            }
        }

        // Backward from every stretch start left: spoofing at the trip start.
        for (const head of [...heads].sort((a, b) => a.start - b.start)) {
            if (pool.size === 0) break;
            const chain: Unit[] = [];
            let current = head;
            for (;;) {
                throwIfCancelled(signal);
                const following = current;
                const byClock = [...pool].filter((unit) => continuesStream(unit, following));
                let previous: Unit | null = byClock.length === 1 ? byClock[0]! : null;
                if (!previous) {
                    const scored = await scoreAll(
                        byClock.length > 1 ? byClock : [...pool],
                        (unit) => continuity(unit.candidate, following.candidate),
                        signal,
                    );
                    previous = clearWinner(scored, byClock.length > 1);
                }
                if (!previous) break;
                pool.delete(previous);
                chain.unshift(previous);
                current = previous;
            }
            let offset = 0;
            for (let i = chain.length - 1; i >= 0; i--) {
                offset -= chain[i]!.duration;
                placed.set(chain[i]!, { anchor: head, edge: "start", offsetSec: offset });
            }
        }

        for (const [unit, place] of placed) {
            placements.set(unit.key, {
                anchorKey: place.anchor.key,
                anchorEdge: place.edge,
                offsetSec: place.offsetSec,
            });
        }
        unplaced += pool.size;

        // Other cameras and event copies follow the stream file they overlap.
        const placedUnits = [...placed.keys()];
        for (const candidate of spoofed) {
            const key = vendorFileKey(candidate);
            if (placements.has(key) || units.some((unit) => unit.candidate === candidate && unit.isSpoofed)) continue;
            const start = reportedStart(candidate);
            const near = placedUnits.filter((unit) => Math.abs(unit.start - start) <= SIBLING_SNAP_SEC);
            const owners =
                near.length > 0
                    ? near.sort((a, b) => Math.abs(a.start - start) - Math.abs(b.start - start)).slice(0, 1)
                    : placedUnits.filter((unit) => start >= unit.start && start < unit.start + unit.duration);
            const owner = owners.length === 1 ? owners[0]! : null;
            const place = owner ? placed.get(owner) : undefined;
            if (!owner || !place) {
                unplaced++;
                continue;
            }
            placements.set(key, {
                anchorKey: place.anchor.key,
                anchorEdge: place.edge,
                offsetSec: place.offsetSec + (start - owner.start),
            });
        }
    }
    return { placements, unplaced };
}

/** Grayscale signature side lengths; small enough to blur away compression
 *  noise and the motion of one frame, large enough to keep the scene layout. */
export const FRAME_SIGNATURE_WIDTH = 48;
export const FRAME_SIGNATURE_HEIGHT = 27;
/** Rows kept from the signature: the bonnet and the burned-in date/speed line
 *  sit at the bottom and are the same in every file, so they would make any
 *  two frames look alike. */
const SIGNATURE_TOP = 0.05;
const SIGNATURE_BOTTOM = 0.72;

/**
 * Zero-mean, unit-variance luminance of the informative band of a downscaled
 * RGBA frame. A flat frame (black screen) has no structure and yields null.
 */
export function frameSignatureFromRgba(data: ArrayLike<number>, width: number, height: number): Float32Array | null {
    const top = Math.floor(height * SIGNATURE_TOP);
    const bottom = Math.max(top + 1, Math.ceil(height * SIGNATURE_BOTTOM));
    const out = new Float32Array((bottom - top) * width);
    let sum = 0;
    for (let y = top; y < bottom; y++) {
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            const luma = 0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!;
            out[(y - top) * width + x] = luma;
            sum += luma;
        }
    }
    const mean = sum / out.length;
    let variance = 0;
    for (let i = 0; i < out.length; i++) {
        out[i]! -= mean;
        variance += out[i]! * out[i]!;
    }
    const std = Math.sqrt(variance / out.length);
    if (std < 2) return null;
    for (let i = 0; i < out.length; i++) out[i]! /= std;
    return out;
}

/** Normalized cross-correlation of two signatures: 1 for the same picture. */
export function frameSignatureSimilarity(a: Float32Array, b: Float32Array): number | null {
    if (a.length !== b.length || a.length === 0) return null;
    let dot = 0;
    for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
    return dot / a.length;
}
