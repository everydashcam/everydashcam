import type { GpsRecord, VendorFile } from "./parsers/types.js";
import type { VideoCandidate } from "./trips.js";
import { realCreatedUtc, realEmbeddedStartUtcHint, withoutSpoofedRecords } from "./gps-spoof.js";

const MIN_RECORDINGS = 3;
const CLOCK_TOLERANCE_SEC = 3;
const BOUNDARY_ROUNDING_SEC = 1;
const RUN_CHAIN_SLACK_SEC = 90;

export interface StaleGpsFix {
    unixSeconds: number;
    lat: number;
    lon: number;
}

export interface StaleGpsAnalysis {
    /** Recordings whose entire embedded GPS stream is a stale repeated fix. */
    stale: Set<VideoCandidate>;
    /** Recordings that open with a frozen fix carried over from an earlier
     *  advancing clip before live GPS resumes later in the same recording. */
    staleLeadingFix: Map<VideoCandidate, StaleGpsFix>;
    /** For stale recordings whose carryover predecessor is loaded (directly,
     *  chained, or propagated across simultaneous channels), the advancing
     *  recording whose tail ended on the stale fix. Rule 1 verdicts get one
     *  too when such a predecessor exists; absent otherwise. */
    carryoverWitness: Map<VideoCandidate, VideoCandidate>;
}

/** A session verdict, separate from parser-owned records and their cache.
 *  Withholds either the entire embedded track (hasStaleGps) or only the
 *  carried-over frozen leading fix (staleLeadingFix), always preserving
 *  external tracks and leaving candidate.records untouched for diagnostics.
 *  A spoofed clock loses its spoofed fixes first (gps-spoof.ts). */
export function usableCandidateRecords(
    candidate: Pick<VideoCandidate, "records" | "hasStaleGps" | "staleLeadingFix" | "gpsSpoof">,
): GpsRecord[] {
    const records = withoutSpoofedRecords(candidate);
    if (candidate.hasStaleGps) return records.filter((record) => record.externalTrack);
    const leading = candidate.staleLeadingFix;
    if (!leading) return records;
    return records.filter(
        (record) =>
            record.externalTrack ||
            record.timeAssociation ||
            record.timeUnsynced ||
            record.unixSeconds !== leading.unixSeconds ||
            record.lat !== leading.lat ||
            record.lon !== leading.lon,
    );
}

interface EmbeddedGpsSummary {
    /** Set when every embedded record is synced and shares one (unixSeconds, lat, lon). */
    constantFix: StaleGpsFix | null;
    /** True when synced embedded records span more than one timestamp. */
    advancing: boolean;
    /** Earliest synced embedded timestamp (null when none). */
    firstUnix: number | null;
    /** Earliest synced embedded timestamp strictly after firstUnix (null when constant). */
    secondUnix: number | null;
    /** Latest synced embedded timestamp (null when none). */
    tailUnix: number | null;
    /** Uniform fix at the earliest synced embedded timestamp (null when mixed coords). */
    leadingFix: StaleGpsFix | null;
    /** Last synced embedded fix at the latest synced embedded timestamp. */
    tailFix: StaleGpsFix | null;
}

function summarizeEmbeddedGps(records: readonly GpsRecord[]): EmbeddedGpsSummary {
    let hasEmbedded = false;
    let hasUnsynced = false;
    let minUnix = Number.POSITIVE_INFINITY;
    let secondUnix = Number.POSITIVE_INFINITY;
    let maxUnix = Number.NEGATIVE_INFINITY;
    let leadingFix: StaleGpsFix | null = null;
    let leadingUniform = true;
    let tailFix: StaleGpsFix | null = null;

    for (const record of records) {
        if (record.externalTrack || record.timeAssociation) continue;
        hasEmbedded = true;
        if (record.timeUnsynced || !Number.isFinite(record.unixSeconds)) {
            hasUnsynced = true;
            continue;
        }
        const t = record.unixSeconds;
        if (t < minUnix) {
            if (minUnix < secondUnix) secondUnix = minUnix;
            minUnix = t;
            leadingFix = { unixSeconds: t, lat: record.lat, lon: record.lon };
            leadingUniform = true;
        } else if (t === minUnix && leadingFix !== null) {
            if (record.lat !== leadingFix.lat || record.lon !== leadingFix.lon) leadingUniform = false;
        } else if (t > minUnix && t < secondUnix) {
            secondUnix = t;
        }
        if (t >= maxUnix) {
            maxUnix = t;
            tailFix = { unixSeconds: t, lat: record.lat, lon: record.lon };
        }
    }

    if (!hasEmbedded || leadingFix === null || tailFix === null) {
        return {
            constantFix: null,
            advancing: false,
            firstUnix: null,
            secondUnix: null,
            tailUnix: null,
            leadingFix: null,
            tailFix: null,
        };
    }
    const advancing = maxUnix > minUnix;
    const constantFix = !hasUnsynced && !advancing && leadingUniform ? leadingFix : null;
    return {
        constantFix,
        advancing,
        firstUnix: minUnix,
        secondUnix: Number.isFinite(secondUnix) ? secondUnix : null,
        tailUnix: maxUnix,
        leadingFix: leadingUniform ? leadingFix : null,
        tailFix,
    };
}

