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
// well as the clock does. Neither proves a link alone: spoofers replay the same
// fake minutes on different days, and counters start over. So a file only goes
// where the camera has no other footage, and when several files could precede
// or follow it, pictures decide and need one clear winner. Anything left
// unlinked keeps its own clock: a guess could move a recording into the wrong
// trip.

import { throwIfCancelled } from "./abort-signals.js";
import { type SpoofPlacement, spoofedClockEdges } from "./gps-spoof.js";
import type { Channel } from "./parsers/types.js";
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
    const edges = spoofedClockEdges(candidate, cutoffUnix);
    return {
        candidate,
        key: vendorFileKey(candidate),
        start,
        duration,
        isSpoofed,
        clockStart: edges.start ?? (isSpoofed ? start : null),
        clockEnd: edges.end ?? (isSpoofed ? start + duration : null),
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

/** The one option the picture clearly prefers: it looks like the same stream
 *  and beats the runner-up. When breaking a tie among explicit clock/sequence
 *  rivals, every rival must be readable so an undecodable clip cannot forfeit. */
function clearWinner(scored: readonly Scored[], requireAllReadable = false): Unit | null {
    if (requireAllReadable && scored.some((entry) => entry.score === null)) return null;
    const readable = scored
        .filter((entry): entry is { unit: Unit; score: number } => entry.score !== null)
        .sort((a, b) => b.score - a.score);
    const best = readable[0];
    if (!best || best.score < MIN_FRAME_CONTINUITY) return null;
    const runnerUp = readable[1]?.score ?? Number.NEGATIVE_INFINITY;
    return best.score - runnerUp < FRAME_CONTINUITY_MARGIN ? null : best.unit;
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
        // Time the camera already has footage for; placed recordings join it.
        const taken = normals.map((unit) => ({ from: unit.start, to: end(unit) }));
        const hasRoom = (from: number, duration: number, toleranceSec = REAL_SEAM_TOLERANCE_SEC) =>
            !taken.some((slot) => Math.min(slot.to, from + duration) - Math.max(slot.from, from) > toleranceSec);
        const hasClearPath = (from: number, to: number, toleranceSec: number) =>
            !taken.some((slot) => slot.to > from + toleranceSec && slot.from < to - toleranceSec);
        const place = (unit: Unit, anchor: Unit, edge: "start" | "end", offsetSec: number) => {
            placed.set(unit, { anchor, edge, offsetSec });
            const from = (edge === "end" ? end(anchor) : anchor.start) + offsetSec;
            taken.push({ from, to: from + unit.duration });
        };
        /** Whether `unit` continues `previous` rather than another recording it could follow. */
        const isBestPrevious = async (previous: Unit, unit: Unit, chainTail: Unit): Promise<boolean> => {
            const isLinked = continuesStream(previous, unit);
            const rivals = [
                ...tails.filter((other) => other !== chainTail && hasRoom(end(other), unit.duration)),
                ...[...pool].filter((other) => other !== unit),
            ].filter((other) => other !== previous && (!isLinked || continuesStream(other, unit)));
            if (rivals.length === 0) return true;
            const scored = await scoreAll(
                [previous, ...rivals],
                (other) => continuity(other.candidate, unit.candidate),
                signal,
            );
            return clearWinner(scored, isLinked) === previous;
        };
        /** Whether `unit` leads into `next` rather than another recording it could precede. */
        const isBestNext = async (unit: Unit, next: Unit, chainHead: Unit): Promise<boolean> => {
            const isLinked = continuesStream(unit, next);
            const rivals = [
                ...[...heads].filter(
                    (other) => other !== chainHead && hasRoom(other.start - unit.duration, unit.duration),
                ),
                ...[...pool].filter((other) => other !== unit),
            ].filter((other) => other !== next && (!isLinked || continuesStream(unit, other)));
            if (rivals.length === 0) return true;
            const scored = await scoreAll(
                [next, ...rivals],
                (other) => continuity(unit.candidate, other.candidate),
                signal,
            );
            return clearWinner(scored, isLinked) === next;
        };

        // Forward from every stretch end: spoofing in the middle or at the end.
        for (const tail of tails.sort((a, b) => end(a) - end(b))) {
            if (pool.size === 0) break;
            const chain: Unit[] = [];
            let current = tail;
            let realEnd = end(tail);
            let returnHead: Unit | null = null;
            // Recordings that turned out to follow something else than `current`.
            const rejected = new Set<Unit>();
            for (;;) {
                throwIfCancelled(signal);
                const isChained = chain.length > 0;
                const seamTolerance = REAL_SEAM_TOLERANCE_SEC + chain.length * REAL_SEAM_TOLERANCE_PER_FILE_SEC;
                const returning = isChained
                    ? [...heads].filter(
                          (head) =>
                              head !== tail &&
                              head.start >= realEnd - seamTolerance &&
                              head.start <= realEnd + MAX_PICTURE_RETURN_SEC &&
                              hasClearPath(realEnd, head.start, seamTolerance),
                      )
                    : [];
                const from = current;
                const fitting = [...pool].filter(
                    (unit) => !rejected.has(unit) && hasRoom(realEnd, unit.duration, seamTolerance),
                );
                const maxClockReturn = realEnd + seamTolerance + chain.length * MAX_ESTIMATED_SEAM_SEC;
                const byClock = [
                    ...fitting.filter((unit) => continuesStream(from, unit)),
                    ...returning.filter(
                        (head) =>
                            head.start <= maxClockReturn &&
                            (continuesStream(from, head) || Math.abs(head.start - realEnd) <= seamTolerance),
                    ),
                ];
                let next: Unit | null = byClock.length === 1 ? byClock[0]! : null;
                if (!next) {
                    const choices = byClock.length > 1 ? byClock : [...fitting, ...returning];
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
                if (!(await isBestPrevious(from, next, tail))) {
                    rejected.add(next);
                    continue;
                }
                rejected.clear();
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
                place(unit, tail, "end", offset);
                offset += unit.duration + seam;
            }
        }

        // Backward from every stretch start left: spoofing at the trip start.
        for (const head of [...heads].sort((a, b) => a.start - b.start)) {
            if (pool.size === 0) break;
            const chain: Unit[] = [];
            let current = head;
            let realStart = head.start;
            const rejected = new Set<Unit>();
            for (;;) {
                throwIfCancelled(signal);
                const following = current;
                const seamTolerance = REAL_SEAM_TOLERANCE_SEC + chain.length * REAL_SEAM_TOLERANCE_PER_FILE_SEC;
                const fitting = [...pool].filter(
                    (unit) => !rejected.has(unit) && hasRoom(realStart - unit.duration, unit.duration, seamTolerance),
                );
                const byClock = fitting.filter((unit) => continuesStream(unit, following));
                let previous: Unit | null = byClock.length === 1 ? byClock[0]! : null;
                if (!previous) {
                    const scored = await scoreAll(
                        byClock.length > 1 ? byClock : fitting,
                        (unit) => continuity(unit.candidate, following.candidate),
                        signal,
                    );
                    previous = clearWinner(scored, byClock.length > 1);
                }
                if (!previous) break;
                if (!(await isBestNext(previous, following, head))) {
                    rejected.add(previous);
                    continue;
                }
                rejected.clear();
                pool.delete(previous);
                chain.unshift(previous);
                current = previous;
                realStart -= previous.duration;
            }
            let offset = 0;
            for (let i = chain.length - 1; i >= 0; i--) {
                offset -= chain[i]!.duration;
                place(chain[i]!, head, "start", offset);
            }
        }

        for (const [unit, { anchor, edge, offsetSec }] of placed) {
            placements.set(unit.key, { anchorKey: anchor.key, anchorEdge: edge, offsetSec });
        }

        // Other cameras and event copies follow the stream recording they were
        // recorded alongside — both placed spoofed clips and spoofed-name clips
        // whose real GPS recovered their own start.
        interface SiblingOwner {
            candidate: VideoCandidate;
            duration: number;
            isPlacedSpoofed: boolean;
            fakeStart: number;
            fakeNameSec: number | null;
            anchorKey: string;
            anchorEdge: "start" | "end";
            offsetSec: number;
        }
        const owners: SiblingOwner[] = [
            ...[...placed].map(([unit, { anchor, edge, offsetSec }]) => ({
                candidate: unit.candidate,
                duration: unit.duration,
                isPlacedSpoofed: true,
                fakeStart: unit.start,
                fakeNameSec: unit.candidate.gpsSpoof?.spoofedNameNaiveSec ?? null,
                anchorKey: anchor.key,
                anchorEdge: edge,
                offsetSec,
            })),
            ...group.flatMap((candidate) => {
                if (!isStreamRecording(candidate) || reportedStart(candidate) > cutoffUnix) return [];
                const fakeNameSec = candidate.gpsSpoof?.spoofedNameNaiveSec;
                return fakeNameSec != null
                    ? [
                          {
                              candidate,
                              duration: wallDuration(candidate),
                              isPlacedSpoofed: false,
                              fakeStart: fakeNameSec,
                              fakeNameSec,
                              anchorKey: vendorFileKey(candidate),
                              anchorEdge: "start" as const,
                              offsetSec: 0,
                          },
                      ]
                    : [];
            }),
        ];
        for (const candidate of spoofed) {
            const key = vendorFileKey(candidate);
            if (placements.has(key)) continue;
            const candidateChannel = candidate.channel ?? "front";
            const isPrimaryStream = candidateChannel === channel && isStreamRecording(candidate);
            const start = reportedStart(candidate);
            const candidateNameSec = candidate.gpsSpoof?.spoofedNameNaiveSec ?? null;
            const deltaOf = (owner: SiblingOwner): number | null => {
                if (owner.candidate === candidate) return null;
                // A primary-channel stream clip only snaps to a recovered twin on another camera.
                if (isPrimaryStream && (owner.candidate.channel ?? "front") === candidateChannel) return null;
                if (candidateNameSec !== null && owner.fakeNameSec !== null)
                    return candidateNameSec - owner.fakeNameSec;
                if (!owner.isPlacedSpoofed) return null;
                return start - owner.fakeStart;
            };
            const near = owners.filter((owner) => {
                const delta = deltaOf(owner);
                return delta !== null && Math.abs(delta) <= SIBLING_SNAP_SEC;
            });
            let matched = near;
            if (matched.length > 1 && candidate.sequence !== null) {
                const bySeq = matched.filter((owner) => owner.candidate.sequence === candidate.sequence);
                if (bySeq.length > 0) matched = bySeq;
            }
            if (matched.length === 0) {
                matched = owners.filter((owner) => {
                    const delta = deltaOf(owner);
                    return delta !== null && delta >= 0 && delta < owner.duration;
                });
            }
            // Refuse cross-day ties rather than picking an arbitrary owner.
            const owner = matched.length === 1 ? matched[0]! : null;
            const delta = owner ? deltaOf(owner) : null;
            if (!owner || delta === null) continue;
            placements.set(key, {
                anchorKey: owner.anchorKey,
                anchorEdge: owner.anchorEdge,
                offsetSec: owner.offsetSec + delta,
            });
        }
        unplaced += spoofed.filter((candidate) => !placements.has(vendorFileKey(candidate))).length;
    }
    return { placements, unplaced };
}

/**
 * What a plan depends on: the loaded recordings, their reported clocks, GPS
 * counts and metadata readiness. New normal anchor clips, finished metadata or
 * GPS read later can add a link or a real start, changing the key so the plan
 * runs again.
 */
export function gpsSpoofPlanKey(candidates: readonly VideoCandidate[]): string {
    return candidates
        .map((candidate) =>
            JSON.stringify([
                vendorFileKey(candidate),
                Math.round(reportedStart(candidate)),
                candidate.records.length,
                candidate.metadataReady !== false,
            ]),
        )
        .sort()
        .join("\n");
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
