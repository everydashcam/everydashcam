// Dotted links between trips that the GPS spoofing repair (gps-spoof.ts) left
// without a route where one leads into the next. A drive, a parking stop and
// the next drive stay separate trips, yet the car went from the last real fix
// of the first drive to the first real fix of the second. The straight line
// between the two is shared out by driving time: the car does not move while
// parked, so a parking trip is one point on it.

import { haversineMeters, unwrapLongitude } from "../coordinates.js";
import { activeGpsSpoofRepair, gpsSpoofStateVersion, type GpsSpoofRepair } from "../gps-spoof.js";
import { isTripClockSpoofed, isTripFullySpoofed, tripGpsSpoofInfo } from "../gps-spoof-trip.js";
import { isValidGpsFix } from "../parser.js";
import type { GpsRecord } from "../parsers/types.js";
import { candidateGroupingKey, tripAllCandidates, type Trip } from "../trips.js";
import { worldX, worldY } from "./world.js";

export interface WorldPoint {
    x: number;
    y: number;
}

/** What the links add to one trip, in world coordinates (see world.ts). */
export interface TripSpoofLink {
    /** Its route before the first real fix; a drive without any fix has only this one. */
    before: [from: WorldPoint, to: WorldPoint] | null;
    /** Its route after the last real fix. */
    after: [from: WorldPoint, to: WorldPoint] | null;
    /** Where a parking trip without any fix stood. */
    stop: WorldPoint | null;
}

/** Footage may pause this long between two trips of a link; after a longer
 *  pause the car may have been anywhere. */
const MAX_UNRECORDED_SEC = 10 * 60;
/** A link that needs a faster drive than this joins the wrong trips. */
const MAX_LINK_SPEED_MS = 70;
/** Max GPS drift between two drives that bracket a stationary spoofed parking stop with 0 s of spoofed driving. */
const MAX_STOP_DRIFT_METERS = 100;

interface CachedTripSnapshot {
    trip: Trip;
    records: Trip["records"];
    recordCount: number;
    startUtc: number;
    endUtc: number;
    gpsOffsetSec: number;
    isUnread: boolean;
}

const EMPTY_LINKS: ReadonlyMap<Trip, TripSpoofLink> = new Map();

const linksCache = new WeakMap<
    readonly Trip[],
    { repair: GpsSpoofRepair; stateVersion: number; snapshot: CachedTripSnapshot[]; links: Map<Trip, TripSpoofLink> }
>();

function matchesSnapshot(
    cached: readonly CachedTripSnapshot[],
    trips: readonly Trip[],
    isUnread?: (trip: Trip) => boolean,
): boolean {
    if (cached.length !== trips.length) return false;
    for (let i = 0; i < trips.length; i++) {
        const entry = cached[i]!;
        const trip = trips[i]!;
        if (
            entry.trip !== trip ||
            entry.records !== trip.records ||
            entry.recordCount !== (trip.records?.length ?? 0) ||
            entry.startUtc !== trip.startUtc ||
            entry.endUtc !== trip.endUtc ||
            entry.gpsOffsetSec !== (trip.gpsOffsetSec ?? 0) ||
            entry.isUnread !== Boolean(isUnread?.(trip))
        ) {
            return false;
        }
    }
    return true;
}

/** Links of every trip that has one; empty while the repair is off. Trips whose
 *  heavy embedded GPS is still unread (`isUnread`) are not bridged until read. */