function fixKey(fix: StaleGpsFix): string {
    return JSON.stringify([fix.unixSeconds, fix.lat, fix.lon]);
}

function fixesEqual(a: StaleGpsFix, b: StaleGpsFix): boolean {
    return a.unixSeconds === b.unixSeconds && a.lat === b.lat && a.lon === b.lon;
}

interface ChannelEntry {
    candidate: VideoCandidate;
    nameTime: number;
    containerOffset: number | null;
    constantFix: StaleGpsFix | null;
    advancing: boolean;
    firstUnix: number | null;
    secondUnix: number | null;
    tailUnix: number | null;
    leadingFix: StaleGpsFix | null;
    tailFix: StaleGpsFix | null;
}

function containersAgree(a: ChannelEntry, b: ChannelEntry): boolean {
    if (a.containerOffset === null || b.containerOffset === null) return true;
    return (
        Math.abs(a.containerOffset - b.containerOffset) <= CLOCK_TOLERANCE_SEC ||
        Math.abs(a.containerOffset - a.candidate.durationSec - (b.containerOffset - b.candidate.durationSec)) <=
            CLOCK_TOLERANCE_SEC
    );
}

function isNonOverlappingSuccessor(pred: ChannelEntry, entry: ChannelEntry): boolean {
    const minStep = pred.candidate.durationSec - Math.min(CLOCK_TOLERANCE_SEC, pred.candidate.durationSec / 2);
    return entry.nameTime > pred.nameTime && entry.nameTime >= pred.nameTime + minStep && containersAgree(pred, entry);
}

/**
 * Identifies stale/frozen embedded GPS fixes across non-overlapping normal
 * recordings of a camera (see docs/gps-clock-calibration.md):
 *
 *  1. Repeated constant fix across >= MIN_RECORDINGS non-overlapping clips
 *     corroborated by advancing container timestamps (handles cameras that boot
 *     into a stuck GPS buffer with no healthy predecessor on the card).
 *  2. Carryover from an earlier advancing clip: a non-overlapping later clip
 *     whose embedded GPS is stuck on (or opens with) the exact tail fix
 *     (unixSeconds, lat, lon) of an earlier advancing clip on the same channel
 *     (e.g. losing GPS when entering a garage or tunnel, where the firmware
 *     keeps dumping the last cached fix into subsequent clips). Works even when
 *     mvhd.creation_time is absent (0) and for a single tail clip.
 *
 * Copies and simultaneous channels are excluded from self-evidence; once one
 * channel of a recording is confirmed stale, its exact recording twins inherit
 * the verdict.
 */
