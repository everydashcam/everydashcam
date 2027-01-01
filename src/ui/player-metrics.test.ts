import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NOW_MS, REAL_T0, SPOOF_T0, clip, realSeconds, reportedTime, spoofSeconds } from "../__fixtures__/gps-spoof.js";
import { setClockCorrectionMin } from "../clock-correction-pref.js";
import {
    _resetForTests as resetGpsSpoof,
    markGpsSpoofCandidates,
    placeGpsSpoofCandidates,
    setGpsSpoofRepair,
    spoofCutoffUnix,
} from "../gps-spoof.js";
import { groupTrips } from "../trips.js";
import { setUnits } from "../units-pref.js";
import { vendorFileKey } from "../vendor-file-key.js";

interface FakeEl {
    hidden: boolean;
    textContent: string;
    title: string;
    classes: Set<string>;
    classList: { toggle(name: string, force?: boolean): boolean };
    removeAttribute(name: string): void;
}

function makeEl(): FakeEl {
    const classes = new Set<string>();
    return {
        hidden: false,
        textContent: "",
        title: "",
        classes,
        classList: {
            toggle(name, force) {
                const next = force ?? !classes.has(name);
                if (next) classes.add(name);
                else classes.delete(name);
                return next;
            },
        },
        removeAttribute(name) {
            if (name === "title") this.title = "";
        },
    };
}

const mocks = vi.hoisted(() => ({
    metrics: null as Record<string, FakeEl> | null,
}));

vi.mock("../i18n/index.js", () => ({
    t: (key: string) => (key === "player.metrics.placeholder" ? "—" : key),
    getDateLocale: () => "en-US",
}));
vi.mock("./dom.js", () => ({
    dom: new Proxy(
        {},
        {
            get(_target, prop) {
                if (prop === "metrics") return mocks.metrics;
                return undefined;
            },
        },
    ),
}));
vi.mock("./gps-sync-controls.js", () => ({ syncGpsSyncLaunchers: vi.fn() }));

import { refreshMetricsFromActiveFrame, resyncMetricsForTrip } from "./player-metrics.js";
import { state } from "./state.js";

const CUTOFF = spoofCutoffUnix(NOW_MS);

