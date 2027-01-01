// The user's side of the GPS spoofing repair (gps-spoof.ts): notice spoofed
// recordings once loading settles, ask before changing anything, and keep a
// toggle in the trip search bar for as long as such recordings are loaded, so
// the choice can be made, revisited or undone at any time.
//
// Turning the repair on works in two steps. The first regroup only drops the
// spoofed fixes, which is immediate; the planner then compares clip edges
// (decoding two frames per clip) and a second regroup puts the clips it could
// place back into their trips. Turning it off restores the recordings' own
// clocks.

import {
    activeGpsSpoofRepair,
    maxRecordedClockUnix,
    type SpoofPlacement,
    setGpsSpoofRepair,
    spoofCutoffUnix,
} from "../gps-spoof.js";
import {
    FRAME_SIGNATURE_HEIGHT,
    FRAME_SIGNATURE_WIDTH,
    type FrameContinuity,
    frameSignatureFromRgba,
    frameSignatureSimilarity,
    gpsSpoofPlanKey,
    planGpsSpoofRepair,
} from "../gps-spoof-plan.js";
import { t } from "../i18n/index.js";
import { createLogger } from "../log.js";
import { classifyFilenameTime } from "../parsers/filename/index.js";
import type { GpsRecord } from "../parsers/types.js";
import { tripAllCandidates, type VideoCandidate } from "../trips.js";
import { vendorFileKey } from "../vendor-file-key.js";
import { dom } from "./dom.js";
import { disposeAllFrameDecoders, extractFrameAt } from "./frame-extract.js";
import { notify } from "./notifications.js";
import { state } from "./state.js";

const log = createLogger("gps-spoof");

/** Loading settles in bursts of list renders; check once they stop. */
const CHECK_DELAY_MS = 1500;
/** Frames close to the clip edges: the very first and last frame of a loop
 *  file can be a repeated or partial frame. */
const FIRST_FRAME_SEC = 0.05;
const LAST_FRAME_FROM_END_SEC = 0.2;

interface GpsSpoofUiCallbacks {
    /** Re-runs the clock pass on every loaded recording and regroups. */
    rebuildTrips: () => void;
}

let callbacks: GpsSpoofUiCallbacks | null = null;
let checkTimer: ReturnType<typeof setTimeout> | null = null;
let isPrompted = false;
let hasSpoofed = false;
let lastNotifiedResult: { placed: number; unplaced: number } | null = null;
let planning: { controller: AbortController; key: string } | null = null;
/** What the current placements were planned for (see gpsSpoofPlanKey). */
let plannedFor = "";
let toggleController: AbortController | null = null;

const detected = new WeakMap<
    VideoCandidate,
    {
        records: GpsRecord[];
        recordCount: number;
        createdUtcMs: number | null;
        embeddedStartUtcHint: number | null;
        maxClockSec: number;
    }
>();

function isSpoofedCandidate(candidate: VideoCandidate, cutoffUnix: number): boolean {
    if (candidate.gpsSpoof) return true;
    const recordCount = candidate.records.length;
    const createdUtcMs = candidate.createdUtc?.getTime() ?? null;
    const embeddedStartUtcHint = candidate.embeddedStartUtcHint;
    const cached = detected.get(candidate);
    // Records arrive later for deferred GPS (replacing the array), createdUtc is
    // populated in place once moov metadata finishes reading, and embedded log
    // timing can arrive asynchronously. Caching the highest clock reading keeps
    // hits even as the live cutoff ticks forward.
    if (
        cached &&
        cached.records === candidate.records &&
        cached.recordCount === recordCount &&
        cached.createdUtcMs === createdUtcMs &&
        cached.embeddedStartUtcHint === embeddedStartUtcHint
    ) {
        return cached.maxClockSec > cutoffUnix;
    }
    const maxClockSec = maxRecordedClockUnix(candidate, classifyFilenameTime(candidate));
    detected.set(candidate, {
        records: candidate.records,
        recordCount,
        createdUtcMs,
        embeddedStartUtcHint,
        maxClockSec,
    });
    return maxClockSec > cutoffUnix;
}

function isIngestBusy(): boolean {
    return state.ingestController !== null || state.recordingAnalysisProgress !== null;
}

function spoofedCandidates(candidates: readonly VideoCandidate[]): VideoCandidate[] {
    const cutoffUnix = activeGpsSpoofRepair()?.cutoffUnix ?? spoofCutoffUnix();
    return candidates.filter((candidate) => isSpoofedCandidate(candidate, cutoffUnix));
}