export function spoofLinks(
    trips: readonly Trip[],
    isUnread?: (trip: Trip) => boolean,
): ReadonlyMap<Trip, TripSpoofLink> {
    const repair = activeGpsSpoofRepair();
    if (!repair) return EMPTY_LINKS;
    const stateVersion = gpsSpoofStateVersion();
    const cached = linksCache.get(trips);
    if (
        cached &&
        cached.repair === repair &&
        cached.stateVersion === stateVersion &&
        matchesSnapshot(cached.snapshot, trips, isUnread)
    ) {
        return cached.links;
    }
    const links = new Map<Trip, TripSpoofLink>();
    if (trips.some((trip) => tripGpsSpoofInfo(trip))) {
        for (const group of tripsByCamera(trips)) {
            group.sort(
                (a, b) =>
                    a.startUtc - b.startUtc ||
                    b.endUtc - a.endUtc ||
                    Number(b.records.some(isValidGpsFix)) - Number(a.records.some(isValidGpsFix)),
            );
            let end = -Infinity;
            for (let i = 0; i < group.length; i++) {
                const trip = group[i]!;
                // The way on starts at the end of a drive with a real fix, not at
                // a short parking clip or a GPS-less trip enclosing a real drive.
                if (trip.endUtc <= end) continue;
                const lastFix = trip.records.findLast(isValidGpsFix);
                if (!lastFix) continue;
                end = trip.endUtc;
                addLink(group, i, lastFix, links, isUnread);
            }
        }
    }
    const snapshot = trips.map((trip) => ({
        trip,
        records: trip.records,
        recordCount: trip.records?.length ?? 0,
        startUtc: trip.startUtc,
        endUtc: trip.endUtc,
        gpsOffsetSec: trip.gpsOffsetSec ?? 0,
        isUnread: Boolean(isUnread?.(trip)),
    }));
    linksCache.set(trips, { repair, stateVersion, snapshot, links });
    return links;
}

/**
 * Trips of each camera. Some formats keep the recording mode in the camera key
 * (Viofo names parking clips `_PF`), so parking recordings look like a camera of
 * their own. They join the driving recordings of the same source and format when
 * only one camera there has any; with more, nothing says which one was parked.
 */
function tripsByCamera(trips: readonly Trip[]): Trip[][] {
    const cameras = new Map<string, { format: string; trips: Trip[] }>();
    for (const trip of trips) {
        if (isTripClockSpoofed(trip)) continue;
        const candidate = tripAllCandidates(trip)[0];
        if (!candidate) continue;
        const key = candidateGroupingKey(candidate);
        const camera = cameras.get(key);
        if (camera) camera.trips.push(trip);
        else {
            const formatId = candidate.fingerprint.split("|", 1)[0]!;
            cameras.set(key, { format: JSON.stringify([candidate.sourceKey ?? null, formatId]), trips: [trip] });
        }
    }
    const all = [...cameras.values()];
    const isParkingOnly = (camera: { trips: Trip[] }) => camera.trips.every((trip) => trip.isParking);
    const driving = all.filter((camera) => !isParkingOnly(camera));
    const groups = new Map(driving.map((camera) => [camera, [...camera.trips]]));
    for (const parked of all.filter(isParkingOnly)) {
        const owners = driving.filter((camera) => camera.format === parked.format);
        if (owners.length === 1) groups.get(owners[0]!)!.push(...parked.trips);
    }
    return [...groups.values()];
}

/** Follows the recordings after `group[first]` to the next trip with a real fix and links the two. */
function addLink(
    group: readonly Trip[],
    first: number,
    lastFix: GpsRecord,
    links: Map<Trip, TripSpoofLink>,
    isUnread?: (trip: Trip) => boolean,
): void {
    const from = group[first]!;
    const between: Trip[] = [];
    let end = from.endUtc;
    for (let i = first + 1; i < group.length; i++) {
        const next = group[i]!;
        const firstFix = next.records.find(isValidGpsFix);
        if (firstFix) {
            // A short GPS-bearing clip completely enclosed inside `from` is not the next drive.
            if (next.endUtc <= from.endUtc) continue;
            // Always stop at the first subsequent trip with a real fix (never jump over
            // it even if a wide GPS-less trip in `between` extends past it). Validate
            // MAX_UNRECORDED_SEC strictly against the retained `spanned` trips so an
            // excluded enclosing trip cannot smuggle a wider unrecorded gap.
            const spanned = between.filter((trip) => trip.endUtc <= next.endUtc);
            let spannedEnd = from.endUtc;
            for (const trip of spanned) {
                if (trip.startUtc - spannedEnd > MAX_UNRECORDED_SEC) return;
                if (trip.endUtc > spannedEnd) spannedEnd = trip.endUtc;
            }
            if (next.startUtc - spannedEnd > MAX_UNRECORDED_SEC) return;
            linkTrips(from, lastFix, spanned, next, firstFix, links);
            return;
        }
        // A short GPS-less clip completely enclosed inside `from` adds no new time.
        if (next.endUtc <= from.endUtc) continue;
        if (next.startUtc - end > MAX_UNRECORDED_SEC) return;
        // Do not bridge across a trip whose heavy embedded GPS has not been read yet.
        if (isUnread?.(next)) return;
        between.push(next);
        if (next.endUtc > end) end = next.endUtc;
    }
}

