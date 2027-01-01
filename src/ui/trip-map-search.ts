// What the map of all trips filters the trip list by: the chosen place with
// every trip's passes through it, and the routes crossing the map's frame.
// Owns `state.tripFilters.place` and `.mapArea`; the list asks it for each
// trip's facts and pass times. The list's text query and chips set the scope:
// only trips inside it are drawn, framed, counted and searched. No MapLibre
// and no DOM, so the list can use it while the map itself is hidden.

import { createSubscribers } from "../subscribers.js";
import { NO_TRIP_MAP_FACTS, type TripMapFacts } from "../trip-filters.js";
import {
    spoofLinkIntersectsArea,
    trackIntersectsArea,
    tripPassesThroughCircle,
    type PlaceCircle,
    type TripPass,
} from "../trip-map/queries.js";
import { spoofLinks, type TripSpoofLink } from "../trip-map/spoof-links.js";
import type { TripMapTrack } from "../trip-map/track-geometry.js";
import type { WorldBounds } from "../trip-map/world.js";
import { tripAllCandidates, type Trip } from "../trips.js";
import { vendorFileKey } from "../vendor-file-key.js";
import { state } from "./state.js";
import { subscribeTripMapLibrary, tripMapEntries } from "./trip-map-library.js";

let place: PlaceCircle | null = null;
/** Trip indices passing the list's own filters; null until the list first renders: every trip. */
let scope: readonly number[] | null = null;
let passesById = new Map<number, TripPass[]>();
/** The map's frame once the user has moved the map; null while it is hidden or follows the library. */
let frame: WorldBounds | null = null;
/** Track ids crossing the frame, or null while the frame cuts nothing. */
let areaIds: Set<number> | null = null;
/** Trips whose spoof-repair link crosses the frame (keyed by Trip identity so
 *  regroups never alias old positional indices), or null while the frame cuts nothing. */
let areaLinkTrips: Set<Trip> | null = null;
/** Snapshot of `state.trips` and `spoofLinks(state.trips)` that `areaLinkTrips`
 *  was computed against; checked lazily before reads so a regroup replacing
 *  `state.trips` with fresh `Trip` objects never renders a stale empty frame. */
let areaLinkSource: readonly Trip[] | null = null;
let areaLinkMap: ReadonlyMap<Trip, TripSpoofLink> | null = null;
let resultKey = "";
let isEmitQueued = false;
let isLibrarySubscribed = false;
// Tracks keep arriving while recordings are read, and every arrival inside the
// frame or through the place changes the list. The list rebuilds whole, so
// those changes reach it at most this often; the user's own changes at once.
const LIBRARY_EMIT_INTERVAL_MS = 500;
let libraryEmitTimer: ReturnType<typeof setTimeout> | null = null;
let lastEmitAt = -Infinity;
const listeners = createSubscribers<[]>("trip-map-search");
const scopeListeners = createSubscribers<[]>("trip-map-scope");

/** Whether a recording's heavy embedded GPS still waits for a trip-map read. */
export function isUnreadTripMapKey(key: string): boolean {
    return (
        state.pendingHeavyEmbeddedGps.has(key) &&
        !state.failedEmbeddedGps.has(key) &&
        !state.tripMapReadTriedKeys.has(key)
    );
}

/** Whether any recording in `trip` still waits for (or is in) a heavy embedded GPS read. */
export function hasUnreadTripGps(trip: Trip): boolean {
    return tripAllCandidates(trip).some((candidate) => {
        const key = vendorFileKey(candidate);
        return isUnreadTripMapKey(key) || state.inflightEmbeddedGps.has(key);
    });
}

/** Spoof-repair links for the trip map, excluding trips whose heavy GPS is still unread. */
export function tripMapSpoofLinks(): ReadonlyMap<Trip, TripSpoofLink> {
    return spoofLinks(state.trips, hasUnreadTripGps);
}

/** Trip indices in the scope, in `state.trips` order. */
export function tripMapScope(): readonly number[] {
    return scope ?? state.trips.map((_, index) => index);
}

/** Distinct simplified tracks of the trips in the scope, by track id. */
export function tripMapTracksInScope(): Map<number, TripMapTrack> {
    const entries = tripMapEntries();
    const tracks = new Map<number, TripMapTrack>();
    for (const index of tripMapScope()) {
        const entry = entries[index];
        if (entry?.track) tracks.set(entry.id, entry.track);
    }
    return tracks;
}

/** Distinct simplified tracks of every trip, in or out of the scope. */
function allTracks(): Map<number, TripMapTrack> {
    const tracks = new Map<number, TripMapTrack>();
    for (const entry of tripMapEntries()) if (entry?.track) tracks.set(entry.id, entry.track);
    return tracks;
}

