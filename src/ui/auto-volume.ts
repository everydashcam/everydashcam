// Automatic playback level (src/auto-volume/): the preference and the Web Audio
// chain that plays the recording's sound through the leveler. Opt-in: until the
// user turns it on there is no AudioContext and <video> plays natively.
//
//   <video> -> per-element gain -> leveler worklet -> user volume -> speakers
//
// All clips of a trip share the leveler, so its gain carries over file boundaries.
// createMediaElementSource is permanent for an element; after the user turns the
// leveler off, adopted elements keep playing through the chain, which then
// bypasses the worklet.

import levelerWorkletUrl from "../auto-volume/leveler-worklet.ts?worker&url";
import { readLocalStorage, writeLocalStorage } from "../local-storage.js";
import { createLogger } from "../log.js";
import { createSubscribers } from "../subscribers.js";
import { notify } from "./notifications.js";

const log = createLogger("auto-volume");
const STORAGE_KEY = "everydashcam:auto-volume";

interface Chain {
    context: AudioContext;
    input: GainNode;
    leveler: AudioWorkletNode | null;
    volume: GainNode;
}

let isEnabled = false;
let chain: Chain | null = null;
let isStarting = false;
const elementGains = new Map<HTMLVideoElement, GainNode>();
const subscribers = createSubscribers("auto-volume");

/** Re-applies the player's audio routing, which adopts the playing elements. */
let applyAudioRouting: () => void = () => {};

/** Audio worklets need a secure context, so plain-HTTP self-hosting lacks them. */
export function isAutoVolumeSupported(): boolean {
    return (
        typeof AudioWorkletNode === "function" &&
        typeof AudioContext === "function" &&
        "audioWorklet" in AudioContext.prototype
    );
}

export function isAutoVolumeEnabled(): boolean {
    return isEnabled && isAutoVolumeSupported();
}

/** The leveler stays configured across pauses, even with its context asleep. */
export function isAutoVolumeActive(): boolean {
    return isEnabled && !!chain?.leveler;
}

export const subscribeAutoVolume = subscribers.subscribe;

export function initAutoVolume(deps: { applyAudioRouting: () => void }): void {
    applyAudioRouting = deps.applyAudioRouting;
    isEnabled = readLocalStorage(STORAGE_KEY) === "1";
}

export function setAutoVolumeEnabled(enabled: boolean): void {
    isEnabled = enabled;
    writeLocalStorage(STORAGE_KEY, enabled ? "1" : "0");
    connectLeveler();
    applyAudioRouting();
    subscribers.emit();
}

/**
 * Sends one <video>'s sound to the speakers at `level` (0 = not the audio
 * source). The caller has set `muted`. `slots` are the channel's two elements:
 * both are adopted together, so the warm one is already in the chain when it
 * takes over at a file boundary.
 */
export function routeElementAudio(v: HTMLVideoElement, level: number, slots: readonly HTMLVideoElement[]): void {
    const shouldLevel = level > 0 && isAutoVolumeEnabled();
    if (shouldLevel || (level > 0 && chain)) followSource(v);
    if (shouldLevel) {
        if (chain?.context.state === "running") {
            try {
                for (const slot of slots) adoptElement(chain, slot);
            } catch (error) {
                log.error("could not attach audio source", { err: String(error) });
                disableAfterFailure();
            }
        } else if (!chain) startAutoVolume();
    }
    if (v === source) syncContext();
    const gain = elementGains.get(v);
    if (!gain || !chain) {
        v.volume = level;
        return;
    }
    // The leveler must hear the recording at full level; the user's volume
    // applies behind it. An element's own volume would change the measurement.
    v.volume = level > 0 ? 1 : 0;
    gain.gain.value = level > 0 && !v.muted ? 1 : 0;
    if (level > 0) chain.volume.gain.setTargetAtTime(level, chain.context.currentTime, 0.015);
}

function adoptElement({ context, input }: Chain, v: HTMLVideoElement): void {
    if (elementGains.has(v)) return;
    const gain = new GainNode(context, { gain: 0 });
    context.createMediaElementSource(v).connect(gain).connect(input);
    elementGains.set(v, gain);
}

/** Keep the adopted sources, but discard the previous trip's measurement,
 * gain and delayed samples together. */
export function resetAutoVolumeForTrip(): void {
    if (!chain?.leveler) return;
    // The previous trip may still be playing until the grid attaches the new files.
    for (const gain of elementGains.values()) gain.gain.value = 0;
    connectLeveler();
}

