import type { Trip } from "./trips.js";
import type { TripMetaAnnotation } from "./persist/types.js";
import { frameRecordingMode, tripAllCandidates } from "./trips.js";

export type TripFilterKind = "all" | "normal" | "parking";
export type TripToggleFilter = "event" | "manual" | "notes" | "favorites";

export interface TripFilters {
    kind: TripFilterKind;
    event: boolean;
    manual: boolean;
    notes: boolean;
    favorites: boolean;
    /** Free-text search; every word must appear in the trip's search text. */
    query: string;
    /**
     * The map of all trips is visible and leaves some routes outside its
     * frame: only trips whose route crosses the frame stay.
     */
    mapArea: boolean;
    /** A place is chosen on the map: only trips passing through it stay. */
    place: boolean;
}

/** What the map of all trips knows about one trip; all false without the map. */
export interface TripMapFacts {
    /** The trip has a real GPS route on the map. */
    hasTrack: boolean;
    /** The trip is drawn only via a bridged spoof-repair link (no real route for place passes). */
    hasMapLink?: boolean;
    /** The route (or bridged spoof link) crosses the map's current frame. */
    inMapArea: boolean;
    /** The route passes through the chosen place. */
    passesPlace: boolean;
}

export const NO_TRIP_MAP_FACTS: Readonly<TripMapFacts> = { hasTrack: false, inMapArea: false, passesPlace: false };

/** The list's own filters without the two the map of all trips sets: what the map itself draws. */
export function withoutTripMapFilters(filters: TripFilters): TripFilters {
    return { ...filters, mapArea: false, place: false };
}

export interface TripFilterFacts extends TripMapFacts {
    kind: Exclude<TripFilterKind, "all"> | null;
    event: boolean;
    manual: boolean;
    notes: boolean;
    favorites: boolean;
    /** Normalized text the search query is matched against (see normalizeSearchText). */
    searchText: string;
}

/**
 * Lower-cases and strips diacritics so "Café" matches "cafe" and "Ёлка" matches
 * "елка". Applied to both sides of a match, so stripped letters stay consistent.
 */
export function normalizeSearchText(text: string): string {
    return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/**
 * True when every word of `query` occurs in the already normalized
 * `searchText`, anywhere - so the tail of a file name finds its trip. The one
 * exception is a one- or two-digit number: it must match a complete component,
 * not a piece of a year or filename. A number on its own also finds date/time
 * components without spaces ("18:05", "31日"). In a phrase such as "oct 30",
 * keep word boundaries so the minutes of an October 31 trip cannot match it.
 */
export function matchesTripSearch(searchText: string, query: string): boolean {
    const words = normalizeSearchText(query).split(/\s+/).filter(Boolean);
    if (words.length === 1 && /^\d{1,2}$/.test(words[0]!)) {
        return searchText.split(/\D+/).includes(words[0]!);
    }
    let textWords: string[] | null = null;
    return words.every((word) => {
        if (!/^\d{1,2}$/.test(word)) return searchText.includes(word);
        textWords ??= searchText.split(/[\s|,]+/);
        return textWords.includes(word);
    });
}

/**
 * Filter facts for one trip. `searchText` is built by the UI, which owns the
 * locale-dependent date wording; callers without an active search pass "".
 * `mapFacts` come from the map of all trips.
 */
export function tripFilterFacts(
    trip: Trip,
    meta?: Pick<TripMetaAnnotation, "note" | "isFavorite"> | null,
    searchText = "",
    mapFacts: TripMapFacts = NO_TRIP_MAP_FACTS,
): TripFilterFacts {
    const candidates = tripAllCandidates(trip);
    return {
        // Only expose a trip type when the recordings establish it.
        kind: trip.isParking
            ? "parking"
            : trip.frames.some((f) => frameRecordingMode(f) === "normal")
              ? "normal"
              : null,
        event: candidates.some((c) => c.recordingMode === "event"),
        manual: candidates.some((c) => c.recordingMode === "manual"),
        notes: Boolean(meta?.note?.trim()),
        favorites: meta?.isFavorite === true,
        searchText,
        hasTrack: mapFacts.hasTrack,
        ...(mapFacts.hasMapLink ? { hasMapLink: true } : {}),
        inMapArea: mapFacts.inMapArea,
        passesPlace: mapFacts.passesPlace,
    };
}

export function matchesTripFilters(facts: TripFilterFacts, filters: TripFilters): boolean {
    return (
        (filters.kind === "all" || facts.kind === filters.kind) &&
        (!filters.notes || facts.notes) &&
        (!filters.favorites || facts.favorites) &&
        matchesTripSearch(facts.searchText, filters.query) &&
        ((!filters.event && !filters.manual) || (filters.event && facts.event) || (filters.manual && facts.manual)) &&
        (!filters.mapArea || facts.inMapArea) &&
        (!filters.place || facts.passesPlace)
    );
}

export function hasTripFilters(filters: TripFilters): boolean {
    return (
        filters.kind !== "all" ||
        filters.event ||
        filters.manual ||
        filters.notes ||
        filters.favorites ||
        filters.query.trim() !== "" ||
        filters.mapArea ||
        filters.place
    );
}
