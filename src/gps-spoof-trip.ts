// What the GPS spoofing repair (gps-spoof.ts) leaves inside one trip: the
// stretches whose fixes were dropped, the speed that can be estimated across
// each, and how the route continues where the trip starts or ends without
// GPS. Derived from the trip on demand; nothing here changes the trip.

import { haversineMeters } from "./coordinates.js";
import { isSpoofedRecord } from "./gps-spoof.js";
import { isValidGpsFix, recordsHaveGps } from "./parser.js";
import type { GpsRecord } from "./parsers/types.js";
import { tripAllCandidates, type Trip, type VideoCandidate } from "./trips.js";

/**
 * Where in the trip GPS went missing to spoofing:
 *  - "middle": real fixes on both sides, so the average speed is known;
 *  - "end" / "start": the trip ends or starts without real fixes;
 *  - "isolated": no real fix close enough on either side.
 */
export type SpoofSpanKind = "middle" | "end" | "start" | "isolated";

export interface TripSpoofSpan {
    kind: SpoofSpanKind;
    /** Footage wall-clock bounds: the last real fix before and the first after
     *  when they exist, the spoofed footage otherwise. */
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
    /** No real fix anywhere in the trip: its place and date are unknown. */
    isFullySpoofed: boolean;
    spans: TripSpoofSpan[];
    continuations: SpoofContinuation[];
}

/** Real fixes up to this far from the spoofed footage still bound it: a
 *  receiver takes a few seconds to lose a fake signal and lock again. */
const ANCHOR_REACH_SEC = 60;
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

const cache = new WeakMap<Trip, TripSpoofInfo | null>();

/** The repair's view of the trip; null when no recording in it is spoofed. */
export function tripGpsSpoofInfo(trip: Trip): TripSpoofInfo | null {
    if (cache.has(trip)) return cache.get(trip)!;
    const info = computeInfo(trip);
    cache.set(trip, info);
    return info;
}

/** The spoofed stretch around `unixSeconds`, if any. */
export function spoofSpanAt(info: TripSpoofInfo | null, unixSeconds: number): TripSpoofSpan | null {
    if (!info) return null;
    return info.spans.find((span) => unixSeconds >= span.startUnix && unixSeconds <= span.endUnix) ?? null;
}

/** Whether the repair leaves this trip without any place or date to show. */
export function isTripFullySpoofed(trip: Trip): boolean {
    return tripGpsSpoofInfo(trip)?.isFullySpoofed === true;
}

function computeInfo(trip: Trip): TripSpoofInfo | null {
    const marked = tripAllCandidates(trip).filter((candidate) => candidate.gpsSpoof !== undefined);
    if (marked.length === 0) return null;
    if (!recordsHaveGps(trip.records)) return { isFullySpoofed: true, spans: [], continuations: [] };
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
            if (b - a < MIN_SPAN_SEC) continue;
            spans.push(boundSpan(good, a, b));
        }
    }
    const merged = mergeSpans(spans);
    return {
        isFullySpoofed: false,
        spans: merged,
        continuations: merged.flatMap((span) => {
            const line = continuationFor(good, span);
            return line ? [line] : [];
        }),
    };
}

/** Footage intervals of one recording that its spoofed fixes cover. */
function spoofedIntervals(candidate: VideoCandidate, offsetSec: number): [number, number][] {
    const mark = candidate.gpsSpoof!;
    const start = candidate.startUtc;
    const end = start + (candidate.wallDurationSec ?? candidate.durationSec);
    const synced = candidate.records.filter(
        (record) => !record.timeUnsynced && !record.externalTrack && Number.isFinite(record.unixSeconds),
    );
    if (synced.length === 0) return candidate.startUtc > mark.cutoffUnix || mark.isEstimated ? [[start, end]] : [];
    const out: [number, number][] = [];
    let runStart: number | null = null;
    let previousGood: number | null = null;
    for (const record of synced) {
        const isSpoofed = isSpoofedRecord(record, mark.cutoffUnix);
        if (isSpoofed && runStart === null) runStart = previousGood ?? start;
        if (!isSpoofed) {
            const time = record.unixSeconds + offsetSec;
            if (runStart !== null) out.push([runStart, time]);
            runStart = null;
            previousGood = time;
        }
    }
    if (runStart !== null) out.push([runStart, end]);
    return out;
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

function boundSpan(good: readonly GpsRecord[], from: number, to: number): TripSpoofSpan {
    let before: GpsRecord | null = null;
    let after: GpsRecord | null = null;
    for (const record of good) {
        if (record.unixSeconds <= from && from - record.unixSeconds <= ANCHOR_REACH_SEC) before = record;
        if (record.unixSeconds >= to && record.unixSeconds - to <= ANCHOR_REACH_SEC) {
            after = record;
            break;
        }
    }
    const kind: SpoofSpanKind = before && after ? "middle" : before ? "end" : after ? "start" : "isolated";
    let speedMs: number | null = null;
    if (before && after && after.unixSeconds > before.unixSeconds) {
        speedMs =
            haversineMeters(before.lat, before.lon, after.lat, after.lon) / (after.unixSeconds - before.unixSeconds);
    }
    return {
        kind,
        startUnix: before?.unixSeconds ?? from,
        endUnix: after?.unixSeconds ?? to,
        speedMs,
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
            if (span.endUnix > last.endUnix)
                out[out.length - 1] = { ...span, startUnix: last.startUnix, before: last.before };
            continue;
        }
        out.push(span);
    }
    for (let i = 0; i < out.length; i++) {
        const span = out[i]!;
        const kind: SpoofSpanKind =
            span.before && span.after ? "middle" : span.before ? "end" : span.after ? "start" : "isolated";
        if (kind !== span.kind) out[i] = { ...span, kind, speedMs: kind === "middle" ? span.speedMs : null };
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