describe("player metrics inside spoofed stretches", () => {
    beforeEach(() => {
        mocks.metrics = {
            readout: makeEl(),
            fixLabel: makeEl(),
            speed: makeEl(),
            unit: makeEl(),
            speedToggle: makeEl(),
            coords: makeEl(),
            time: makeEl(),
            distance: makeEl(),
            distanceUnit: makeEl(),
            file: makeEl(),
            barSpeed: makeEl(),
            barUnit: makeEl(),
            barSpeedToggle: makeEl(),
        };
        resetGpsSpoof();
        setUnits("metric");
        setClockCorrectionMin(0);
        state.trips = [];
        state.active = null;
        resyncMetricsForTrip();
    });

    afterEach(() => {
        resetGpsSpoof();
        setUnits("metric");
        setClockCorrectionMin(0);
        state.trips = [];
        state.active = null;
    });

    it("transitions cleanly between real fixes and a middle spoofed span, respecting units and clock correction", () => {
        const a1 = clip({ name: "A1.MP4", startUtc: REAL_T0, seconds: realSeconds(REAL_T0) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const b1 = clip({ name: "B1.MP4", startUtc: REAL_T0 + 120, seconds: realSeconds(REAL_T0 + 120) });
        setGpsSpoofRepair({
            cutoffUnix: CUTOFF,
            placements: new Map([
                [vendorFileKey(s1), { anchorKey: vendorFileKey(a1), anchorEdge: "end", offsetSec: 0 }],
            ]),
        });
        markGpsSpoofCandidates([a1, s1, b1], reportedTime);
        placeGpsSpoofCandidates([a1, s1, b1]);
        const [trip] = groupTrips([a1, s1, b1]);
        trip!.cameraTzSec = 0;
        state.trips = [trip!];
        state.active = { trip: 0, frame: 0 };
        resyncMetricsForTrip();

        // Real GPS fix at 30 s.
        refreshMetricsFromActiveFrame(30);
        expect(mocks.metrics!.readout!.classes.has("is-gps-estimate")).toBe(false);
        expect(mocks.metrics!.readout!.classes.has("is-nofix")).toBe(false);
        expect(mocks.metrics!.fixLabel!.textContent).toBe("readout.gps.ok");
        expect(mocks.metrics!.coords!.textContent).not.toBe("—");
        const realTime = mocks.metrics!.time!.textContent;
        expect(realTime.startsWith("≈")).toBe(false);

        // Middle spoofed span at 90 s: estimated average speed, ≈ clock, blank coords/distance.
        state.active = { trip: 0, frame: 1 };
        refreshMetricsFromActiveFrame(90);
        expect(mocks.metrics!.readout!.classes.has("is-gps-estimate")).toBe(true);
        expect(mocks.metrics!.barSpeedToggle!.classes.has("is-gps-estimate")).toBe(true);
        expect(mocks.metrics!.readout!.classes.has("is-nofix")).toBe(false);
        expect(mocks.metrics!.fixLabel!.textContent).toBe("readout.gps.spoofed");
        expect(mocks.metrics!.coords!.textContent).toBe("—");
        expect(mocks.metrics!.distance!.textContent).toBe("—");
        expect(mocks.metrics!.time!.textContent.startsWith("≈")).toBe(true);
        const kmhSpeed = mocks.metrics!.speed!.textContent;
        expect(kmhSpeed).toContain("≈");
        expect(mocks.metrics!.unit!.textContent).toBe("units.kmh");

        // Changing units inside the span updates speed and unit immediately.
        setUnits("imperial");
        refreshMetricsFromActiveFrame(90);
        expect(mocks.metrics!.unit!.textContent).toBe("units.mph");
        expect(mocks.metrics!.speed!.textContent).not.toBe(kmhSpeed);

        // Changing clock correction inside the span shifts the ≈ clock.
        const beforeShift = mocks.metrics!.time!.textContent;
        setClockCorrectionMin(60);
        refreshMetricsFromActiveFrame(90);
        expect(mocks.metrics!.time!.textContent).not.toBe(beforeShift);

        // Returning to the exact same real fix repaints real metrics and clears is-gps-estimate.
        setClockCorrectionMin(0);
        state.active = { trip: 0, frame: 0 };
        refreshMetricsFromActiveFrame(30);
        expect(mocks.metrics!.readout!.classes.has("is-gps-estimate")).toBe(false);
        expect(mocks.metrics!.fixLabel!.textContent).toBe("readout.gps.ok");
        expect(mocks.metrics!.time!.textContent).toBe(realTime);
        expect(mocks.metrics!.coords!.textContent).not.toBe("—");
    });

    it("leaves speed blank while keeping the approximate clock in an open-ended spoofed span", () => {
        const a1 = clip({ name: "A1.MP4", startUtc: REAL_T0, seconds: realSeconds(REAL_T0) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        setGpsSpoofRepair({
            cutoffUnix: CUTOFF,
            placements: new Map([
                [vendorFileKey(s1), { anchorKey: vendorFileKey(a1), anchorEdge: "end", offsetSec: 0 }],
            ]),
        });
        markGpsSpoofCandidates([a1, s1], reportedTime);
        placeGpsSpoofCandidates([a1, s1]);
        const [trip] = groupTrips([a1, s1]);
        trip!.cameraTzSec = 0;
        state.trips = [trip!];
        state.active = { trip: 0, frame: 1 };
        resyncMetricsForTrip();

        refreshMetricsFromActiveFrame(90);
        expect(mocks.metrics!.readout!.classes.has("is-gps-estimate")).toBe(true);
        expect(mocks.metrics!.speed!.textContent).toBe("-");
        expect(mocks.metrics!.speed!.title).toBe("");
        expect(mocks.metrics!.time!.textContent.startsWith("≈")).toBe(true);
    });

    it("hides the fake clock while keeping speed and coordinates on an unplaced clock-spoofed trip with manual GPX", () => {
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        setGpsSpoofRepair({ cutoffUnix: CUTOFF, placements: new Map() });
        markGpsSpoofCandidates([s1], reportedTime);
        placeGpsSpoofCandidates([s1]);
        const [trip] = groupTrips([s1]);
        trip!.cameraTzSec = 0;
        trip!.records = [
            {
                unixSeconds: SPOOF_T0 + 10,
                active: true,
                lat: 50.1234,
                lon: 30.5678,
                speedMs: 10,
                bearingDeg: 90,
                accelXg: 0,
                accelYg: 0,
                accelZg: 0,
                mp4Filename: "S1.MP4",
                externalTrack: true,
                externalTrackKey: "track:manual.gpx",
            },
        ];
        state.trips = [trip!];
        state.active = { trip: 0, frame: 0 };
        resyncMetricsForTrip();

        refreshMetricsFromActiveFrame(10);
        expect(mocks.metrics!.coords!.textContent).toBe("50.1234, 30.5678");
        expect(mocks.metrics!.speed!.textContent).not.toBe("—");
        expect(mocks.metrics!.time!.textContent).toBe("—");
    });
});
