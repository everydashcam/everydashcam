// "Read now" on the map of all trips. A GPS track that lives inside a video is
// read only when its trip opens; this reads those tracks for the trips the
// list shows, one trip at a time, through the loader a trip open uses. Each
// read can regroup the trips, so the queue holds recording keys, never trip
// indices. No DOM: the map's counter shows the progress.

import { createLogger } from "../log.js";
import { createSubscribers } from "../subscribers.js";
import { tripAllCandidates, type Trip } from "../trips.js";
import { isTripFullySpoofed } from "../gps-spoof-trip.js";
import { spoofLinks } from "../trip-map/spoof-links.js";
import { vendorFileKey } from "../vendor-file-key.js";
import { state } from "./state.js";
import { tripMapEntries } from "./trip-map-library.js";
import { tripMapScope } from "./trip-map-search.js";

const log = createLogger("trip-map-read");

/** Reads the pending GPS of one trip; "busy" while another read owns the storage. */
export type TripGpsReader = (
    tripIndex: number,
    signal: AbortSignal,
) => Promise<"ready" | "cancelled" | "failed" | "busy">;

/** Trips in the scope without a route, by why they have none. */
export interface UntrackedTrips {
    withoutGps: number;
    unread: number;
}

export interface TrackReadProgress {
    done: number;
    total: number;
}

interface ReadRun extends TrackReadProgress {
    controller: AbortController;
}

let run: ReadRun | null = null;
const listeners = createSubscribers<[]>("trip-map-read");
/**
 * Recordings a read from here finished with and left pending. Not every
 * failure reaches `state.failedEmbeddedGps`: a read error or a crashed
 * dispatch puts the file back as pending, for the trip's own retry.
 */
const triedKeys = new Set<string>();

/** Whether the recording's GPS track still waits inside the video for a read from here. */
function isUnread(key: string): boolean {
    // A failed read stays pending for a retry from the trip itself; reading
    // it again from here would only fail the same way.
    return state.pendingHeavyEmbeddedGps.has(key) && !state.failedEmbeddedGps.has(key) && !triedKeys.has(key);
}

/** Keys of the trip's recordings whose GPS track still waits inside the video. */
function unreadKeys(trip: Trip): string[] {
    return tripAllCandidates(trip)
        .map((candidate) => vendorFileKey(candidate))
        .filter(isUnread);
}

function isBeingRead(trip: Trip): boolean {
    return tripAllCandidates(trip).some((candidate) => state.inflightEmbeddedGps.has(vendorFileKey(candidate)));
}

function hasRoute(tripIndex: number): boolean {
    return Boolean(tripMapEntries()[tripIndex]?.track);
}

/** Whether any recording in `trip` still waits for (or is in) a heavy embedded GPS read. */
export function hasUnreadTripGps(trip: Trip): boolean {
    return unreadKeys(trip).length > 0 || isBeingRead(trip);
}

/** Splits the scope's trips without a route into those with an unread track and
 *  the rest. Trips with unread heavy embedded GPS stay readable even when their
 *  clock is spoofed (reading them may uncover real recovery fixes); settled
 *  spoofed trips without real fixes have their own map note (syncTripMapStatus)
 *  and trips placed between neighbours via spoofLinks already count as on-map. */
export function untrackedTrips(): UntrackedTrips {
    const counts: UntrackedTrips = { withoutGps: 0, unread: 0 };
    const links = spoofLinks(state.trips);
    for (const index of tripMapScope()) {
        const trip = state.trips[index];
        if (!trip || hasRoute(index) || links.has(trip)) continue;
        if (hasUnreadTripGps(trip)) counts.unread++;
        else if (!isTripFullySpoofed(trip)) counts.withoutGps++;
    }
    return counts;
}

/** How far the current reading got; null when nothing is being read. */
export function trackReadProgress(): TrackReadProgress | null {
    return run ? { done: run.done, total: run.total } : null;
}

/** Fires when a reading starts, advances or ends. */
export function subscribeTrackRead(listener: () => void): () => void {
    return listeners.subscribe(listener);
}

/**
 * Reads the unread tracks of the scope's trips in list order. A trip open or a
 * new folder stops the reading: the opened trip gets the storage, and the
 * trips left unread stay offered.
 */
export function startReadingTracks(readTrip: TripGpsReader): void {
    if (run) return;
    const queue: string[][] = [];
    for (const index of tripMapScope()) {
        const trip = state.trips[index];
        if (!trip || hasRoute(index)) continue;
        const keys = unreadKeys(trip);
        if (keys.length > 0) queue.push(keys);
    }
    if (queue.length === 0) return;
    const current: ReadRun = { controller: new AbortController(), done: 0, total: queue.length };
    run = current;
    listeners.emit();
    void readQueue(current, queue, readTrip)
        .catch((error: unknown) => log.error("track reading failed", error))
        .finally(() => {
            if (run === current) run = null;
            listeners.emit();
        });
}

/** Stops the reading; the trip being read goes back to unread. */
export function stopReadingTracks(): void {
    run?.controller.abort();
}

/**
 * Reads every trip that still holds an unread recording of each queued trip.
 * Since the queue was built, an earlier read may have merged a queued trip
 * into another one and read it along, and a new grouping interval may have
 * split one into several trips: those are read one after another and count
 * as one step of the progress.
 */
async function readQueue(current: ReadRun, queue: readonly string[][], readTrip: TripGpsReader): Promise<void> {
    for (const keys of queue) {
        const remaining = new Set(keys);
        for (;;) {
            if (current.controller.signal.aborted) return;
            for (const key of remaining) if (!isUnread(key)) remaining.delete(key);
            const tripIndex = state.trips.findIndex((trip) =>
                tripAllCandidates(trip).some((candidate) => remaining.has(vendorFileKey(candidate))),
            );
            if (tripIndex < 0) break;
            // Whatever the read's outcome, this trip's recordings are not
            // tried again in this run; every round drops at least one key,
            // so the walk ends even when a read leaves its files pending.
            const tripKeys = unreadKeys(state.trips[tripIndex]!);
            for (const candidate of tripAllCandidates(state.trips[tripIndex]!))
                remaining.delete(vendorFileKey(candidate));
            const result = await readTrip(tripIndex, current.controller.signal);
            if (result === "cancelled" || result === "busy") return;
            // A finished read that left files pending will not do better on
            // the next "Read now": they count as without GPS from here on,
            // and the rest still get read.
            for (const key of tripKeys) if (state.pendingHeavyEmbeddedGps.has(key)) triedKeys.add(key);
        }
        current.done++;
        listeners.emit();
    }
}

export function _resetForTests(): void {
    run?.controller.abort();
    run = null;
    triedKeys.clear();
    listeners.clear();
}