export function analyzeStaleGpsCandidates(
    candidates: readonly VideoCandidate[],
    parseFilenameTime: (file: VendorFile) => Date | null,
): StaleGpsAnalysis {
    const repeatedGroups = new Map<string, ChannelEntry[]>();
    const byChannel = new Map<string, ChannelEntry[]>();
    const siblings = new Map<string, ChannelEntry[]>();

    for (const candidate of candidates) {
        if (
            candidate.metadataReady === false ||
            candidate.metadataFailed ||
            candidate.isTimelapse ||
            (candidate.recordingMode !== null && candidate.recordingMode !== "normal") ||
            realEmbeddedStartUtcHint(candidate) !== null ||
            !Number.isFinite(candidate.durationSec) ||
            candidate.durationSec <= 0
        )
            continue;
        const summary = summarizeEmbeddedGps(withoutSpoofedRecords(candidate));
        if (summary.constantFix === null && !summary.advancing) continue;
        const nameMs = parseFilenameTime(candidate)?.getTime();
        if (nameMs === undefined || !Number.isFinite(nameMs)) continue;
        const nameTime = nameMs / 1000;
        let containerOffset: number | null = null;
        const createdUtc = realCreatedUtc(candidate);
        if (createdUtc !== null) {
            const created = createdUtc.getTime() / 1000;
            if (Number.isFinite(created)) containerOffset = created - nameTime;
        }
        const entry: ChannelEntry = {
            candidate,
            nameTime,
            containerOffset,
            constantFix: summary.constantFix,
            advancing: summary.advancing,
            firstUnix: summary.firstUnix,
            secondUnix: summary.secondUnix,
            tailUnix: summary.tailUnix,
            leadingFix: summary.leadingFix,
            tailFix: summary.tailFix,
        };

        const channelKey = JSON.stringify([candidate.sourceKey ?? null, candidate.fingerprint, candidate.channel]);
        const channelGroup = byChannel.get(channelKey) ?? [];
        channelGroup.push(entry);
        byChannel.set(channelKey, channelGroup);

        if (summary.constantFix !== null && containerOffset !== null) {
            const repeatedKey = JSON.stringify([
                candidate.sourceKey ?? null,
                candidate.fingerprint,
                candidate.channel,
                summary.constantFix.unixSeconds,
            ]);
            const group = repeatedGroups.get(repeatedKey) ?? [];
            group.push(entry);
            repeatedGroups.set(repeatedKey, group);
        }

        const siblingFix = summary.constantFix ?? summary.leadingFix;
        if (siblingFix !== null) {
            const siblingKey = JSON.stringify([
                candidate.sourceKey ?? null,
                candidate.fingerprint,
                nameMs,
                siblingFix.unixSeconds,
            ]);
            const siblingGroup = siblings.get(siblingKey) ?? [];
            siblingGroup.push(entry);
            siblings.set(siblingKey, siblingGroup);
        }
    }

    const stale = new Set<VideoCandidate>();
    const staleLeadingFix = new Map<VideoCandidate, StaleGpsFix>();
    const carryoverWitness = new Map<VideoCandidate, VideoCandidate>();

    // Rule 1: >= MIN_RECORDINGS non-overlapping constant-GPS clips corroborated
    // by advancing container timestamps (start- or finalize-stamped).
    for (const group of repeatedGroups.values()) {
        group.sort((a, b) => a.nameTime - b.nameTime);
        for (const finalize of [false, true]) {
            const chains: ChannelEntry[][] = [];
            for (const entry of group) {
                const offset = entry.containerOffset! - (finalize ? entry.candidate.durationSec : 0);
                const chain = chains.find((entries) => {
                    const first = entries[0]!;
                    const firstOffset = first.containerOffset! - (finalize ? first.candidate.durationSec : 0);
                    return Math.abs(offset - firstOffset) <= CLOCK_TOLERANCE_SEC;
                });
                if (chain) chain.push(entry);
                else chains.push([entry]);
            }
            for (const chain of chains) {
                let count = 0;
                let end = Number.NEGATIVE_INFINITY;
                let previousName = Number.NEGATIVE_INFINITY;
                for (const entry of chain) {
                    if (entry.nameTime === previousName || entry.nameTime < end - CLOCK_TOLERANCE_SEC) continue;
                    count++;
                    previousName = entry.nameTime;
                    end = entry.nameTime + entry.candidate.durationSec;
                }
                if (count >= MIN_RECORDINGS) for (const entry of chain) stale.add(entry.candidate);
            }
        }
    }

    // Pre-sort each channel and partition into contiguous filename runs once so
    // advancing predecessors can read their run's warm clock-offset reference
    // without needing a timezone.
    const channelRuns = new Map<ChannelEntry[], Map<ChannelEntry, ChannelEntry[]>>();
    for (const group of byChannel.values()) {
        group.sort((a, b) => a.nameTime - b.nameTime);
        const runOf = new Map<ChannelEntry, ChannelEntry[]>();
        let currentRun: ChannelEntry[] = [];
        for (let i = 0; i < group.length; i++) {
            const entry = group[i]!;
            const prev = group[i - 1];
            if (prev && entry.nameTime - prev.nameTime > prev.candidate.durationSec + RUN_CHAIN_SLACK_SEC) {
                currentRun = [];
            }
            currentRun.push(entry);
            runOf.set(entry, currentRun);
        }
        channelRuns.set(group, runOf);
    }

    const effectiveFirstUnix = (entry: ChannelEntry): number | null =>
        staleLeadingFix.has(entry.candidate) ? entry.secondUnix : entry.firstUnix;
    const isPlausibleEffectiveAdvancing = (entry: ChannelEntry): boolean => {
        const first = effectiveFirstUnix(entry);
        return (
            entry.advancing &&
            first !== null &&
            entry.tailUnix !== null &&
            entry.tailUnix > first &&
            entry.tailUnix - first <= entry.candidate.durationSec + BOUNDARY_ROUNDING_SEC
        );
    };

    // Iterate Rule 2 (carryover along each channel) and cross-channel sibling
    // propagation to a fixed point so a confirmation inherited by a twin
    // channel (e.g. 2F -> 2R) also covers a subsequent clip present only on
    // that twin channel (3R). Exits in one pass when no sibling changes.
    let changed = true;
    while (changed) {
        changed = false;

        // Rule 2: Carryover from an earlier non-overlapping clip on the same
        // channel whose tail (or already-confirmed constant fix) ended on the
        // exact same (unixSeconds, lat, lon). For an advancing predecessor,
        // verify that the repeated fix genuinely precedes `entry`'s start
        // beyond 1s boundary rounding (preserving inclusive [0..60] + [60]).
        for (const [group, runOf] of channelRuns) {
            const advancingByTail = new Map<string, ChannelEntry[]>();
            const confirmedStaleByFix = new Map<string, ChannelEntry[]>();
            for (const entry of group) {
                const leadFix = entry.constantFix ?? entry.leadingFix;
                const isStale = stale.has(entry.candidate);
                // A Rule 1 verdict proves staleness but names no witness. Keep
                // searching for the carryover predecessor: without its clock a
                // third stamped frozen clip would move clips that were already
                // calibrated on the witness to the browser zone.
                const needsWitness = isStale && !carryoverWitness.has(entry.candidate);
                if (leadFix !== null && (needsWitness || (!isStale && !staleLeadingFix.has(entry.candidate)))) {
                    const key = fixKey(leadFix);
                    const hasLeadingGap =
                        entry.secondUnix !== null && entry.secondUnix - leadFix.unixSeconds > BOUNDARY_ROUNDING_SEC;

                    // 2a: Predecessor already confirmed stale (Rule 1 or sibling propagation).
                    const stalePreds = confirmedStaleByFix.get(key);
                    let matchedConfirmedStale = false;
                    let witness: VideoCandidate | undefined;
                    if (stalePreds && (entry.constantFix !== null || hasLeadingGap)) {
                        for (let i = stalePreds.length - 1; i >= 0; i--) {
                            const pred = stalePreds[i]!;
                            if (!isNonOverlappingSuccessor(pred, entry)) continue;
                            matchedConfirmedStale = true;
                            const predWitness = carryoverWitness.get(pred.candidate);
                            if (predWitness) {
                                witness = predWitness;
                                break;
                            }
                        }
                    }

                    // 2b: Advancing predecessor whose tail ended on leadFix.
                    const advancingPreds = advancingByTail.get(key);
                    const entryDelta = entry.nameTime - leadFix.unixSeconds;
                    let matchedAdvancing = false;
                    if (
                        (!matchedConfirmedStale || witness === undefined) &&
                        advancingPreds &&
                        (entry.constantFix !== null || hasLeadingGap)
                    ) {
                        for (let i = advancingPreds.length - 1; i >= 0; i--) {
                            const pred = advancingPreds[i]!;
                            if (!isNonOverlappingSuccessor(pred, entry)) continue;
                            const predFirst = effectiveFirstUnix(pred);
                            if (predFirst === null) continue;
                            const predDelta = pred.nameTime - predFirst;
                            const predRun = runOf.get(pred) ?? [pred];
                            let refDelta = predDelta;
                            for (const peer of predRun) {
                                if (peer === pred || peer === entry || !isPlausibleEffectiveAdvancing(peer)) continue;
                                const peerFirst = effectiveFirstUnix(peer);
                                if (peerFirst === null) continue;
                                const peerDelta = peer.nameTime - peerFirst;
                                if (peerDelta - predDelta > pred.candidate.durationSec) continue;
                                if (peerDelta > refDelta) refDelta = peerDelta;
                            }
                            const claimedFreezeSec = entryDelta - refDelta;
                            if (claimedFreezeSec <= BOUNDARY_ROUNDING_SEC) continue;
                            // A cold predecessor understates the offset by its
                            // first-fix lag, so a live fix shared at the clip
                            // boundary can look carried over. A real carryover
                            // resumes live GPS no earlier than this clip's
                            // start, so the gap after the fix covers the
                            // claimed freeze; a shorter gap is a GPS dropout.
                            if (
                                entry.constantFix === null &&
                                entry.secondUnix !== null &&
                                entry.secondUnix - leadFix.unixSeconds + BOUNDARY_ROUNDING_SEC < claimedFreezeSec
                            )
                                continue;
                            matchedAdvancing = true;
                            witness = pred.candidate;
                            break;
                        }
                    }

                    if (isStale) {
                        if (witness) {
                            carryoverWitness.set(entry.candidate, witness);
                            changed = true;
                        }
                    } else if (matchedConfirmedStale || matchedAdvancing) {
                        if (entry.constantFix !== null) stale.add(entry.candidate);
                        else staleLeadingFix.set(entry.candidate, leadFix);
                        if (witness) carryoverWitness.set(entry.candidate, witness);
                        changed = true;
                    }
                }
                if (entry.advancing && entry.tailFix !== null) {
                    const key = fixKey(entry.tailFix);
                    const list = advancingByTail.get(key) ?? [];
                    list.push(entry);
                    advancingByTail.set(key, list);
                }
                if (stale.has(entry.candidate) && entry.constantFix !== null) {
                    const key = fixKey(entry.constantFix);
                    const list = confirmedStaleByFix.get(key) ?? [];
                    list.push(entry);
                    confirmedStaleByFix.set(key, list);
                }
            }
        }

        // A partially copied rear/interior channel may lack enough clips (or
        // its own predecessor) to prove staleness itself. Share the confirmed
        // stale fix across exact recording twins and let each channel decide
        // from its own records whether the entire clip is stale or only a
        // leading prefix.
        for (const group of siblings.values()) {
            const confirmed: { entry: ChannelEntry; fix: StaleGpsFix; witness: VideoCandidate | undefined }[] = [];
            for (const entry of group) {
                if (stale.has(entry.candidate) && entry.constantFix !== null) {
                    confirmed.push({ entry, fix: entry.constantFix, witness: carryoverWitness.get(entry.candidate) });
                } else {
                    const leading = staleLeadingFix.get(entry.candidate);
                    if (leading)
                        confirmed.push({ entry, fix: leading, witness: carryoverWitness.get(entry.candidate) });
                }
            }
            if (confirmed.length === 0) continue;
            for (const entry of group) {
                if (staleLeadingFix.has(entry.candidate)) continue;
                const isStale = stale.has(entry.candidate);
                if (isStale && carryoverWitness.has(entry.candidate)) continue;
                const lead = entry.constantFix ?? entry.leadingFix;
                if (lead === null) continue;
                const matching = confirmed.filter(
                    ({ entry: other, fix }) =>
                        other !== entry && fixesEqual(fix, lead) && containersAgree(entry, other),
                );
                if (matching.length === 0) continue;
                const witness = matching.find((m) => m.witness !== undefined)?.witness;
                if (isStale) {
                    // A Rule 1 twin without its own predecessor borrows the
                    // carryover witness, as in Rule 2.
                    if (witness) {
                        carryoverWitness.set(entry.candidate, witness);
                        changed = true;
                    }
                } else if (entry.constantFix !== null) {
                    stale.add(entry.candidate);
                    if (witness) carryoverWitness.set(entry.candidate, witness);
                    changed = true;
                } else if (
                    entry.advancing &&
                    entry.secondUnix !== null &&
                    entry.secondUnix - lead.unixSeconds > BOUNDARY_ROUNDING_SEC
                ) {
                    staleLeadingFix.set(entry.candidate, lead);
                    if (witness) carryoverWitness.set(entry.candidate, witness);
                    changed = true;
                }
            }
        }
    }

    return { stale, staleLeadingFix, carryoverWitness };
}

/** Repeated fixes across non-overlapping normal recordings cannot calibrate
 *  their clocks. Convenience view of analyzeStaleGpsCandidates().stale. */
export function findStaleGpsCandidates(
    candidates: readonly VideoCandidate[],
    parseFilenameTime: (file: VendorFile) => Date | null,
): Set<VideoCandidate> {
    return analyzeStaleGpsCandidates(candidates, parseFilenameTime).stale;
}
