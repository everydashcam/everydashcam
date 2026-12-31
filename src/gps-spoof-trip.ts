// What the GPS spoofing repair (gps-spoof.ts) leaves inside one trip: the
// stretches whose fixes were dropped, the speed that can be estimated across
// each, and how the route continues where the trip starts or ends without
// GPS. Derived from the trip on demand; nothing here changes the trip.

import { haversineMeters } from "./coordinates.js";
import {
    activeGpsSpoofRepair,
    gpsSpoofStateVersion,
    hasSyncedOwnRecords,
    spoofedStretches,
    type GpsSpoofRepair,
} from "./gps-spoof.js";
import { isValidGpsFix, recordsHaveGps } from "./parser.js";
import type { GpsRecord } from "./parsers/types.js";
import { tripAllCandidates, type Trip, type VideoCandidate } from "./trips.js";

/**
 * Where in the trip GPS went missing to spoofing:
 *  - "middle": real fixes on both sides, so the average speed is known;
 *  - "end" / "start": the trip ends or starts without real fixes.
 */
export type SpoofSpanKind = "middle" | "end" | "start";

export interface TripSpoofSpan {
    kind: SpoofSpanKind;
    /** Footage wall-clock bounds: the last real fix before and the first after
     *  when they exist, however far, since clips without any fix or missing
     *  from the card can lie between; the spoofed footage otherwise. */
    startUnix: number;
    endUnix: number;
    /** Straight-line average between the real fixes around a middle span. */
    speedMs: number | null;
    before: GpsRecord | null;
    after: GpsRecord | null;
}

/** A faded line that carries the route on past its last (or before its first) real fix. */
export interface SpoofContinuation {
    /** The real fix the line leaves from, and where it fades out. */
    from: [number, number];
    to: [number, number];
    edge: "start" | "end";
}

export interface TripSpoofInfo {
    /** No real fix anywhere in the trip: it has no route of its own on the map. */
    isFullySpoofed: boolean;
    /** Every recording still carries a spoofed clock: its date and time are unknown too. */
    hasSpoofedClock: boolean;
    spans: TripSpoofSpan[];
    continuations: SpoofContinuation[];
}

/** Gaps between real fixes inside spoofed footage shorter than this are GPS
 *  cadence, not a spoofed stretch. */
const MIN_SPAN_SEC = 5;
/** The route continuation points along the last stretch of at least this
 *  length, so one noisy fix cannot turn it sideways. */
const HEADING_BASE_M = 40;
const HEADING_LOOKBACK_FIXES = 60;
const MIN_CONTINUATION_M = 200;
const MAX_CONTINUATION_M = 2000;
const EARTH_RADIUS_M = 6_371_000;

interface CachedTripSpoofInfo {
    records: Trip["records"];
    recordCount: number;
    gpsOffsetSec: number;
    repair: GpsSpoofRepair | null;
    stateVersion: number;
    info: TripSpoofInfo | null;
}

const cache = new WeakMap<Trip, CachedTripSpoofInfo>();

/** The repair's view of the trip; null when no recording in it is spoofed. */
export function tripGpsSpoofInfo(trip: Trip): TripSpoofInfo | null {
    const gpsOffsetSec = trip.gpsOffsetSec ?? 0;
    const recordCount = trip.records?.length ?? 0;
    const repair = activeGpsSpoofRepair();
    const stateVersion = gpsSpoofStateVersion();
    const cached = cache.get(trip);
    if (
        cached &&
        cached.records === trip.records &&
        cached.recordCount === recordCount &&
        cached.gpsOffsetSec === gpsOffsetSec &&
        cached.repair === repair &&
        cached.stateVersion === stateVersion
    ) {
        return cached.info;
    }
    const info = computeInfo(trip);
    cache.set(trip, { records: trip.records, recordCount, gpsOffsetSec, repair, stateVersion, info });
    return info;
}

/** The spoofed stretch around `unixSeconds`, if any. Boundaries anchored by a
 *  real fix stay exclusive so the exact fix timestamp keeps its real readout. */
export function spoofSpanAt(info: TripSpoofInfo | null, unixSeconds: number): TripSpoofSpan | null {
    if (!info) return null;
    return (
        info.spans.find(
            (span) =>
                (span.before ? unixSeconds > span.startUnix : unixSeconds >= span.startUnix) &&
                (span.after ? unixSeconds < span.endUnix : unixSeconds <= span.endUnix),
        ) ?? null
    );
}

