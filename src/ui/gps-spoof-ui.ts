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

import { activeGpsSpoofRepair, hasSpoofedClock, setGpsSpoofRepair, spoofCutoffUnix } from "../gps-spoof.js";
import {
    FRAME_SIGNATURE_HEIGHT,
    FRAME_SIGNATURE_WIDTH,
    type FrameContinuity,
    frameSignatureFromRgba,
    frameSignatureSimilarity,
    planGpsSpoofRepair,
} from "../gps-spoof-plan.js";
import { t } from "../i18n/index.js";
import { createLogger } from "../log.js";
import { classifyFilenameTime } from "../parsers/filename/index.js";
import type { GpsRecord } from "../parsers/types.js";
import { tripAllCandidates, type VideoCandidate } from "../trips.js";
import { vendorFileKey } from "../vendor-file-key.js";
import { dom } from "./dom.js";
import { extractFrameAt } from "./frame-extract.js";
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
let planning: { controller: AbortController; key: string } | null = null;
/** The spoofed recordings the current placements were planned for. */
let plannedFor = "";

const detected = new WeakMap<VideoCandidate, { records: GpsRecord[]; cutoffUnix: number; isSpoofed: boolean }>();

function isSpoofedCandidate(candidate: VideoCandidate, cutoffUnix: number): boolean {
    if (candidate.gpsSpoof) return true;
    const cached = detected.get(candidate);
    // Records arrive later for deferred GPS and replace the array.
    if (cached && cached.records === candidate.records && cached.cutoffUnix === cutoffUnix) return cached.isSpoofed;
    const isSpoofed = hasSpoofedClock(candidate, classifyFilenameTime(candidate), cutoffUnix);
    detected.set(candidate, { records: candidate.records, cutoffUnix, isSpoofed });
    return isSpoofed;
}

function spoofedCandidates(): VideoCandidate[] {
    const cutoffUnix = activeGpsSpoofRepair()?.cutoffUnix ?? spoofCutoffUnix();
    return state.trips.flatMap(tripAllCandidates).filter((candidate) => isSpoofedCandidate(candidate, cutoffUnix));
}

/** Asks for a check after the trip list changed; cheap to call on every render. */
export function scheduleGpsSpoofCheck(): void {
    if (!callbacks) return;
    if (checkTimer !== null) clearTimeout(checkTimer);
    checkTimer = setTimeout(runCheck, CHECK_DELAY_MS);
}

function runCheck(): void {
    checkTimer = null;
    // The prompt must not land while recordings are still being read in, and
    // the planner would compete with that reading for the decoder.
    if (state.ingestController !== null) {
        scheduleGpsSpoofCheck();
        return;
    }
    const spoofed = spoofedCandidates();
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
    // New recordings may continue (or hold) a spoofed stretch: plan again.
    const key = planKey(spoofed);
    if (activeGpsSpoofRepair() && hasSpoofed && key !== plannedFor && key !== planning?.key) void plan();
    syncToggle();
}

function planKey(spoofed: readonly VideoCandidate[]): string {
    return spoofed
        .map((candidate) => vendorFileKey(candidate))
        .sort()
        .join("\n");
}

function setRepairEnabled(isEnabled: boolean): void {
    planning?.controller.abort();
    planning = null;
    plannedFor = "";
    setGpsSpoofRepair(isEnabled ? { cutoffUnix: spoofCutoffUnix(), placements: new Map() } : null);
    callbacks?.rebuildTrips();
    syncToggle();
    if (isEnabled) void plan();
}

async function plan(): Promise<void> {
    const repair = activeGpsSpoofRepair();
    if (!repair || !callbacks) return;
    planning?.controller.abort();
    const controller = new AbortController();
    const candidates = state.trips.flatMap(tripAllCandidates);
    const key = planKey(spoofedCandidates());
    const run = { controller, key };
    planning = run;
    syncToggle();
    try {
        const result = await planGpsSpoofRepair(candidates, {
            cutoffUnix: repair.cutoffUnix,
            continuity: createFrameContinuity(controller.signal),
            signal: controller.signal,
        });
        if (planning !== run || activeGpsSpoofRepair() !== repair) return;
        plannedFor = key;
        setGpsSpoofRepair({ cutoffUnix: repair.cutoffUnix, placements: result.placements });
        callbacks.rebuildTrips();
        log.info("spoofed recordings placed", { placed: result.placements.size, unplaced: result.unplaced });
        // File names kept the real time, so the first rebuild already put every clip in its trip.
        if (result.placements.size === 0 && result.unplaced === 0) return;
        notify({
            severity: "info",
            messageKey: "gpsSpoof.done",
            messageParams: { placed: result.placements.size, left: result.unplaced },
        });
    } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        log.error("spoofed recordings could not be placed", error);
        notify({ severity: "error", messageKey: "gpsSpoof.error" });
    } finally {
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
function createFrameContinuity(signal: AbortSignal): FrameContinuity {
    const signatures = new Map<string, Promise<Float32Array | null>>();
    const canvas = document.createElement("canvas");
    canvas.width = FRAME_SIGNATURE_WIDTH;
    canvas.height = FRAME_SIGNATURE_HEIGHT;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const signatureOf = (candidate: VideoCandidate, edge: "first" | "last"): Promise<Float32Array | null> => {
        const key = `${edge}\u0000${vendorFileKey(candidate)}`;
        let pending = signatures.get(key);
        if (!pending) {
            const time =
                edge === "first" ? FIRST_FRAME_SEC : Math.max(0, candidate.durationSec - LAST_FRAME_FROM_END_SEC);
            pending = extractFrameAt(candidate.file, time, signal).then((bitmap) => {
                if (!bitmap || !context) {
                    bitmap?.close();
                    return null;
                }
                try {
                    context.drawImage(bitmap, 0, 0, FRAME_SIGNATURE_WIDTH, FRAME_SIGNATURE_HEIGHT);
                    const pixels = context.getImageData(0, 0, FRAME_SIGNATURE_WIDTH, FRAME_SIGNATURE_HEIGHT);
                    return frameSignatureFromRgba(pixels.data, FRAME_SIGNATURE_WIDTH, FRAME_SIGNATURE_HEIGHT);
                } finally {
                    bitmap.close();
                }
            });
            signatures.set(key, pending);
        }
        return pending;
    };
    return async (previous, next) => {
        const [end, start] = await Promise.all([signatureOf(previous, "last"), signatureOf(next, "first")]);
        return end && start ? frameSignatureSimilarity(end, start) : null;
    };
}

export function initGpsSpoofUi(next: GpsSpoofUiCallbacks): void {
    callbacks = next;
    dom.gpsSpoofToggle.addEventListener("click", () => setRepairEnabled(activeGpsSpoofRepair() === null));
    syncToggle();
}