/**
 * Passes and frame membership cover every trip, not only the scope: the
 * list's chips count what each of them would show under the place and the
 * frame. Drawing, framing and the counts on the map stay within the scope.
 */
function recompute(): void {
    const tracks = allTracks();
    passesById = new Map();
    if (place) {
        for (const [id, track] of tracks) {
            const passes = tripPassesThroughCircle(track, place);
            if (passes.length > 0) passesById.set(id, passes);
        }
    }
    areaIds = null;
    areaLinkTrips = null;
    areaLinkSource = state.trips;
    areaLinkMap = null;
    if (frame) {
        const inside = new Set<number>();
        for (const [id, track] of tracks) if (trackIntersectsArea(track, frame)) inside.add(id);
        const links = tripMapSpoofLinks();
        areaLinkMap = links;
        const insideLinks = new Set<Trip>();
        for (const [trip, link] of links) {
            if (spoofLinkIntersectsArea(link, frame)) insideLinks.add(trip);
        }
        // The area filter only exists while it hides a listed route or bridged
        // spoof link: with every one in frame the list stays whole.
        const entries = tripMapEntries();
        for (const index of tripMapScope()) {
            const entry = entries[index];
            const trip = state.trips[index];
            const hasTrack = Boolean(entry?.track);
            const hasLink = trip !== undefined && links.has(trip);
            if (!hasTrack && !hasLink) continue;
            const inArea = (hasTrack && inside.has(entry!.id)) || (hasLink && insideLinks.has(trip));
            if (!inArea) {
                areaIds = inside;
                areaLinkTrips = insideLinks;
                break;
            }
        }
    }
}

/**
 * Recomputes and tells listeners when the list's membership or pass times
 * changed. The facts are current at once either way: a list render for any
 * other reason reads them.
 */
function update(isFromLibrary = false): void {
    if (!isLibrarySubscribed) {
        isLibrarySubscribed = true;
        subscribeTripMapLibrary(() => {
            if (place || frame) update(true);
        });
    }
    recompute();
    state.tripFilters.place = place !== null;
    state.tripFilters.mapArea = areaIds !== null;
    const entries = tripMapEntries();
    const passKey = place
        ? entries.flatMap((entry, index) => {
              const passes = entry ? passesById.get(entry.id) : undefined;
              return passes ? [`${index}:${entry!.id}:${passes.map((pass) => pass.unixSeconds).join(",")}`] : [];
          })
        : [];
    const areaKey = areaIds
        ? entries.flatMap((entry, index) => (entry && areaIds!.has(entry.id) ? [`${index}:${entry.id}`] : []))
        : [];
    const areaLinks = areaIds ? tripMapSpoofLinks() : null;
    const linkKey =
        areaLinkTrips && areaLinks
            ? state.trips
                  .flatMap((trip, index) =>
                      areaLinks.has(trip) ? [`${index}:${areaLinkTrips!.has(trip) ? 1 : 0}`] : [],
                  )
                  .join(",")
            : "-";
    const key = `${place ? passKey.join(";") : "-"}|${areaIds ? areaKey.join(",") : "-"}|${linkKey}`;
    const isChanged = key !== resultKey;
    resultKey = key;
    // A deferred library emit means `resultKey` already moved ahead of listeners;
    // an explicit non-library update must flush it immediately rather than skipping.
    const hasPendingLibraryEmit = !isFromLibrary && libraryEmitTimer !== null;
    if ((!isChanged && !hasPendingLibraryEmit) || isEmitQueued) return;
    if (!isFromLibrary) {
        if (libraryEmitTimer !== null) clearTimeout(libraryEmitTimer);
        libraryEmitTimer = null;
        queueEmit();
        return;
    }
    if (libraryEmitTimer !== null) return;
    const wait = lastEmitAt + LIBRARY_EMIT_INTERVAL_MS - performance.now();
    if (wait <= 0) {
        queueEmit();
        return;
    }
    libraryEmitTimer = setTimeout(() => {
        libraryEmitTimer = null;
        queueEmit();
    }, wait);
}

function queueEmit(): void {
    // Updates arrive from inside list renders (the map hides when a trip
    // opens); a listener that renders the list must not run inside one.
    isEmitQueued = true;
    queueMicrotask(() => {
        isEmitQueued = false;
        lastEmitAt = performance.now();
        listeners.emit();
    });
}

export function tripMapPlace(): PlaceCircle | null {
    return place;
}

/** Chooses (or with null, clears) the place the list is filtered by. */
export function setTripMapPlace(next: PlaceCircle | null): void {
    place = next;
    update();
}

/**
 * The trips the list's text query and chips keep, by index in `state.trips`.
 * The list sets it on every render; an unchanged scope costs nothing.
 */