/** Whether the repair leaves this trip without any real GPS fixes. */
export function isTripFullySpoofed(trip: Trip): boolean {
    return tripGpsSpoofInfo(trip)?.isFullySpoofed === true;
}

/** Whether the repair leaves this trip with only a spoofed clock (no real date/time). */
export function isTripClockSpoofed(trip: Trip): boolean {
    return tripGpsSpoofInfo(trip)?.hasSpoofedClock === true;
}

function computeInfo(trip: Trip): TripSpoofInfo | null {
    if (!trip.frames) return null;
    const all = tripAllCandidates(trip);
    const marked = all.filter((candidate) => candidate.gpsSpoof !== undefined);
    if (marked.length === 0) return null;
    const hasSpoofedClock =
        all.length > 0 &&
        all.every(
            (candidate) => candidate.gpsSpoof !== undefined && candidate.startUtc > candidate.gpsSpoof.cutoffUnix,
        );
    const hasGps = recordsHaveGps(trip.records);
    // Without a real time axis (unplaced spoofed clock), footage intervals live
    // in the fake year and must not be mixed with real GPS fixes (e.g. manual GPX).
    if (hasSpoofedClock || !hasGps) {
        return { isFullySpoofed: !hasGps, hasSpoofedClock, spans: [], continuations: [] };
    }
    const good = trip.records.filter(isValidGpsFix);
    const offset = trip.gpsOffsetSec ?? 0;
    const intervals = mergeIntervals(marked.flatMap((candidate) => spoofedIntervals(candidate, offset)));
    const spans: TripSpoofSpan[] = [];
    for (const [from, to] of intervals) {
        // Real fixes inside the interval (another camera, or a file whose
        // receiver locked again) cut it into the stretches that really lack GPS.
        const bounds = [
            from,
            ...good.filter((r) => r.unixSeconds > from && r.unixSeconds < to).map((r) => r.unixSeconds),
            to,
        ];
        for (let i = 0; i + 1 < bounds.length; i++) {
            const a = bounds[i]!;
            const b = bounds[i + 1]!;
            const span = boundSpan(good, a, b);
            if (span.endUnix - span.startUnix < MIN_SPAN_SEC) continue;
            spans.push(span);
        }
    }
    const merged = mergeSpans(spans);
    return {
        isFullySpoofed: false,
        hasSpoofedClock,
        spans: merged,
        continuations: merged.flatMap((span) => {
            const line = continuationFor(good, span);
            return line ? [line] : [];
        }),
    };
}

/** Footage intervals of one recording that lack GPS because of spoofing. */
function spoofedIntervals(candidate: VideoCandidate, offsetSec: number): [number, number][] {
    const mark = candidate.gpsSpoof!;
    const stretches = spoofedStretches(candidate, mark.cutoffUnix, offsetSec);
    if (stretches.length > 0) return stretches;
    // No synced GPS of its own (e.g. spoofed container/filename/hint clock only,
    // directory-log timeAssociation records only, or a rear-only camera clip):
    // treat the clip span as potentially spoofed and let `computeInfo` carve out
    // any real fixes present in `trip.records`.
    const duration = candidate.wallDurationSec ?? candidate.durationSec;
    if (duration <= 0) return [];
    const start = candidate.startUtc;
    const isSpoofed = !hasSyncedOwnRecords(candidate) || start > mark.cutoffUnix || mark.isEstimated;
    return isSpoofed ? [[start, start + duration]] : [];
}

function mergeIntervals(intervals: [number, number][]): [number, number][] {
    const sorted = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
    const out: [number, number][] = [];
    for (const [a, b] of sorted) {
        const last = out[out.length - 1];
        if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
        else out.push([a, b]);
    }
    return out;
}

/** A trip with any real fix has one on at least one side of every span. */
function spanKind(before: GpsRecord | null, after: GpsRecord | null): SpoofSpanKind {
    return before && after ? "middle" : before ? "end" : "start";
}

function averageSpeedMs(before: GpsRecord | null, after: GpsRecord | null): number | null {
    if (!before || !after || after.unixSeconds <= before.unixSeconds) return null;
    return haversineMeters(before.lat, before.lon, after.lat, after.lon) / (after.unixSeconds - before.unixSeconds);
}