function connectLeveler(): void {
    if (!chain) return;
    const { context, input, leveler, volume } = chain;
    input.disconnect();
    if (leveler) {
        chain.leveler = null;
        leveler.disconnect();
        leveler.port.postMessage("stop");
    }
    if (!isEnabled) {
        input.connect(volume);
        return;
    }
    // A processor that threw can only output silence. Keep the context and
    // its permanent media sources, but give each attempt a fresh processor.
    try {
        const node = new AudioWorkletNode(context, "everydashcam-leveler", {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            channelCount: 2,
            channelCountMode: "explicit",
        });
        chain.leveler = node;
        const onFailure = (event: Event): void => {
            if (chain?.leveler !== node) return;
            log.error("leveler stopped", { event: event.type });
            disableAfterFailure();
        };
        node.addEventListener("processorerror", onFailure);
        // Chromium can dispatch an error event for a process() exception.
        node.addEventListener("error", onFailure);
        input.connect(node).connect(volume);
    } catch (error) {
        log.error("could not connect leveler", { err: String(error) });
        disableAfterFailure();
    }
}

async function createChain(): Promise<Chain> {
    const context = new AudioContext({ latencyHint: "balanced" });
    try {
        await context.audioWorklet.addModule(levelerWorkletUrl);
        // The first volume target ramps in. Starting at unity would play a
        // loud transient when the user enables the leveler mid-clip.
        const volume = new GainNode(context, { gain: 0 });
        volume.connect(context.destination);
        return { context, input: new GainNode(context), leveler: null, volume };
    } catch (error) {
        void context.close().catch(() => {});
        throw error;
    }
}

/** Builds the chain once, then gets its context running. Elements are adopted
 *  only while it runs: one attached to a suspended context would go silent. */
function startAutoVolume(): void {
    if (isStarting) return;
    isStarting = true;
    createChain()
        .then((created) => {
            chain = created;
            connectLeveler();
            created.context.addEventListener("statechange", () => {
                if (created.context.state === "running") applyAudioRouting();
                syncContext();
            });
            applyAudioRouting();
            syncContext();
            subscribers.emit();
        })
        .catch((error: unknown) => {
            log.error("could not start", { err: String(error) });
            disableAfterFailure();
        })
        .finally(() => {
            isStarting = false;
        });
}

/** Bypass processing on adopted elements and leave other elements native. */
function disableAfterFailure(): void {
    if (!isEnabled) return;
    isEnabled = false;
    connectLeveler();
    applyAudioRouting();
    subscribers.emit();
    notify({ severity: "warn", messageKey: "player.autoVolume.error" });
}

// The sound can come from a slave or the freshly promoted preload slot.
// Follow that physical element, including after switching to bypass.
let source: HTMLVideoElement | null = null;
let suspendTimer: ReturnType<typeof setTimeout> | null = null;
const IDLE_DELAY_MS = 350;

function followSource(v: HTMLVideoElement): void {
    if (v === source) return;
    for (const event of ["play", "pause", "ended", "emptied"]) {
        source?.removeEventListener(event, syncContext);
        v.addEventListener(event, syncContext);
    }
    source = v;
}

function needsAudio(): boolean {
    return !!source && !source.paused && !source.ended && !source.muted && (isEnabled || elementGains.has(source));
}

/** Let the limiter drain and short clip handoffs finish before suspending.
 * An adopted element needs the context even with the leveler off. */
function syncContext(): void {
    if (!chain) return;
    const { context } = chain;
    if (needsAudio()) {
        if (suspendTimer) clearTimeout(suspendTimer);
        suspendTimer = null;
        resumeContext(context);
    } else if (!suspendTimer && context.state === "running") {
        suspendTimer = setTimeout(() => {
            suspendTimer = null;
            if (!needsAudio() && context.state === "running") {
                void context
                    .suspend()
                    .catch((error: unknown) => log.warn("could not suspend audio", { err: String(error) }));
            }
        }, IDLE_DELAY_MS);
    }
}

let isAwaitingGesture = false;

/** Browsers start (and after an interruption restart) audio only on a user
 *  gesture, so retry on the next one when the context stays suspended. */
function resumeContext(context: AudioContext): void {
    if (context.state === "running" || context.state === "closed") return;
    void context.resume().catch(() => {});
    if (isAwaitingGesture) return;
    isAwaitingGesture = true;
    const retry = (): void => {
        isAwaitingGesture = false;
        document.removeEventListener("pointerup", retry, true);
        document.removeEventListener("keydown", retry, true);
        syncContext();
    };
    document.addEventListener("pointerup", retry, true);
    document.addEventListener("keydown", retry, true);
}
