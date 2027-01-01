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
import { type SpoofPlacement, hasReportedSpoofedClock, spoofedClockEdges } from "./gps-spoof.js";
import type { Channel } from "./parsers/types.js";
import { CHANNEL_PRIORITY, OVERLAP_SPLIT_TOLERANCE_SEC, candidateGroupingKey, type VideoCandidate } from "./trips.js";
import { vendorFileKey } from "./vendor-file-key.js";

/** Fake-clock seam between consecutive files: about one second of GPS cadence
 *  plus rounding on either side. */
const CLOCK_SEAM_TOLERANCE_SEC = 3;
/** Real-time seam between a normal recording and the next one in the same
 *  stream; more than this and the first one ends its stretch of footage. */
const REAL_SEAM_TOLERANCE_SEC = 5;
/** Each estimated file can be off by its own seam; the tolerance for meeting a
 *  normal recording again grows with the chain, capped at the trip-grouping
 *  overlap split threshold so a long chain never overlaps a neighbour by enough
 *  to split it back out in `groupTrips`. */
const REAL_SEAM_TOLERANCE_PER_FILE_SEC = 1;
const MAX_SEAM_OVERLAP_SEC = OVERLAP_SPLIT_TOLERANCE_SEC;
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
    const isSpoofed = hasReportedSpoofedClock(candidate, cutoffUnix);
    const edges = spoofedClockEdges(candidate, cutoffUnix);
    return {
        candidate,
        key: vendorFileKey(candidate),
        start,
        duration,
        isSpoofed,
        clockStart: edges.start,
        clockEnd: edges.end,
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
        throwIfCancelled(signal);
    }
    return scored;
}

/** The one option the picture clearly prefers: it looks like the same stream
 *  and beats the runner-up. When breaking a tie among explicit clock/sequence
 *  rivals, those rivals must be readable so an undecodable linked clip cannot forfeit. */