function boundSpan(good: readonly GpsRecord[], from: number, to: number): TripSpoofSpan {
    let before: GpsRecord | null = null;
    let after: GpsRecord | null = null;
    for (const record of good) {
        if (record.unixSeconds <= from) before = record;
        if (record.unixSeconds >= to) {
            after = record;
            break;
        }
    }
    return {
        kind: spanKind(before, after),
        startUnix: before?.unixSeconds ?? from,
        endUnix: after?.unixSeconds ?? to,
        speedMs: averageSpeedMs(before, after),
        before,
        after,
    };
}

function mergeSpans(spans: TripSpoofSpan[]): TripSpoofSpan[] {
    const sorted = spans.sort((a, b) => a.startUnix - b.startUnix);
    const out: TripSpoofSpan[] = [];
    for (const span of sorted) {
        const last = out[out.length - 1];
        if (last && span.startUnix < last.endUnix) {
            if (span.endUnix > last.endUnix || (span.endUnix === last.endUnix && !last.after && span.after)) {
                const before = last.before;
                const after = span.after;
                out[out.length - 1] = {
                    kind: spanKind(before, after),
                    startUnix: last.startUnix,
                    endUnix: span.endUnix,
                    speedMs: averageSpeedMs(before, after),
                    before,
                    after,
                };
            }
            continue;
        }
        out.push(span);
    }
    return out;
}

/** Heading from `a` to `b` in radians, clockwise from north. */
function headingRad(a: GpsRecord, b: GpsRecord): number {
    const lat1 = (a.lat * Math.PI) / 180;
    const lat2 = (b.lat * Math.PI) / 180;
    const dLon = ((b.lon - a.lon) * Math.PI) / 180;
    return Math.atan2(
        Math.sin(dLon) * Math.cos(lat2),
        Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon),
    );
}

/** The point `meters` along `heading` from (lat, lon). */
function destination(lat: number, lon: number, heading: number, meters: number): [number, number] {
    const delta = meters / EARTH_RADIUS_M;
    const lat1 = (lat * Math.PI) / 180;
    const lon1 = (lon * Math.PI) / 180;
    const lat2 = Math.asin(Math.sin(lat1) * Math.cos(delta) + Math.cos(lat1) * Math.sin(delta) * Math.cos(heading));
    const lon2 =
        lon1 +
        Math.atan2(
            Math.sin(heading) * Math.sin(delta) * Math.cos(lat1),
            Math.cos(delta) - Math.sin(lat1) * Math.sin(lat2),
        );
    return [(((lon2 * 180) / Math.PI + 540) % 360) - 180, (lat2 * 180) / Math.PI];
}

/**
 * The route can only be guessed at a trip edge: it keeps the last heading for
 * about the distance the car would cover at its last speed, capped so a long
 * spoofed stretch does not draw a road across the map.
 */
function continuationFor(good: readonly GpsRecord[], span: TripSpoofSpan): SpoofContinuation | null {
    if (span.kind !== "end" && span.kind !== "start") return null;
    const anchor = span.kind === "end" ? span.before! : span.after!;
    const index = good.indexOf(anchor);
    const step = span.kind === "end" ? -1 : 1;
    let reference: GpsRecord | null = null;
    for (let i = index + step, n = 0; i >= 0 && i < good.length && n < HEADING_LOOKBACK_FIXES; i += step, n++) {
        const record = good[i]!;
        if (haversineMeters(record.lat, record.lon, anchor.lat, anchor.lon) >= HEADING_BASE_M) {
            reference = record;
            break;
        }
    }
    if (!reference) return null;
    // Away from the rest of the route: forward past the end, backward before the start.
    const heading = headingRad(reference, anchor);
    const speed = Number.isFinite(anchor.speedMs) && anchor.speedMs > 0 ? anchor.speedMs : 0;
    const length = Math.min(MAX_CONTINUATION_M, Math.max(MIN_CONTINUATION_M, speed * (span.endUnix - span.startUnix)));
    return {
        from: [anchor.lon, anchor.lat],
        to: destination(anchor.lat, anchor.lon, heading, length),
        edge: span.kind,
    };
}
