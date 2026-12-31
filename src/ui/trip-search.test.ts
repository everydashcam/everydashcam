import { afterEach, describe, expect, it, vi } from "vitest";
import { NOW_MS, SPOOF_T0, clip, spoofSeconds } from "../__fixtures__/gps-spoof.js";
import { _resetForTests, markGpsSpoofCandidates, setGpsSpoofRepair, spoofCutoffUnix } from "../gps-spoof.js";
import { matchesTripSearch } from "../trip-filters.js";
import { groupTrips, type Trip } from "../trips.js";
import { tripSearchText } from "./trip-search.js";

/** A trip with one front clip; only the fields the search text reads. */
function trip(startUtc: number, cameraTzSec: number | null, fileName: string): Trip {
    const candidate = { file: { name: fileName } };
    return { startUtc, cameraTzSec, frames: [{ channels: { front: candidate } }] } as unknown as Trip;
}

describe("tripSearchText", () => {
    // 23:30 UTC on Oct 30 is already Oct 31 on a +2 h camera clock.
    const text = tripSearchText(trip(Date.UTC(2026, 9, 30, 23, 30) / 1000, 7200, "NO20261031-013000-000001F.MP4"), {
        name: "Lake house",
        note: "Roadworks by the bridge",
    });

    it("finds a trip by its camera-clock date written several ways", () => {
        for (const query of ["oct 31", "october 31", "saturday", "2026-10-31", "10/31/2026", "01:30"]) {
            expect(matchesTripSearch(text, query), query).toBe(true);
        }
        expect(matchesTripSearch(text, "oct 30")).toBe(false);
        expect(matchesTripSearch(text, "01")).toBe(true);
        expect(matchesTripSearch(text, "30")).toBe(true);
    });

    it("finds a trip by name, note and file name", () => {
        expect(matchesTripSearch(text, "lake bridge")).toBe(true);
        expect(matchesTripSearch(text, "no20261031")).toBe(true);
    });

    it("indexes the title and file name of a fake-dated spoofed trip, while keeping real-dated trips searchable by date", () => {
        setGpsSpoofRepair({ cutoffUnix: spoofCutoffUnix(NOW_MS), placements: new Map() });
        try {
            const fakeDated = clip({ name: "SPOOF_CLIP.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
            const realDated = clip({
                name: "2026_0915_100000_F.MP4",
                startUtc: Date.UTC(2026, 8, 15, 10, 0, 0) / 1000,
                seconds: spoofSeconds(SPOOF_T0),
            });
            markGpsSpoofCandidates([fakeDated, realDated], () => null);
            const [datedTrip, lostTrip] = groupTrips([realDated, fakeDated]);

            const lostText = tripSearchText(lostTrip!);
            expect(matchesTripSearch(lostText, "incorrect gps")).toBe(true);
            expect(matchesTripSearch(lostText, "spoof_clip")).toBe(true);
            expect(matchesTripSearch(lostText, "2028")).toBe(false);

            const datedText = tripSearchText(datedTrip!);
            expect(matchesTripSearch(datedText, "2026-09-15")).toBe(true);
            expect(matchesTripSearch(datedText, "sep 15")).toBe(true);
        } finally {
            _resetForTests();
        }
    });
});

describe("localized date search", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.resetModules();
    });

    it("finds Russian month names both as headings and as parts of dates", async () => {
        vi.stubGlobal("location", { pathname: "/ru/" });
        vi.resetModules();
        const { tripSearchText } = await import("./trip-search.js");
        const text = tripSearchText(trip(Date.UTC(2026, 9, 31, 18, 30) / 1000, 0, "clip.mp4"));
        for (const query of ["октябрь", "октябрь 31", "31 октября"]) {
            expect(matchesTripSearch(text, query), query).toBe(true);
        }
        expect(matchesTripSearch(text, "сентябрь")).toBe(false);
        expect(matchesTripSearch(text, "октябрь 30")).toBe(false);
    });

    it.each([
        ["de", "oktober"],
        ["ja", "10月"],
        ["zh", "10月"],
        ["ko", "10월"],
    ])("finds a day and month in %s without requiring date punctuation", async (lang, month) => {
        vi.stubGlobal("location", { pathname: `/${lang}/` });
        vi.resetModules();
        const { tripSearchText } = await import("./trip-search.js");
        const text = tripSearchText(trip(Date.UTC(2026, 9, 31, 18, 30) / 1000, 0, "clip.mp4"));
        expect(matchesTripSearch(text, `${month} 31`)).toBe(true);
        expect(matchesTripSearch(text, `${month} 30`)).toBe(false);
        expect(matchesTripSearch(text, `${month} 3`)).toBe(false);
    });
});
