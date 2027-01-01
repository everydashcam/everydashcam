// What the map of all trips filters the list by: the place with every trip's
// passes, and the routes in the map's frame. The list's chips need both facts
// for every trip, while the map's own counts stay within the listed scope.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NOW_MS, REAL_T0, SPOOF_T0, clip, realPosition, realSeconds, spoofSeconds } from "../__fixtures__/gps-spoof.js";
import {
    _resetForTests as resetGpsSpoof,
    markGpsSpoofCandidates,
    setGpsSpoofRepair,
    spoofCutoffUnix,
} from "../gps-spoof.js";
import { driveThrough, latForNorth, lonForEast, START_SEC, type LocalFix } from "../trip-map/__fixtures__/tracks.js";
import { buildTripMapTrack } from "../trip-map/track-geometry.js";
import type { PackedTripTrack } from "../trip-map/track-input.js";
import { worldX, worldY, type WorldBounds } from "../trip-map/world.js";
import type { GpsRecord } from "../parsers/types.js";
import { groupTrips, type Trip } from "../trips.js";
import { vendorFileKey } from "../vendor-file-key.js";

// The worker is a browser API; the same simplification runs here in-process.
vi.mock("./trip-map-worker-client.js", () => ({
    requestTripMapTrack: async (_id: number, packed: PackedTripTrack) => buildTripMapTrack(packed),
    releaseTripMapTracks: () => {},
    setTripMapWorkerCrashHandler: () => {},
}));

import { state } from "./state.js";
import { syncTripMapLibrary } from "./trip-map-library.js";
import {
    _resetForTests,
    countTripsThrough,
    refreshTripMapSearch,
    setTripMapFrame,
    setTripMapPlace,
    setTripMapScope,
    subscribeTripMapSearch,
    tripMapAreaCount,
    tripMapFactsFor,
    tripMapPassesFor,
} from "./trip-map-search.js";

function buildTrip(name: string, fixes: readonly LocalFix[]): Trip {
    const records = fixes.map(
        (fix) =>
            ({
                unixSeconds: fix.unixSeconds,
                active: true,
                lat: latForNorth(fix.northM),
                lon: lonForEast(fix.eastM),
                bearingDeg: 0,
                speedMs: 12,
            }) as GpsRecord,
    );
    const candidate = {
        file: new File([name], name, { lastModified: 1 }),
        relativePath: name,
        fingerprint: "test-camera",
    };
    return { records, frames: [{ channels: { front: candidate } }] } as unknown as Trip;
}

function circleAt(eastM: number, northM: number, radiusMeters = 20) {
    return { x: worldX(lonForEast(eastM)), y: worldY(latForNorth(northM)), radiusMeters };
}

function areaAround(eastM: number, northM: number, halfSizeM: number): WorldBounds {
    const min = { x: worldX(lonForEast(eastM - halfSizeM)), y: worldY(latForNorth(northM + halfSizeM)) };
    const max = { x: worldX(lonForEast(eastM + halfSizeM)), y: worldY(latForNorth(northM - halfSizeM)) };
    return { minX: min.x, minY: min.y, maxX: max.x, maxY: max.y };
}

/** Three trips: two along the same road east, one far north, plus one without GPS. */
async function loadLibrary(): Promise<void> {
    state.trips = [
        buildTrip(
            "east-1.mp4",
            driveThrough([
                [0, 0],
                [1000, 0],
            ]),
        ),
        buildTrip(
            "north.mp4",
            driveThrough([
                [0, 5000],
                [1000, 5000],
            ]),
        ),
        buildTrip(
            "east-2.mp4",
            driveThrough(
                [
                    [1000, 0],
                    [0, 0],
                ],
                { startSec: START_SEC + 3600 },
            ),
        ),
        buildTrip("no-gps.mp4", []),
    ];
    syncTripMapLibrary(state.trips);
    // Track requests resolve on the microtask queue.
    for (let i = 0; i < 5; i++) await Promise.resolve();
}