/** Asks for a check after the trip list changed; cheap to call on every render. */
export function scheduleGpsSpoofCheck(): void {
    if (!callbacks) return;
    // Yield immediately when a new ingest is running instead of letting a
    // superseded plan keep decoding frames behind the debounce window.
    if (isIngestBusy() && planning) {
        planning.controller.abort();
        planning = null;
    }
    // Keep the toggle tooltip localized immediately on language-switch re-renders.
    syncToggle();
    if (checkTimer !== null) clearTimeout(checkTimer);
    checkTimer = setTimeout(runCheck, CHECK_DELAY_MS);
}

function runCheck(): void {
    checkTimer = null;
    // The prompt must not land while recordings or their moov/light GPS metadata
    // are still being read in, and any in-flight plan from an older batch must
    // yield to the new ingest instead of committing stale placements over it.
    if (isIngestBusy()) {
        if (planning) {
            planning.controller.abort();
            planning = null;
            syncToggle();
        }
        scheduleGpsSpoofCheck();
        return;
    }
    const candidates = state.trips.flatMap(tripAllCandidates);
    const spoofed = spoofedCandidates(candidates);
    hasSpoofed = spoofed.length > 0;
    if (hasSpoofed && !isPrompted) {
        isPrompted = true;
        log.info("spoofed gps clocks found", { recordings: spoofed.length });
        notify({
            severity: "warn",
            messageKey: "gpsSpoof.prompt",
            actionKey: "gpsSpoof.prompt.action",
            // The action reads the live state, so it stays valid in the drawer.
            actionInDrawer: true,
            onAction: () => {
                if (!activeGpsSpoofRepair()) setRepairEnabled(true);
            },
        });
    }
    // New recordings (including normal anchors), finished metadata, or GPS read
    // since may continue or anchor a spoofed stretch: plan again.
    const key = gpsSpoofPlanKey(candidates);
    if (activeGpsSpoofRepair() && hasSpoofed && key !== plannedFor && key !== planning?.key) void plan();
    syncToggle();
}

function placementsEqual(a: ReadonlyMap<string, SpoofPlacement>, b: ReadonlyMap<string, SpoofPlacement>): boolean {
    if (a.size !== b.size) return false;
    for (const [key, left] of a) {
        const right = b.get(key);
        if (
            !right ||
            left.anchorKey !== right.anchorKey ||
            left.anchorEdge !== right.anchorEdge ||
            left.offsetSec !== right.offsetSec
        ) {
            return false;
        }
    }
    return true;
}

function setRepairEnabled(isEnabled: boolean): void {
    planning?.controller.abort();
    planning = null;
    plannedFor = "";
    lastNotifiedResult = null;
    setGpsSpoofRepair(isEnabled ? { cutoffUnix: spoofCutoffUnix(), placements: new Map() } : null);
    callbacks?.rebuildTrips();
    syncToggle();
    if (!isEnabled) return;
    if (isIngestBusy()) scheduleGpsSpoofCheck();
    else void plan();
}

async function plan(): Promise<void> {
    const repair = activeGpsSpoofRepair();
    if (!repair || !callbacks) return;
    planning?.controller.abort();
    const controller = new AbortController();
    const candidates = state.trips.flatMap(tripAllCandidates);
    const key = gpsSpoofPlanKey(candidates);
    const run = { controller, key };
    planning = run;
    syncToggle();
    const continuitySession = createFrameContinuity(controller.signal);
    try {
        const result = await planGpsSpoofRepair(candidates, {
            cutoffUnix: repair.cutoffUnix,
            continuity: continuitySession.continuity,
            signal: controller.signal,
        });
        if (planning !== run || activeGpsSpoofRepair() !== repair) return;
        if (isIngestBusy() || gpsSpoofPlanKey(state.trips.flatMap(tripAllCandidates)) !== key) {
            scheduleGpsSpoofCheck();
            return;
        }
        plannedFor = key;
        const changed = !placementsEqual(repair.placements, result.placements);
        if (changed) {
            setGpsSpoofRepair({ cutoffUnix: repair.cutoffUnix, placements: result.placements });
            callbacks.rebuildTrips();
        }
        log.info("spoofed recordings placed", { placed: result.placements.size, unplaced: result.unplaced, changed });
        // File names kept the real time, so the first rebuild already put every clip in its trip.
        if (result.placements.size === 0 && result.unplaced === 0) return;
        // Skip repeat completion toasts when deferred GPS triggers a re-plan with unchanged counts.
        if (
            !changed &&
            lastNotifiedResult !== null &&
            lastNotifiedResult.placed === result.placements.size &&
            lastNotifiedResult.unplaced === result.unplaced
        ) {
            return;
        }
        lastNotifiedResult = { placed: result.placements.size, unplaced: result.unplaced };
        notify({
            severity: "info",
            messageKey: "gpsSpoof.done",
            messageParams: { placed: result.placements.size, left: result.unplaced },
        });
    } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (planning !== run || activeGpsSpoofRepair() !== repair) return;
        if (isIngestBusy() || gpsSpoofPlanKey(state.trips.flatMap(tripAllCandidates)) !== key) {
            scheduleGpsSpoofCheck();
            return;
        }
        // Record this candidate set as attempted so unrelated list renders do
        // not spin in a retry loop; a new file, GPS read, or toggle retries.
        plannedFor = key;
        log.error("spoofed recordings could not be placed", error);
        notify({ severity: "error", messageKey: "gpsSpoof.error" });
    } finally {
        if (continuitySession.hasDecoded() && state.active === null && (planning === run || planning === null)) {
            disposeAllFrameDecoders();
        }
        if (planning === run) planning = null;
        syncToggle();
    }
}

