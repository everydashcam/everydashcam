import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NOW_MS, REAL_T0, SPOOF_T0, clip, realSeconds, spoofSeconds } from "../__fixtures__/gps-spoof.js";
import {
    _resetForTests as resetGpsSpoof,
    activeGpsSpoofRepair,
    markGpsSpoofCandidates,
    placeGpsSpoofCandidates,
} from "../gps-spoof.js";
import { groupTrips, type VideoCandidate } from "../trips.js";

interface FakeToggle {
    hidden: boolean;
    title: string;
    attributes: Record<string, string>;
    classes: Set<string>;
    listeners: Array<{ fn: () => void; signal?: AbortSignal }>;
    addEventListener(name: string, listener: () => void, options?: { signal?: AbortSignal }): void;
    setAttribute(name: string, value: string): void;
    classList: { toggle(name: string, force?: boolean): boolean };
    click(): void;
}

function makeToggle(): FakeToggle {
    const classes = new Set<string>();
    const listeners: Array<{ fn: () => void; signal?: AbortSignal }> = [];
    return {
        hidden: true,
        title: "",
        attributes: {},
        classes,
        listeners,
        addEventListener(_name, listener, options) {
            listeners.push({ fn: listener, signal: options?.signal });
        },
        setAttribute(name, value) {
            this.attributes[name] = value;
        },
        classList: {
            toggle(name, force) {
                const next = force ?? !classes.has(name);
                if (next) classes.add(name);
                else classes.delete(name);
                return next;
            },
        },
        click() {
            for (const entry of [...listeners]) {
                if (!entry.signal?.aborted) entry.fn();
            }
        },
    };
}

const mocks = vi.hoisted(() => ({
    toggle: null as FakeToggle | null,
    notify: vi.fn(),
    extractFrameAt: vi.fn<(...args: unknown[]) => Promise<null>>(async () => null),
    disposeAllFrameDecoders: vi.fn(),
}));

vi.mock("../i18n/index.js", () => ({ t: (key: string) => key }));
vi.mock("./dom.js", () => ({
    dom: new Proxy(
        {},
        {
            get(_target, prop) {
                if (prop === "gpsSpoofToggle") return mocks.toggle;
                return undefined;
            },
        },
    ),
}));
vi.mock("./notifications.js", () => ({ notify: mocks.notify }));
vi.mock("./frame-extract.js", () => ({
    extractFrameAt: mocks.extractFrameAt,
    disposeAllFrameDecoders: mocks.disposeAllFrameDecoders,
}));

import { _resetGpsSpoofUiForTests, initGpsSpoofUi, scheduleGpsSpoofCheck } from "./gps-spoof-ui.js";
import { state } from "./state.js";

async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 12; i++) await Promise.resolve();
}