async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("trip map search", () => {
    beforeEach(async () => {
        _resetForTests();
        resetGpsSpoof();
        state.tripFilters.place = false;
        state.tripFilters.mapArea = false;
        await loadLibrary();
    });

    afterEach(() => resetGpsSpoof());

    it("finds the trips through a place with their pass times", async () => {
        let notifications = 0;
        subscribeTripMapSearch(() => notifications++);

        setTripMapPlace(circleAt(500, 0));
        await settle();

        expect(state.tripFilters.place).toBe(true);
        expect([0, 1, 2, 3].map((index) => tripMapFactsFor(index).passesPlace)).toEqual([true, false, true, false]);
        expect(tripMapPassesFor(0)[0]!.unixSeconds).toBeCloseTo(START_SEC + 41.5, 0);
        expect(tripMapPassesFor(2)[0]!.unixSeconds).toBeCloseTo(START_SEC + 3600 + 41.5, 0);
        expect(tripMapFactsFor(3).hasTrack, "a trip without GPS has no track").toBe(false);
        expect(notifications).toBe(1);

        setTripMapPlace(null);
        await settle();
        expect(state.tripFilters.place).toBe(false);
        expect(tripMapPassesFor(0)).toEqual([]);
    });

    it("keeps place facts for trips outside the list's scope while counting only the scope", () => {
        setTripMapScope([0, 1, 3]);
        const place = circleAt(500, 0);
        setTripMapPlace(place);

        expect(tripMapFactsFor(2).passesPlace, "the chips count unlisted trips too").toBe(true);
        expect(countTripsThrough(place), "the probe counts listed trips only").toBe(1);
    });

    it("filters by the frame only while it hides a listed route", () => {
        setTripMapFrame(areaAround(500, 0, 2000));

        expect(state.tripFilters.mapArea).toBe(true);
        expect([0, 1, 2].map((index) => tripMapFactsFor(index).inMapArea)).toEqual([true, false, true]);
        expect(tripMapAreaCount()).toBe(2);

        // The only route outside the frame is not listed: the list stays whole.
        setTripMapScope([0, 2, 3]);
        expect(state.tripFilters.mapArea).toBe(false);
        expect(tripMapAreaCount()).toBeNull();

        setTripMapScope([0, 1, 2, 3]);
        setTripMapFrame(areaAround(500, 2500, 4000));
        expect(state.tripFilters.mapArea, "every route in frame").toBe(false);

        setTripMapFrame(null);
        expect(state.tripFilters.mapArea).toBe(false);
    });

    it("includes spoof-link-only trips in map-area filtering without claiming place passes", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: REAL_T0, seconds: realSeconds(REAL_T0, 60) });
        const spoofDrive = clip({ name: "S1.MP4", startUtc: REAL_T0 + 60, seconds: spoofSeconds(SPOOF_T0) });
        const parked = clip({ name: "P1.MP4", startUtc: REAL_T0 + 120, seconds: spoofSeconds(SPOOF_T0 + 60) });
        parked.recordingMode = "parking";
        const b1 = clip({ name: "B1.MP4", startUtc: REAL_T0 + 180, seconds: realSeconds(REAL_T0 + 180, 60) });
        for (const c of [a1, spoofDrive, b1]) c.recordingMode = "normal";
        setGpsSpoofRepair({ cutoffUnix: spoofCutoffUnix(NOW_MS), placements: new Map() });
        markGpsSpoofCandidates([a1, spoofDrive, parked, b1], (c) => new Date(c.startUtc * 1000));
        const farDrive = buildTrip(
            "far.mp4",
            driveThrough([
                [0, 50000],
                [1000, 50000],
            ]),
        );
        state.trips = [...groupTrips([a1, spoofDrive, parked, b1]), farDrive];
        expect(state.trips).toHaveLength(4);
        syncTripMapLibrary(state.trips);
        await settle();

        // Viewport covers the spoof-linked drives and parking stop, excluding farDrive.
        const mid = realPosition(REAL_T0 + 120);
        const pad = 0.05;
        setTripMapFrame({
            minX: worldX(mid.lon - pad),
            maxX: worldX(mid.lon + pad),
            minY: worldY(mid.lat + pad),
            maxY: worldY(mid.lat - pad),
        });
        expect(state.tripFilters.mapArea).toBe(true);
        const parkedFacts = tripMapFactsFor(1);
        expect(parkedFacts.hasTrack, "bridged spoof stop has no real GPS track for place passes").toBe(false);
        expect(parkedFacts.hasMapLink, "bridged spoof stop is drawn via a spoof link").toBe(true);
        expect(parkedFacts.inMapArea, "bridged spoof stop inside viewport stays listed").toBe(true);
        expect(parkedFacts.passesPlace, "straight-line spoof link never claims road passes").toBe(false);
        expect(tripMapAreaCount()).toBe(3);

        // Panning to farDrive hides the spoof stop cleanly instead of reporting it as untracked.
        setTripMapFrame(areaAround(500, 50000, 2000));
        expect(tripMapFactsFor(1).inMapArea).toBe(false);
        expect(tripMapAreaCount()).toBe(1);

        // A regroup allocating fresh Trip instances at the same indices must keep
        // spoof-linked trips visible in the viewport immediately without a stale frame.
        setTripMapFrame({
            minX: worldX(mid.lon - pad),
            maxX: worldX(mid.lon + pad),
            minY: worldY(mid.lat + pad),
            maxY: worldY(mid.lat - pad),
        });
        expect(tripMapAreaCount()).toBe(3);
        state.trips = [...groupTrips([a1, spoofDrive, parked, b1]), farDrive];
        expect(tripMapFactsFor(1).inMapArea, "fresh regrouped Trip keeps mapArea membership immediately").toBe(true);
        expect(tripMapAreaCount()).toBe(3);

        // Turning spoof repair off removes the link; refreshTripMapSearch updates area state
        // even when tripMapEntries() and scope indices stay unchanged.
        setGpsSpoofRepair(null);
        refreshTripMapSearch();
        expect(Boolean(tripMapFactsFor(1).hasMapLink)).toBe(false);
        expect(tripMapFactsFor(1).inMapArea).toBe(false);
        expect(tripMapAreaCount()).toBe(2);

        // An unread heavy-GPS trip bracketed by spoofed neighbours stays unlinked until read.
        setGpsSpoofRepair({ cutoffUnix: spoofCutoffUnix(NOW_MS), placements: new Map() });
        markGpsSpoofCandidates([a1, spoofDrive, parked, b1], (c) => new Date(c.startUtc * 1000));
        state.trips = [...groupTrips([a1, spoofDrive, parked, b1]), farDrive];
        syncTripMapLibrary(state.trips);
        await settle();
        const parkedKey = vendorFileKey(parked);
        state.pendingHeavyEmbeddedGps.set(parkedKey, { candidate: parked, parserId: "viofo" } as never);
        try {
            refreshTripMapSearch();
            expect(Boolean(tripMapFactsFor(1).hasMapLink), "unread trip does not claim a spoof bridge").toBe(false);
            expect(tripMapFactsFor(1).inMapArea).toBe(false);
            expect(tripMapAreaCount()).toBe(2);
        } finally {
            state.pendingHeavyEmbeddedGps.delete(parkedKey);
        }
        refreshTripMapSearch();
        expect(tripMapFactsFor(1).hasMapLink, "settled trip gains its spoof bridge once read").toBe(true);
        expect(tripMapAreaCount()).toBe(3);

        // When the viewport is panned away (showing only farDrive), an out-of-frame trip
        // transitioning from unread -> settled must still emit so sidebar untracked counts update.
        setTripMapFrame(areaAround(500, 50000, 2000));
        state.pendingHeavyEmbeddedGps.set(parkedKey, { candidate: parked, parserId: "viofo" } as never);
        refreshTripMapSearch();
        await settle();
        expect(Boolean(tripMapFactsFor(1).hasMapLink)).toBe(false);
        let outOfFrameEmits = 0;
        const unsubOutOfFrame = subscribeTripMapSearch(() => {
            outOfFrameEmits += 1;
        });
        try {
            state.tripMapReadTriedKeys.add(parkedKey);
            refreshTripMapSearch();
            await settle();
            expect(tripMapFactsFor(1).hasMapLink).toBe(true);
            expect(tripMapFactsFor(1).inMapArea).toBe(false);
            expect(outOfFrameEmits).toBe(1);
        } finally {
            unsubOutOfFrame();
            state.pendingHeavyEmbeddedGps.delete(parkedKey);
            state.tripMapReadTriedKeys.delete(parkedKey);
        }
    });

    it("emits a search update when a regroup reorders trips without changing cached track IDs", async () => {
        const east = buildTrip(
            "east-reorder.mp4",
            driveThrough([
                [0, 0],
                [1000, 0],
            ]),
        );
        const west = buildTrip(
            "west-reorder.mp4",
            driveThrough([
                [500, 50000],
                [1500, 50000],
            ]),
        );
        state.trips = [east, west];
        syncTripMapLibrary(state.trips);
        await settle();

        setTripMapFrame(areaAround(0, 0, 2000));
        await settle();
        expect(tripMapFactsFor(0).inMapArea).toBe(true);
        expect(tripMapFactsFor(1).inMapArea).toBe(false);

        const notifications: number[] = [];
        const unsubscribe = subscribeTripMapSearch(() => {
            notifications.push(tripMapFactsFor(0).inMapArea ? 0 : 1);
        });
        try {
            // Reorder the exact same Trip objects (preserving cached TripMapEntry IDs).
            state.trips = [west, east];
            syncTripMapLibrary(state.trips);
            refreshTripMapSearch();
            await settle();
            expect(tripMapFactsFor(0).inMapArea).toBe(false);
            expect(tripMapFactsFor(1).inMapArea).toBe(true);
            expect(notifications).toEqual([1]);

            // Same reorder check with an active place filter.
            setTripMapFrame(null);
            setTripMapPlace(circleAt(500, 0, 50));
            await settle();
            expect(tripMapFactsFor(0).passesPlace).toBe(false);
            expect(tripMapFactsFor(1).passesPlace).toBe(true);
            const placeNotifications: number[] = [];
            const unsubPlace = subscribeTripMapSearch(() => {
                placeNotifications.push(tripMapFactsFor(0).passesPlace ? 0 : 1);
            });
            try {
                state.trips = [east, west];
                syncTripMapLibrary(state.trips);
                refreshTripMapSearch();
                await settle();
                expect(tripMapFactsFor(0).passesPlace).toBe(true);
                expect(tripMapFactsFor(1).passesPlace).toBe(false);
                expect(placeNotifications).toEqual([0]);
            } finally {
                unsubPlace();
            }
        } finally {
            unsubscribe();
        }
    });
});