function clearWinner(scored: readonly Scored[], mustRead: boolean | ReadonlySet<Unit> = false): Unit | null {
    if (mustRead === true && scored.some((entry) => entry.score === null)) return null;
    if (mustRead instanceof Set && scored.some((entry) => entry.score === null && mustRead.has(entry.unit))) {
        return null;
    }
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
        const spoofed = group.filter((candidate) => hasReportedSpoofedClock(candidate, cutoffUnix));
        if (spoofed.length === 0) continue;
        // Prefer channels that have both spoofed and normal stream recordings so
        // a lone spoofed or non-stream clip on a higher-priority channel cannot
        // starve another channel that does have normal anchors.
        const streamSpoofed = spoofed.filter(isStreamRecording);
        const normalChannels = new Set(
            group
                .filter((candidate) => isStreamRecording(candidate) && !hasReportedSpoofedClock(candidate, cutoffUnix))
                .map((candidate) => candidate.channel ?? "front"),
        );
        const anchoredStreamSpoofed = streamSpoofed.filter((candidate) =>
            normalChannels.has(candidate.channel ?? "front"),
        );
        const channel = primaryChannel(
            anchoredStreamSpoofed.length > 0
                ? anchoredStreamSpoofed
                : streamSpoofed.length > 0
                  ? streamSpoofed
                  : spoofed,
        );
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
        // Time already occupied on each camera channel by loop footage.
        const takenByChannel = new Map<Channel, Array<{ from: number; to: number }>>();
        const channelSlots = (ch: Channel) => {
            let slots = takenByChannel.get(ch);
            if (!slots) {
                slots = [];
                takenByChannel.set(ch, slots);
            }
            return slots;
        };
        for (const candidate of group) {
            if (!isStreamRecording(candidate)) continue;
            if (hasReportedSpoofedClock(candidate, cutoffUnix)) continue;
            const from = candidate.startUtc;
            channelSlots(candidate.channel ?? "front").push({ from, to: from + wallDuration(candidate) });
        }
        const taken = channelSlots(channel);
        const overlapsSlot = (
            slotFrom: number,
            slotTo: number,
            from: number,
            duration: number,
            toleranceSec: number,
        ) => {
            // Cap overlap tolerance at half of either interval's duration so a
            // short clip or chain cannot be swallowed by a longer neighbour.
            const maxOverlap = Math.min(toleranceSec, duration / 2, Math.max(0, (slotTo - slotFrom) / 2));
            return Math.min(slotTo, from + duration) - Math.max(slotFrom, from) > maxOverlap;
        };
        const hasChannelRoom = (ch: Channel, from: number, duration: number, toleranceSec = REAL_SEAM_TOLERANCE_SEC) =>
            !channelSlots(ch).some((slot) => overlapsSlot(slot.from, slot.to, from, duration, toleranceSec));
        const hasRoom = (from: number, duration: number, toleranceSec = REAL_SEAM_TOLERANCE_SEC) =>
            hasChannelRoom(channel, from, duration, toleranceSec);
        const hasClearPath = (from: number, to: number) =>
            !taken.some((slot) => {
                const margin = Math.min(REAL_SEAM_TOLERANCE_SEC, Math.max(0, (slot.to - slot.from) / 2));
                return slot.to > from + margin && slot.from < to - margin;
            });
        const place = (unit: Unit, anchor: Unit, edge: "start" | "end", offsetSec: number) => {
            placed.set(unit, { anchor, edge, offsetSec });
            const from = (edge === "end" ? end(anchor) : anchor.start) + offsetSec;
            taken.push({ from, to: from + unit.duration });
        };
        // Open ends of normal stretches plus already-placed chains, so a later
        // anchor still competes against an earlier open chain end.
        const openTails: Array<{ unit: Unit; anchor: Unit; realEnd: number }> = tails.map((unit) => ({
            unit,
            anchor: unit,
            realEnd: end(unit),
        }));
        const openHeads: Array<{ unit: Unit; anchor: Unit; realStart: number }> = [...heads].map((unit) => ({
            unit,
            anchor: unit,
            realStart: unit.start,
        }));
        /** Whether `unit` continues `previous` rather than another recording it could follow. */
        const isBestPrevious = async (previous: Unit, unit: Unit, chainTail: Unit): Promise<boolean> => {
            const isLinked = continuesStream(previous, unit);
            const rivals = [
                ...openTails
                    .filter((other) => other.anchor !== chainTail && hasRoom(other.realEnd, unit.duration))
                    .map((other) => other.unit),
                ...[...pool].filter((other) => other !== unit),
            ].filter((other) => other !== previous && (!isLinked || continuesStream(other, unit)));
            if (rivals.length === 0) return true;
            const linked = new Set([previous, ...rivals].filter((other) => continuesStream(other, unit)));
            const scored = await scoreAll(
                [previous, ...rivals],
                (other) => continuity(other.candidate, unit.candidate),
                signal,
            );
            return clearWinner(scored, linked) === previous;
        };
        /** Whether `previous` is the best predecessor for returning to normal `head`. */
        const isBestReturn = async (
            previous: Unit,
            head: Unit,
            chainTail: Unit,
            chainEnd: number,
            seamTolerance: number,
        ): Promise<boolean> => {
            const isLinked = continuesStream(previous, head);
            const chainStart = end(chainTail);
            const fitsBeforeHead = (other: Unit) => {
                const from = head.start - other.duration;
                // Exclude space already occupied by the active uncommitted chain.
                return (
                    hasRoom(from, other.duration, seamTolerance) &&
                    !overlapsSlot(chainStart, chainEnd, from, other.duration, seamTolerance)
                );
            };
            const rivals = [
                ...openTails
                    .filter(
                        (other) =>
                            other.anchor !== chainTail &&
                            other.realEnd <= head.start + seamTolerance &&
                            other.realEnd >= head.start - MAX_PICTURE_RETURN_SEC &&
                            hasClearPath(other.realEnd, head.start),
                    )
                    .map((other) => other.unit),
                ...[...pool].filter(fitsBeforeHead),
            ].filter((other) => other !== previous && (!isLinked || continuesStream(other, head)));
            if (rivals.length === 0) return true;
            const linked = new Set([previous, ...rivals].filter((other) => continuesStream(other, head)));
            const scored = await scoreAll(
                [previous, ...rivals],
                (other) => continuity(other.candidate, head.candidate),
                signal,
            );
            return clearWinner(scored, linked) === previous;
        };
        /** Whether `unit` leads into `next` rather than another recording it could precede. */
        const isBestNext = async (unit: Unit, next: Unit, chainHead: Unit): Promise<boolean> => {
            const isLinked = continuesStream(unit, next);
            const rivals = [
                ...openHeads
                    .filter(
                        (other) =>
                            other.anchor !== chainHead && hasRoom(other.realStart - unit.duration, unit.duration),
                    )
                    .map((other) => other.unit),
                ...[...pool].filter((other) => other !== unit),
            ].filter((other) => other !== next && (!isLinked || continuesStream(unit, other)));
            if (rivals.length === 0) return true;
            const linked = new Set([next, ...rivals].filter((other) => continuesStream(unit, other)));
            const scored = await scoreAll(
                [next, ...rivals],
                (other) => continuity(unit.candidate, other.candidate),
                signal,
            );
            return clearWinner(scored, linked) === next;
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
                const seamTolerance = Math.min(
                    MAX_SEAM_OVERLAP_SEC,
                    REAL_SEAM_TOLERANCE_SEC + chain.length * REAL_SEAM_TOLERANCE_PER_FILE_SEC,
                );
                const returning = isChained
                    ? [...heads].filter(
                          (head) =>
                              head !== tail &&
                              head.start >= realEnd - seamTolerance &&
                              head.start <= realEnd + MAX_PICTURE_RETURN_SEC &&
                              hasClearPath(realEnd, head.start),
                      )
                    : [];
                const from = current;
                const fitting = [...pool].filter((unit) => hasRoom(realEnd, unit.duration, seamTolerance));
                const maxClockReturn = realEnd + seamTolerance + chain.length * MAX_ESTIMATED_SEAM_SEC;
                const byClock = [
                    ...fitting.filter((unit) => continuesStream(from, unit)),
                    ...returning.filter(
                        (head) =>
                            head.start <= maxClockReturn &&
                            (continuesStream(from, head) || Math.abs(head.start - realEnd) <= seamTolerance),
                    ),
                ];
                // Skip the picture check only when a single clock/sequence link
                // exists on the first try. After any rejection, expand to the
                // full pool while keeping rejected clips as scored runner-ups so
                // a strictly worse match can never win uncontested.
                const usedFastPath = byClock.length === 1 && rejected.size === 0;
                const usedFullChoices = !usedFastPath && (rejected.size > 0 || byClock.length === 0);
                let next: Unit | null = usedFastPath ? byClock[0]! : null;
                if (!next) {
                    const choices = usedFullChoices ? [...fitting, ...returning] : byClock;
                    const scored = await scoreAll(
                        choices,
                        (unit) => continuity(from.candidate, unit.candidate),
                        signal,
                    );
                    next = clearWinner(scored, new Set(byClock));
                }
                if (!next || rejected.has(next)) break;
                if (!next.isSpoofed) {
                    // Only a run that already holds spoofed footage may return,
                    // and only when nothing else clearly precedes `next`.
                    if (!isChained) break;
                    if (!(await isBestReturn(from, next, tail, realEnd, seamTolerance))) {
                        if (usedFullChoices) break;
                        rejected.add(next);
                        continue;
                    }
                    returnHead = next;
                    break;
                }
                if (!(await isBestPrevious(from, next, tail))) {
                    if (usedFullChoices) break;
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
            let closedToReturn = false;
            if (returnHead) {
                const slack = returnHead.start - end(tail) - total;
                // Only distribute seam slack and retire `returnHead` when the chain
                // actually closes the gap; a wide pause keeps natural 0 s seams and
                // leaves `returnHead` available for backward clips right before it.
                if (slack <= (chain.length + 1) * MAX_ESTIMATED_SEAM_SEC + REAL_SEAM_TOLERANCE_SEC) {
                    if (slack > 0) seam = Math.min(slack / (chain.length + 1), MAX_ESTIMATED_SEAM_SEC);
                    closedToReturn = true;
                    heads.delete(returnHead);
                    const headIdx = openHeads.findIndex((entry) => entry.anchor === returnHead);
                    if (headIdx >= 0) openHeads.splice(headIdx, 1);
                }
            }
            let offset = seam;
            for (const unit of chain) {
                place(unit, tail, "end", offset);
                offset += unit.duration + seam;
            }
            const tailIdx = openTails.findIndex((entry) => entry.anchor === tail);
            if (tailIdx >= 0) openTails.splice(tailIdx, 1);
            if (!closedToReturn) {
                openTails.push({ unit: chain.at(-1)!, anchor: tail, realEnd: end(tail) + offset - seam });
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
                const seamTolerance = Math.min(
                    MAX_SEAM_OVERLAP_SEC,
                    REAL_SEAM_TOLERANCE_SEC + chain.length * REAL_SEAM_TOLERANCE_PER_FILE_SEC,
                );
                const fitting = [...pool].filter((unit) =>
                    hasRoom(realStart - unit.duration, unit.duration, seamTolerance),
                );
                const byClock = fitting.filter((unit) => continuesStream(unit, following));
                const usedFastPath = byClock.length === 1 && rejected.size === 0;
                const usedFullChoices = !usedFastPath && (rejected.size > 0 || byClock.length === 0);
                let previous: Unit | null = usedFastPath ? byClock[0]! : null;
                if (!previous) {
                    const scored = await scoreAll(
                        usedFullChoices ? fitting : byClock,
                        (unit) => continuity(unit.candidate, following.candidate),
                        signal,
                    );
                    previous = clearWinner(scored, new Set(byClock));
                }
                if (!previous || rejected.has(previous)) break;
                if (!(await isBestNext(previous, following, head))) {
                    if (usedFullChoices) break;
                    rejected.add(previous);
                    continue;
                }
                rejected.clear();
                pool.delete(previous);
                chain.unshift(previous);
                current = previous;
                realStart -= previous.duration;
            }
            if (chain.length === 0) continue;
            let offset = 0;
            for (let i = chain.length - 1; i >= 0; i--) {
                offset -= chain[i]!.duration;
                place(chain[i]!, head, "start", offset);
            }
            const headIdx = openHeads.findIndex((entry) => entry.anchor === head);
            if (headIdx >= 0) openHeads.splice(headIdx, 1);
            openHeads.push({ unit: chain[0]!, anchor: head, realStart: head.start + offset });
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
            realStart: number;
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
                realStart: (edge === "end" ? end(anchor) : anchor.start) + offsetSec,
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
                              realStart: candidate.startUtc,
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
        interface SiblingProposal {
            candidate: VideoCandidate;
            key: string;
            channel: Channel;
            duration: number;
            owner: SiblingOwner;
            delta: number;
            targetRealStart: number;
        }
        const streamProposalsByChannel = new Map<Channel, SiblingProposal[]>();
        for (const candidate of spoofed) {
            const key = vendorFileKey(candidate);
            if (placements.has(key)) continue;
            // Parking, time-lapse, unread, failed, and zero-duration clips never
            // snap onto loop drives (and a failed loop clip must never fall into
            // the event-copy mid-clip placement path).
            const isEventCopy = candidate.recordingMode === "event" || candidate.recordingMode === "manual";
            const isStream = isStreamRecording(candidate);
            if (
                candidate.metadataReady === false ||
                candidate.metadataFailed ||
                candidate.isTimelapse ||
                !Number.isFinite(candidate.durationSec) ||
                wallDuration(candidate) <= 0 ||
                (!isStream && !isEventCopy)
            ) {
                continue;
            }
            const candidateChannel = candidate.channel ?? "front";
            const start = reportedStart(candidate);
            const candidateNameSec = candidate.gpsSpoof?.spoofedNameNaiveSec ?? null;
            const deltaOf = (owner: SiblingOwner): number | null => {
                if (owner.candidate === candidate) return null;
                // A loop clip only snaps to a simultaneous twin on another camera,
                // never to another loop clip on its own channel.
                if (!isEventCopy && (owner.candidate.channel ?? "front") === candidateChannel) return null;
                if (candidateNameSec !== null && owner.fakeNameSec !== null)
                    return candidateNameSec - owner.fakeNameSec;
                if (!owner.isPlacedSpoofed) return null;
                return start - owner.fakeStart;
            };
            const candidatesFor = (predicate: (owner: SiblingOwner, delta: number) => boolean) => {
                const hits: Array<{ owner: SiblingOwner; delta: number; targetRealStart: number }> = [];
                for (const owner of owners) {
                    const delta = deltaOf(owner);
                    if (delta !== null && predicate(owner, delta)) {
                        hits.push({ owner, delta, targetRealStart: owner.realStart + delta });
                    }
                }
                return hits;
            };
            let matched = candidatesFor((_owner, delta) => Math.abs(delta) <= SIBLING_SNAP_SEC);
            if (matched.length > 1 && candidate.sequence !== null) {
                const bySeq = matched.filter(({ owner }) => owner.candidate.sequence === candidate.sequence);
                if (bySeq.length > 0) matched = bySeq;
            }
            // Mid-clip fallback is for event/manual copies started inside a loop file,
            // never for loop clips (whose fake clocks can collide across days).
            if (matched.length === 0 && isEventCopy) {
                matched = candidatesFor((owner, delta) => delta >= 0 && delta < owner.duration);
            }
            if (matched.length === 0) continue;
            // Simultaneous cameras of the same recording agree on one real moment;
            // owners pointing to different days disagree and must be refused.
            let minTarget = matched[0]!.targetRealStart;
            let maxTarget = minTarget;
            for (const hit of matched) {
                if (hit.targetRealStart < minTarget) minTarget = hit.targetRealStart;
                if (hit.targetRealStart > maxTarget) maxTarget = hit.targetRealStart;
            }
            if (maxTarget - minTarget > SIBLING_SNAP_SEC) continue;
            const best = matched.reduce((chosen, hit) => {
                const chosenIsPrimary = (chosen.owner.candidate.channel ?? "front") === channel;
                const hitIsPrimary = (hit.owner.candidate.channel ?? "front") === channel;
                if (hitIsPrimary !== chosenIsPrimary) return hitIsPrimary ? hit : chosen;
                return Math.abs(hit.delta) < Math.abs(chosen.delta) ? hit : chosen;
            });
            if (isEventCopy) {
                placements.set(key, {
                    anchorKey: best.owner.anchorKey,
                    anchorEdge: best.owner.anchorEdge,
                    offsetSec: best.owner.offsetSec + best.delta,
                });
                continue;
            }
            // Never place a loop clip onto an occupied slot or adopt a stray clip
            // for an owner whose own twin on this channel already exists (allow
            // up to SIBLING_SNAP_SEC seam skew against adjacent normal clips).
            const duration = wallDuration(candidate);
            if (
                !hasChannelRoom(candidateChannel, best.targetRealStart, duration) ||
                !hasChannelRoom(candidateChannel, best.owner.realStart, best.owner.duration, SIBLING_SNAP_SEC)
            ) {
                continue;
            }
            const list = streamProposalsByChannel.get(candidateChannel) ?? [];
            list.push({
                candidate,
                key,
                channel: candidateChannel,
                duration,
                owner: best.owner,
                delta: best.delta,
                targetRealStart: best.targetRealStart,
            });
            streamProposalsByChannel.set(candidateChannel, list);
        }
        // Resolve competing loop sibling proposals independently of file order
        // in two phases:
        //  1. Sequence-matched twins resolve first (allowing cross-camera jitter
        //     up to SIBLING_SNAP_SEC between distinct owners, while refusing ties
        //     on the same owner or larger overlaps).
        //  2. Remaining non-sequence proposals colliding with accepted twins are
        //     dropped; any surviving tie (or collision with a contested twin) is
        //     refused so a stray clip can neither steal a slot nor bridge and
        //     discard valid sequence-matched pairs.
        const isSeqMatched = (proposal: SiblingProposal): boolean =>
            proposal.candidate.sequence !== null && proposal.candidate.sequence === proposal.owner.candidate.sequence;
        const proposalsOverlap = (a: SiblingProposal, b: SiblingProposal, maxSeamSec: number): boolean => {
            const maxOverlap = Math.min(maxSeamSec, Math.min(a.duration, b.duration) / 2);
            return (
                Math.min(a.targetRealStart + a.duration, b.targetRealStart + b.duration) -
                    Math.max(a.targetRealStart, b.targetRealStart) >
                maxOverlap
            );
        };
        const proposalsCollide = (a: SiblingProposal, b: SiblingProposal): boolean =>
            a.owner === b.owner || proposalsOverlap(a, b, REAL_SEAM_TOLERANCE_SEC);
        const seqProposalsCollide = (a: SiblingProposal, b: SiblingProposal): boolean =>
            a.owner === b.owner || proposalsOverlap(a, b, SIBLING_SNAP_SEC);
        const acceptProposal = (ch: Channel, winner: SiblingProposal): void => {
            channelSlots(ch).push({
                from: winner.targetRealStart,
                to: winner.targetRealStart + winner.duration,
            });
            placements.set(winner.key, {
                anchorKey: winner.owner.anchorKey,
                anchorEdge: winner.owner.anchorEdge,
                offsetSec: winner.owner.offsetSec + winner.delta,
            });
        };
        for (const [ch, proposals] of streamProposalsByChannel) {
            const seqMatched = proposals.filter(isSeqMatched);
            const acceptedSeq: SiblingProposal[] = [];
            const contestedSeq: SiblingProposal[] = [];
            for (const proposal of seqMatched) {
                if (seqMatched.some((other) => other !== proposal && seqProposalsCollide(proposal, other))) {
                    contestedSeq.push(proposal);
                } else {
                    acceptedSeq.push(proposal);
                    acceptProposal(ch, proposal);
                }
            }
            const remaining = proposals.filter(
                (proposal) =>
                    !isSeqMatched(proposal) && !acceptedSeq.some((accepted) => proposalsCollide(proposal, accepted)),
            );
            for (const proposal of remaining) {
                const collidesWithPeer = remaining.some(
                    (other) => other !== proposal && proposalsCollide(proposal, other),
                );
                const collidesWithContested = contestedSeq.some((other) => proposalsCollide(proposal, other));
                if (!collidesWithPeer && !collidesWithContested) {
                    acceptProposal(ch, proposal);
                }
            }
        }
        unplaced += spoofed.filter((candidate) => !placements.has(vendorFileKey(candidate))).length;
    }
    throwIfCancelled(signal);
    return { placements, unplaced };
}

/**
 * What a plan depends on: the loaded recordings, their reported clocks, GPS
 * counts, metadata readiness and camera timezone. New normal anchor clips,
 * finished metadata, GPS read later or a camera-timezone change can add a link,
 * real start or edge disambiguation, changing the key so the plan runs again.
 */
export function gpsSpoofPlanKey(candidates: readonly VideoCandidate[]): string {
    return candidates
        .map((candidate) => {
            // Count only own clock-bearing records so attaching derived directory
            // logs (timeAssociation) or loose GPX (externalTrack) does not trigger
            // a redundant re-plan and frame re-decode.
            let ownRecords = 0;
            for (const record of candidate.records) {
                if (!record.externalTrack && !record.timeAssociation) ownRecords += 1;
            }
            return JSON.stringify([
                vendorFileKey(candidate),
                Math.round(reportedStart(candidate)),
                Math.round(wallDuration(candidate)),
                ownRecords,
                candidate.metadataReady !== false,
                candidate.metadataFailed === true,
                candidate.cameraTzSec ?? null,
            ]);
        })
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