describe("gps-spoof-ui lifecycle", () => {
    let candidates: VideoCandidate[];
    let rebuildCalls: number;

    const rebuildTrips = () => {
        rebuildCalls++;
        for (const candidate of candidates) {
            if (candidate.gpsSpoof) candidate.startUtc = candidate.gpsSpoof.reportedStartUtc;
        }
        markGpsSpoofCandidates(candidates, (c) => new Date(c.startUtc * 1000));
        placeGpsSpoofCandidates(candidates);
        state.trips = groupTrips(candidates);
    };

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW_MS);
        vi.clearAllMocks();
        mocks.toggle = makeToggle();
        mocks.extractFrameAt.mockResolvedValue(null);
        resetGpsSpoof();
        _resetGpsSpoofUiForTests();
        state.trips = [];
        state.active = null;
        state.ingestController = null;
        state.recordingAnalysisProgress = null;
        candidates = [];
        rebuildCalls = 0;
        initGpsSpoofUi({ rebuildTrips });
    });

    afterEach(() => {
        _resetGpsSpoofUiForTests();
        resetGpsSpoof();
        state.trips = [];
        state.ingestController = null;
        state.recordingAnalysisProgress = null;
        vi.useRealTimers();
    });

    it("waits until ingest finishes before prompting and toggles repair on and off", async () => {
        const a1 = clip({
            name: "A1.MP4",
            startUtc: REAL_T0,
            seconds: [...realSeconds(REAL_T0, 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        candidates = [a1, s1];
        state.trips = groupTrips(candidates);
        state.ingestController = new AbortController();

        scheduleGpsSpoofCheck();
        vi.advanceTimersByTime(1600);
        expect(mocks.notify).not.toHaveBeenCalled();
        expect(mocks.toggle!.hidden).toBe(true);

        state.ingestController = null;
        vi.advanceTimersByTime(1600);
        expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ messageKey: "gpsSpoof.prompt" }));
        expect(mocks.toggle!.hidden).toBe(false);
        expect(mocks.toggle!.attributes["aria-pressed"]).toBe("false");

        // Trigger the prompt action: enables repair, runs planner, merges trips.
        const onAction = mocks.notify.mock.calls[0]![0].onAction as () => void;
        onAction();
        await flushMicrotasks();

        expect(activeGpsSpoofRepair()).not.toBeNull();
        expect(mocks.toggle!.attributes["aria-pressed"]).toBe("true");
        expect(mocks.toggle!.classes.has("is-busy")).toBe(false);
        expect(state.trips).toHaveLength(1);
        expect(rebuildCalls).toBe(2);
        expect(mocks.notify).toHaveBeenCalledWith(
            expect.objectContaining({ messageKey: "gpsSpoof.done", messageParams: { placed: 1, left: 0 } }),
        );

        // Clicking the toggle turns repair off and restores separate trips.
        mocks.toggle!.click();
        expect(activeGpsSpoofRepair()).toBeNull();
        expect(state.trips).toHaveLength(2);
        expect(mocks.toggle!.attributes["aria-pressed"]).toBe("false");
    });

    it("defers planning when enabled during active ingest and runs once ingest settles", async () => {
        const a1 = clip({
            name: "A1.MP4",
            startUtc: REAL_T0,
            seconds: [...realSeconds(REAL_T0, 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        candidates = [a1, s1];
        state.trips = groupTrips(candidates);

        scheduleGpsSpoofCheck();
        vi.advanceTimersByTime(1600);
        expect(mocks.toggle!.hidden).toBe(false);

        // Start a second ingest before enabling repair.
        state.ingestController = new AbortController();
        mocks.toggle!.click();
        await flushMicrotasks();

        expect(activeGpsSpoofRepair()?.placements.size).toBe(0);
        expect(rebuildCalls, "only immediate GPS-drop rebuild ran").toBe(1);

        // Finish ingest: scheduled check runs the deferred plan.
        state.ingestController = null;
        vi.advanceTimersByTime(1600);
        await flushMicrotasks();

        expect(activeGpsSpoofRepair()?.placements.size).toBe(1);
        expect(state.trips).toHaveLength(1);
    });

    it("skips redundant rebuilds and duplicate done toasts when deferred GPS changes nothing", async () => {
        const a1 = clip({
            name: "A1.MP4",
            startUtc: REAL_T0,
            seconds: [...realSeconds(REAL_T0, 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        const unrelated = clip({ name: "U1.MP4", startUtc: REAL_T0 + 7200, seconds: [] });
        candidates = [a1, s1, unrelated];
        state.trips = groupTrips(candidates);

        scheduleGpsSpoofCheck();
        vi.advanceTimersByTime(1600);
        mocks.toggle!.click();
        await flushMicrotasks();

        const rebuildsAfterFirstPlan = rebuildCalls;
        const doneToastsAfterFirstPlan = mocks.notify.mock.calls.filter(
            (call) => call[0].messageKey === "gpsSpoof.done",
        ).length;
        expect(doneToastsAfterFirstPlan).toBe(1);

        // Deferred GPS arrives on an unrelated trip: plan key changes, placements stay identical.
        unrelated.records = clip({
            name: "U1.MP4",
            startUtc: REAL_T0 + 7200,
            seconds: realSeconds(REAL_T0 + 7200),
        }).records;
        scheduleGpsSpoofCheck();
        vi.advanceTimersByTime(1600);
        await flushMicrotasks();

        expect(rebuildCalls, "no redundant rebuild when placements are unchanged").toBe(rebuildsAfterFirstPlan);
        const doneToastsAfterReplan = mocks.notify.mock.calls.filter(
            (call) => call[0].messageKey === "gpsSpoof.done",
        ).length;
        expect(doneToastsAfterReplan, "no duplicate completion toast").toBe(1);
    });

    it("reschedules when a second ingest starts mid-plan and is cancelled", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: REAL_T0, seconds: realSeconds(REAL_T0) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        candidates = [a1, s1];
        state.trips = groupTrips(candidates);

        scheduleGpsSpoofCheck();
        vi.advanceTimersByTime(1600);

        let releaseFrame: (() => void) | null = null;
        mocks.extractFrameAt.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    releaseFrame = () => resolve(null);
                }),
        );
        mocks.toggle!.click();
        await flushMicrotasks();

        // A second ingest starts while plan() is awaiting frames, then plan() resolves.
        state.ingestController = new AbortController();
        releaseFrame!();
        await flushMicrotasks();
        expect(mocks.notify.mock.calls.filter((call) => call[0].messageKey === "gpsSpoof.done")).toHaveLength(0);

        // User cancels the second ingest without changing trips; the rescheduled check finishes the plan.
        state.ingestController = null;
        vi.advanceTimersByTime(1600);
        await flushMicrotasks();
        expect(mocks.notify).toHaveBeenCalledWith(
            expect.objectContaining({ messageKey: "gpsSpoof.done", messageParams: { placed: 0, left: 1 } }),
        );
    });

    it("discards stale placements and reschedules when deferred GPS mutates candidates mid-plan", async () => {
        // A1 starts without embedded GPS yet (deferred heavy GPS pending).
        const a1 = clip({ name: "A1.MP4", startUtc: REAL_T0, seconds: [] });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        candidates = [a1, s1];
        state.trips = groupTrips(candidates);

        scheduleGpsSpoofCheck();
        vi.advanceTimersByTime(1600);

        let releaseFrame: (() => void) | null = null;
        mocks.extractFrameAt.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    releaseFrame = () => resolve(null);
                }),
        );
        mocks.toggle!.click();
        await flushMicrotasks();
        const rebuildsBeforeResolve = rebuildCalls;

        // Deferred GPS arrives on A1 while plan() is still awaiting frame decoding,
        // adding a trailing fake clock that links A1 -> S1 without pictures.
        a1.records = clip({
            name: "A1.MP4",
            startUtc: REAL_T0,
            seconds: [...realSeconds(REAL_T0, 30), ...spoofSeconds(SPOOF_T0 - 30, 30)],
        }).records;
        releaseFrame!();
        await flushMicrotasks();

        // Stale run (which had 0 placements) must NOT commit or notify.
        expect(rebuildCalls).toBe(rebuildsBeforeResolve);
        expect(mocks.notify.mock.calls.filter((call) => call[0].messageKey === "gpsSpoof.done")).toHaveLength(0);

        // Rescheduled check runs against the updated records and places S1.
        vi.advanceTimersByTime(1600);
        await flushMicrotasks();
        expect(activeGpsSpoofRepair()?.placements.size).toBe(1);
        expect(state.trips).toHaveLength(1);
        expect(mocks.notify).toHaveBeenCalledWith(
            expect.objectContaining({ messageKey: "gpsSpoof.done", messageParams: { placed: 1, left: 0 } }),
        );
    });

    it("does not loop retries or error toasts after a planner failure", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: REAL_T0, seconds: realSeconds(REAL_T0) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        candidates = [a1, s1];
        state.trips = groupTrips(candidates);

        scheduleGpsSpoofCheck();
        vi.advanceTimersByTime(1600);

        // First run fails in frame extraction: notifies once and does not loop on subsequent checks.
        mocks.extractFrameAt.mockRejectedValueOnce(new Error("decoder boom"));
        mocks.toggle!.click();
        await flushMicrotasks();

        expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ messageKey: "gpsSpoof.error" }));
        expect(mocks.notify.mock.calls.filter((call) => call[0].messageKey === "gpsSpoof.error")).toHaveLength(1);

        scheduleGpsSpoofCheck();
        vi.advanceTimersByTime(1600);
        await flushMicrotasks();
        expect(mocks.notify.mock.calls.filter((call) => call[0].messageKey === "gpsSpoof.error")).toHaveLength(1);
        expect(mocks.extractFrameAt).toHaveBeenCalledTimes(2);
    });

    it("does not dispose decoders belonging to a newer plan when an older plan aborts", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: REAL_T0, seconds: realSeconds(REAL_T0) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        candidates = [a1, s1];
        state.trips = groupTrips(candidates);

        scheduleGpsSpoofCheck();
        vi.advanceTimersByTime(1600);

        let resolveFirst: (() => void) | null = null;
        let resolveSecond: (() => void) | null = null;
        mocks.extractFrameAt
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveFirst = () => resolve(null);
                    }),
            )
            .mockImplementationOnce(() => Promise.resolve(null))
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveSecond = () => resolve(null);
                    }),
            );

        // Start run #1 (decoded = true, awaiting first frame).
        mocks.toggle!.click();
        await flushMicrotasks();
        expect(mocks.disposeAllFrameDecoders).not.toHaveBeenCalled();

        // User toggles off and right back on -> starts run #2 while run #1's promise settles.
        mocks.toggle!.click();
        mocks.toggle!.click();
        resolveFirst!();
        await flushMicrotasks();

        expect(
            mocks.disposeAllFrameDecoders,
            "aborted run #1 must not wipe run #2's active frame decoders",
        ).not.toHaveBeenCalled();

        resolveSecond!();
        await flushMicrotasks();
        expect(mocks.disposeAllFrameDecoders).toHaveBeenCalledTimes(1);
    });

    it("suppresses error toasts when an abandoned plan rejects with a non-AbortError after toggle off", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: REAL_T0, seconds: realSeconds(REAL_T0) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        candidates = [a1, s1];
        state.trips = groupTrips(candidates);

        scheduleGpsSpoofCheck();
        vi.advanceTimersByTime(1600);

        let rejectFrame: ((reason?: unknown) => void) | null = null;
        mocks.extractFrameAt.mockImplementationOnce(
            () =>
                new Promise((_resolve, reject) => {
                    rejectFrame = reject;
                }),
        );

        mocks.toggle!.click();
        await flushMicrotasks();
        // User turns repair off before the in-flight frame decode rejects unexpectedly.
        mocks.toggle!.click();
        rejectFrame!(new Error("unexpected decoder crash"));
        await flushMicrotasks();

        expect(mocks.notify.mock.calls.filter((call) => call[0].messageKey === "gpsSpoof.error")).toHaveLength(0);
    });

    it("reschedules silently without an error toast when a plan rejects after ingest starts mid-plan", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: REAL_T0, seconds: realSeconds(REAL_T0) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        candidates = [a1, s1];
        state.trips = groupTrips(candidates);

        scheduleGpsSpoofCheck();
        vi.advanceTimersByTime(1600);

        let rejectFrame: ((reason?: unknown) => void) | null = null;
        mocks.extractFrameAt.mockImplementationOnce(
            () =>
                new Promise((_resolve, reject) => {
                    rejectFrame = reject;
                }),
        );

        mocks.toggle!.click();
        await flushMicrotasks();
        // Second ingest starts before the 1.5 s check timer aborts the in-flight plan.
        state.ingestController = new AbortController();
        rejectFrame!(new Error("stale batch decode failure"));
        await flushMicrotasks();

        expect(mocks.notify.mock.calls.filter((call) => call[0].messageKey === "gpsSpoof.error")).toHaveLength(0);

        // Once the second ingest clears, the rescheduled check retries cleanly.
        state.ingestController = null;
        vi.advanceTimersByTime(1600);
        await flushMicrotasks();
        expect(mocks.notify).toHaveBeenCalledWith(
            expect.objectContaining({ messageKey: "gpsSpoof.done", messageParams: { placed: 0, left: 1 } }),
        );
    });

    it("aborts an in-flight plan immediately when scheduleGpsSpoofCheck sees a new ingest", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: REAL_T0, seconds: realSeconds(REAL_T0) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        candidates = [a1, s1];
        state.trips = groupTrips(candidates);

        scheduleGpsSpoofCheck();
        vi.advanceTimersByTime(1600);

        let capturedSignal: AbortSignal | undefined;
        mocks.extractFrameAt.mockImplementationOnce((_candidate: unknown, _sec: unknown, signal: unknown) => {
            capturedSignal = signal as AbortSignal | undefined;
            return new Promise(() => {});
        });

        mocks.toggle!.click();
        await flushMicrotasks();
        expect(capturedSignal?.aborted).toBe(false);

        // New ingest starts and renders trips; scheduleGpsSpoofCheck aborts immediately (no 1.5 s wait).
        state.ingestController = new AbortController();
        scheduleGpsSpoofCheck();
        expect(capturedSignal?.aborted).toBe(true);
    });

    it("does not re-plan or re-decode when derived directory-log or external GPX records are attached", async () => {
        const a1 = clip({ name: "A1.MP4", startUtc: REAL_T0, seconds: realSeconds(REAL_T0) });
        const s1 = clip({ name: "S1.MP4", startUtc: SPOOF_T0, seconds: spoofSeconds(SPOOF_T0) });
        candidates = [a1, s1];
        state.trips = groupTrips(candidates);

        scheduleGpsSpoofCheck();
        vi.advanceTimersByTime(1600);

        mocks.extractFrameAt.mockResolvedValue(null);
        mocks.toggle!.click();
        await flushMicrotasks();
        const decodeCallsAfterPlan = mocks.extractFrameAt.mock.calls.length;
        expect(decodeCallsAfterPlan).toBeGreaterThan(0);

        // Attach derived directory-log (`timeAssociation`) and loose GPX (`externalTrack`) records.
        s1.records = [
            ...s1.records,
            {
                ...a1.records[0]!,
                unixSeconds: REAL_T0 + 60,
                mp4Filename: s1.file.name,
                timeAssociation: { sourcePath: "GPSData000001.txt", extractorId: "70mai-gps" },
            },
            {
                ...a1.records[0]!,
                unixSeconds: REAL_T0 + 61,
                mp4Filename: s1.file.name,
                externalTrack: true,
                externalTrackKey: "track:manual.gpx",
            },
        ];
        scheduleGpsSpoofCheck();
        vi.advanceTimersByTime(1600);
        await flushMicrotasks();

        expect(mocks.extractFrameAt.mock.calls.length, "no redundant frame re-decode").toBe(decodeCallsAfterPlan);
    });
});