export function setTripMapScope(tripIndices: readonly number[]): void {
    if (scope && scope.length === tripIndices.length && scope.every((index, at) => index === tripIndices[at])) return;
    scope = [...tripIndices];
    update();
    // The map only redraws; nothing here renders the list, so no microtask.
    scopeListeners.emit();
}

/** Fires when the scope changes: the map draws, frames and counts another set of trips. */
export function subscribeTripMapScope(listener: () => void): () => void {
    return scopeListeners.subscribe(listener);
}

/** The map's visible frame in world coordinates; null when the frame must not filter the list. */
export function setTripMapFrame(next: WorldBounds | null): void {
    frame = next;
    update();
}

/** Re-evaluates area/place membership when derived geometry (such as spoof-repair
 *  links) changes without changing the underlying GPS tracks or scope indices. */
export function refreshTripMapSearch(): void {
    if (place || frame) update();
}

/** Fires when the trips matching the place or the frame, or their pass times, change. */
export function subscribeTripMapSearch(listener: () => void): () => void {
    return listeners.subscribe(listener);
}

function ensureFreshAreaLinks(): void {
    if (frame === null) return;
    const links = tripMapSpoofLinks();
    if (areaLinkSource === state.trips && areaLinkMap === links) return;
    areaLinkSource = state.trips;
    areaLinkMap = links;
    // Refresh only spoof-link membership here (never rebuild `areaIds` against
    // pre-regroup `tripMapEntries()` / `tripMapScope()`); `refreshTripMapSearch()`
    // runs the full recompute once `syncTripMap()` updates the library.
    if (areaIds === null) {
        areaLinkTrips = null;
        return;
    }
    const insideLinks = new Set<Trip>();
    for (const [trip, link] of links) {
        if (spoofLinkIntersectsArea(link, frame)) insideLinks.add(trip);
    }
    areaLinkTrips = insideLinks;
}

/** Facts of the trip at `tripIndex` in `state.trips`, for the list filters. */
export function tripMapFactsFor(tripIndex: number): TripMapFacts {
    ensureFreshAreaLinks();
    const entry = tripMapEntries()[tripIndex];
    const trip = state.trips[tripIndex];
    const hasTrack = Boolean(entry?.track);
    const hasLink = trip !== undefined && tripMapSpoofLinks().has(trip);
    if (!hasTrack && !hasLink) return NO_TRIP_MAP_FACTS;
    const inTrackArea = hasTrack && (areaIds === null || areaIds.has(entry!.id));
    const inLinkArea = hasLink && (areaLinkTrips === null || areaLinkTrips.has(trip));
    return {
        hasTrack,
        hasMapLink: !hasTrack && hasLink,
        inMapArea: inTrackArea || inLinkArea,
        passesPlace: hasTrack ? passesById.has(entry!.id) : false,
    };
}

/** The trip's passes through the chosen place in time order; empty without a place. */
export function tripMapPassesFor(tripIndex: number): readonly TripPass[] {
    const entry = tripMapEntries()[tripIndex];
    return (entry && passesById.get(entry.id)) ?? [];
}

/** How many trips in the scope cross the map's frame while the frame filters the list; null otherwise. */
export function tripMapAreaCount(): number | null {
    ensureFreshAreaLinks();
    if (!areaIds) return null;
    const entries = tripMapEntries();
    const links = tripMapSpoofLinks();
    let count = 0;
    for (const index of tripMapScope()) {
        const entry = entries[index];
        const trip = state.trips[index];
        const inTrack = Boolean(entry?.track) && areaIds.has(entry!.id);
        const inLink = trip !== undefined && links.has(trip) && Boolean(areaLinkTrips?.has(trip));
        if (inTrack || inLink) count++;
    }
    return count;
}

/** Track ids passing through the chosen place. */
export function tripMapPlaceIds(): ReadonlySet<number> {
    return new Set(passesById.keys());
}

/** How many trips in the scope pass within the circle, for the pointer probe. */
export function countTripsThrough(circle: PlaceCircle): number {
    let count = 0;
    for (const track of tripMapTracksInScope().values()) if (tripPassesThroughCircle(track, circle).length > 0) count++;
    return count;
}

export function _resetForTests(): void {
    place = null;
    scope = null;
    passesById = new Map();
    frame = null;
    state.tripMapReadTriedKeys.clear();
    areaIds = null;
    areaLinkTrips = null;
    areaLinkSource = null;
    areaLinkMap = null;
    resultKey = "";
    isEmitQueued = false;
    if (libraryEmitTimer !== null) clearTimeout(libraryEmitTimer);
    libraryEmitTimer = null;
    lastEmitAt = -Infinity;
    listeners.clear();
    scopeListeners.clear();
}