function syncToggle(): void {
    const toggle = dom.gpsSpoofToggle;
    const isOn = activeGpsSpoofRepair() !== null;
    // Shown once the user has been asked, and for as long as it can matter.
    toggle.hidden = !isPrompted || !(hasSpoofed || isOn);
    toggle.setAttribute("aria-pressed", String(isOn));
    const isBusy = planning !== null;
    toggle.classList.toggle("is-busy", isBusy);
    toggle.setAttribute("aria-busy", String(isBusy));
    // One name for both states: aria-pressed says which one is on.
    const label = t(isBusy ? "gpsSpoof.toggle.busy" : "gpsSpoof.toggle");
    toggle.title = label;
    toggle.setAttribute("aria-label", label);
}

/**
 * Picture continuity backed by the frame-extract worker. Each clip edge is
 * decoded once per plan and reduced to a small grayscale signature; a clip
 * that cannot be decoded scores null and never wins on pictures.
 */
function createFrameContinuity(signal: AbortSignal): {
    continuity: FrameContinuity;
    hasDecoded: () => boolean;
} {
    const signatures = new Map<string, Promise<Float32Array | null>>();
    let decoded = false;
    let context: CanvasRenderingContext2D | null | undefined;
    const ensureContext = (): CanvasRenderingContext2D | null => {
        if (context !== undefined) return context;
        const canvas = document.createElement("canvas");
        canvas.width = FRAME_SIGNATURE_WIDTH;
        canvas.height = FRAME_SIGNATURE_HEIGHT;
        context = canvas.getContext("2d", { willReadFrequently: true });
        return context;
    };
    const signatureOf = (candidate: VideoCandidate, edge: "first" | "last"): Promise<Float32Array | null> => {
        const key = `${edge}\u0000${vendorFileKey(candidate)}`;
        let pending = signatures.get(key);
        if (!pending) {
            decoded = true;
            const time =
                edge === "first"
                    ? Math.max(0, Math.min(FIRST_FRAME_SEC, candidate.durationSec / 2))
                    : Math.max(0, candidate.durationSec - LAST_FRAME_FROM_END_SEC);
            pending = extractFrameAt(candidate.file, time, signal).then((bitmap) => {
                const ctx = bitmap ? ensureContext() : null;
                if (!bitmap || !ctx) {
                    bitmap?.close();
                    return null;
                }
                try {
                    ctx.drawImage(bitmap, 0, 0, FRAME_SIGNATURE_WIDTH, FRAME_SIGNATURE_HEIGHT);
                    const pixels = ctx.getImageData(0, 0, FRAME_SIGNATURE_WIDTH, FRAME_SIGNATURE_HEIGHT);
                    return frameSignatureFromRgba(pixels.data, FRAME_SIGNATURE_WIDTH, FRAME_SIGNATURE_HEIGHT);
                } finally {
                    bitmap.close();
                }
            });
            signatures.set(key, pending);
        }
        return pending;
    };
    return {
        continuity: async (previous, next) => {
            const [end, start] = await Promise.all([signatureOf(previous, "last"), signatureOf(next, "first")]);
            return end && start ? frameSignatureSimilarity(end, start) : null;
        },
        hasDecoded: () => decoded,
    };
}

export function initGpsSpoofUi(next: GpsSpoofUiCallbacks): void {
    callbacks = next;
    toggleController?.abort();
    toggleController = new AbortController();
    dom.gpsSpoofToggle.addEventListener("click", () => setRepairEnabled(activeGpsSpoofRepair() === null), {
        signal: toggleController.signal,
    });
    syncToggle();
}

export function _resetGpsSpoofUiForTests(): void {
    if (checkTimer !== null) clearTimeout(checkTimer);
    checkTimer = null;
    planning?.controller.abort();
    planning = null;
    toggleController?.abort();
    toggleController = null;
    callbacks = null;
    isPrompted = false;
    hasSpoofed = false;
    lastNotifiedResult = null;
    plannedFor = "";
}