function linkTrips(
    from: Trip,
    lastFix: GpsRecord,
    between: readonly Trip[],
    to: Trip,
    firstFix: GpsRecord,
    links: Map<Trip, TripSpoofLink>,
): void {
    // Any other missing route is an ordinary gap, which the map leaves open.
    const fromEndSpoofed = tripGpsSpoofInfo(from)?.spans.some((span) => span.kind === "end") === true;
    const toStartSpoofed = tripGpsSpoofInfo(to)?.spans.some((span) => span.kind === "start") === true;
    const isSpoofed = between.some(isTripFullySpoofed) || fromEndSpoofed || toStartSpoofed;
    if (!isSpoofed) return;
    const drivingSec = (trip: Trip, start: number, end: number) => (trip.isParking ? 0 : Math.max(0, end - start));
    // 1 Hz dashcams stamp their last fix 1 s before clip end (or first fix 1 s
    // after start); without an edge spoof span, <= 2 s is cadence, not driving.
    const edgeDrivingSec = (trip: Trip, start: number, end: number, isSpoofedEdge: boolean) => {
        const sec = drivingSec(trip, start, end);
        return !isSpoofedEdge && sec <= 2 ? 0 : sec;
    };
    // Advance a non-overlapping cursor across `[lastFix, firstFix]` so overlapping
    // GPS-less driving trips never double-count driving time in `totalSec`.
    const afterEnd = Math.min(from.endUtc, firstFix.unixSeconds);
    const afterSec = edgeDrivingSec(from, lastFix.unixSeconds, afterEnd, fromEndSpoofed);
    let cursor = Math.max(lastFix.unixSeconds, afterEnd);
    const betweenSec = between.map((trip) => {
        const segStart = Math.max(cursor, trip.startUtc);
        const segEnd = Math.min(firstFix.unixSeconds, trip.endUtc);
        if (!trip.isParking && segEnd > cursor) cursor = segEnd;
        return drivingSec(trip, segStart, segEnd);
    });
    const beforeStart = Math.max(cursor, to.startUtc);
    const beforeSec = edgeDrivingSec(to, beforeStart, firstFix.unixSeconds, toStartSpoofed);
    const totalSec = betweenSec.reduce((sum, seconds) => sum + seconds, afterSec + beforeSec);
    const meters = haversineMeters(lastFix.lat, lastFix.lon, firstFix.lat, firstFix.lon);
    const start = { x: worldX(lastFix.lon), y: worldY(lastFix.lat) };
    const finish = { x: worldX(unwrapLongitude(firstFix.lon, lastFix.lon)), y: worldY(firstFix.lat) };
    const linkOf = (trip: Trip): TripSpoofLink => {
        const link = links.get(trip) ?? { before: null, after: null, stop: null };
        links.set(trip, link);
        return link;
    };
    if (totalSec <= 0) {
        if (meters > MAX_STOP_DRIFT_METERS || !between.some((trip) => trip.isParking)) return;
        const stop = { x: (start.x + finish.x) / 2, y: (start.y + finish.y) / 2 };
        for (const trip of between) {
            if (trip.isParking) linkOf(trip).stop = stop;
        }
        return;
    }
    if (meters / totalSec > MAX_LINK_SPEED_MS) return;

    const pointAt = (seconds: number): WorldPoint => ({
        x: start.x + ((finish.x - start.x) * seconds) / totalSec,
        y: start.y + ((finish.y - start.y) * seconds) / totalSec,
    });
    let seconds = afterSec;
    if (afterSec > 0) linkOf(from).after = [start, pointAt(seconds)];
    between.forEach((trip, index) => {
        if (trip.isParking) {
            linkOf(trip).stop = pointAt(seconds);
            return;
        }
        const legSec = betweenSec[index]!;
        if (legSec <= 0) return;
        const legStart = pointAt(seconds);
        seconds += legSec;
        linkOf(trip).before = [legStart, pointAt(seconds)];
    });
    if (beforeSec > 0) linkOf(to).before = [pointAt(seconds), finish];
}
