// Loading self-hosted fonts into a canvas-drawing scope (overlay text, watermark).
//
// In a Worker there is no `document` and the main thread's CSS @font-face does
// NOT apply, so `self.fonts` (FontFaceSet) starts empty and canvas text falls
// back to a system font. We construct FontFace objects from the self-hosted
// woff2 files and add them to the scope's font set. Runs the same on the main
// thread (harmless next to the CSS faces). Shared by overlay-styles.ts and
// watermark.ts so there is one worker-font path, not two.

import { createLogger } from "../log.js";
import { collectDocumentFontSpecs } from "../portable/fonts.js";

const log = createLogger("transcode:fonts");

const FONT_LOAD_TIMEOUT_MS = 5_000;

export interface FontSpec {
    family: string;
    /** CSS weight descriptor - a single weight ("700") or a variable range ("100 900"). */
    weight: string;
    /** Stable public/ URL, served at origin root by Vite (unhashed), or embedded data URL in portable workers. */
    url: string;
    /** Optional CSS unicode-range descriptor so multi-subset worker faces do not shadow each other. */
    unicodeRange?: string;
}

let portableFontSpecs: readonly FontSpec[] = [];

/** Registers CSS-extracted embedded font specs in a portable worker scope. */
export function registerPortableFontSpecs(specs: readonly FontSpec[]): void {
    portableFontSpecs = specs;
}

/** Clears registered portable font specs between unit tests. */
export function _resetPortableFontSpecsForTests(): void {
    portableFontSpecs = [];
}

function normalizeFamily(name: string): string {
    return name.trim().replace(/^["']|["']$/g, "");
}

async function awaitFontLoadWithTimeout(promise: Promise<FontFace>): Promise<FontFace> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        // FontFace.load has no timeout or cancellation API. A stalled
        // request must release the exporter to its system-font fallback.
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("font load timed out")), FONT_LOAD_TIMEOUT_MS);
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

/**
 * Registers `specs` into the current scope's FontFaceSet (worker: self.fonts;
 * main thread: document.fonts) and resolves once they have loaded. Defensive
 * throughout: a missing FontFaceSet, a missing FontFace constructor (very old
 * engines), or a failed fetch each degrade to the ctx.font system fallback
 * rather than throwing - burned-in text (overlays, watermark) is cosmetic and
 * must not block an export. Cancellation still propagates.
 */
export async function loadFontsIntoScope(specs: readonly FontSpec[]): Promise<void> {
    const fontsApi: FontFaceSet | undefined =
        typeof document !== "undefined" ? document.fonts : (globalThis as { fonts?: FontFaceSet }).fonts;
    const FontFaceCtor = (globalThis as { FontFace?: typeof FontFace }).FontFace;
    if (!fontsApi || typeof FontFaceCtor !== "function") {
        log.info("FontFace API unavailable, using system-font fallback");
        return;
    }

    // Portable keeps one locale-filtered copy of fonts in the document <style>.
    // Reuse those embedded data URLs (from document.styleSheets on the main
    // thread, or forwarded by the page in workers) while preserving the caller's
    // requested weight range (e.g. JetBrains Mono "100 800" for bold overlays,
    // wider than CSS's "400 700" UI rule).
    if (__PORTABLE__) {
        const requestedWeightByFamily = new Map<string, string>();
        for (const spec of specs) {
            requestedWeightByFamily.set(normalizeFamily(spec.family), spec.weight);
        }
        const sourceSpecs = typeof document !== "undefined" ? collectDocumentFontSpecs() : portableFontSpecs;
        const resolved = sourceSpecs
            .filter((spec) => requestedWeightByFamily.has(normalizeFamily(spec.family)))
            .map((spec) => ({
                ...spec,
                weight: requestedWeightByFamily.get(normalizeFamily(spec.family)) ?? spec.weight,
            }));
        if (resolved.length > 0 || typeof document === "undefined") {
            specs = resolved;
        } else {
            const matchingFaces: FontFace[] = [];
            fontsApi.forEach((face) => {
                if (requestedWeightByFamily.has(normalizeFamily(face.family))) matchingFaces.push(face);
            });
            await Promise.all(
                matchingFaces.map(async (face) => {
                    try {
                        await awaitFontLoadWithTimeout(face.load());
                    } catch (err) {
                        if (err instanceof Error && err.name === "AbortError") throw err;
                        log.info("font load failed, using fallback", {
                            family: face.family,
                            err: err instanceof Error ? err.message : String(err),
                        });
                    }
                }),
            );
            return;
        }
    }

    await Promise.all(
        specs.map(async (spec) => {
            try {
                const descriptors: FontFaceDescriptors = {
                    weight: spec.weight,
                    ...(spec.unicodeRange ? { unicodeRange: spec.unicodeRange } : {}),
                };
                const face = new FontFaceCtor(spec.family, `url(${spec.url})`, descriptors);
                await awaitFontLoadWithTimeout(face.load());
                // Do not register a timed-out face later: that would change text
                // metrics halfway through the exported clip.
                fontsApi.add(face);
            } catch (err) {
                if (err instanceof Error && err.name === "AbortError") throw err;
                log.info("font load failed, using fallback", {
                    family: spec.family,
                    err: err instanceof Error ? err.message : String(err),
                });
            }
        }),
    );
}
