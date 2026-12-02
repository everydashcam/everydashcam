import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expression, featureFilter, type StyleSpecification } from "@maplibre/maplibre-gl-style-spec";
import { describe, expect, it } from "vitest";
import { buildPortableMapAssets, decodeRgbaPng } from "../../vite-plugins/portable-sprites.js";

const ALL_STYLES = ["light", "dark", "la-92", "miami-86", "tuner-04", "neon"] as const;

function decodeDataUrl(url: string): Buffer {
    const idx = url.indexOf(",");
    expect(idx).toBeGreaterThan(0);
    return Buffer.from(url.slice(idx + 1), "base64");
}

describe("portable map sprites", () => {
    const assets = buildPortableMapAssets();

    it("resolves every style icon and road shield against the trimmed 1x and 2x atlases", () => {
        for (const scale of ["", "@2x"] as const) {
            const origAtlas = JSON.parse(
                readFileSync(resolve(`public/styles/sprite/sprite${scale}.json`), "utf8"),
            ) as Record<string, unknown>;
            const origImages = Object.keys(origAtlas);
            const atlas = JSON.parse(
                decodeDataUrl(assets[`dcasset://assets/sprite${scale}.json`]!).toString("utf8"),
            ) as Record<string, unknown>;
            const images = Object.keys(atlas);
            expect(images.length, `trimmed ${scale || "1x"} atlas keeps only used icons`).toBeLessThan(40);

            for (const theme of ALL_STYLES) {
                const style = JSON.parse(
                    readFileSync(resolve(`public/styles/${theme}.json`), "utf8"),
                ) as StyleSpecification;

                for (const [id, network] of [
                    ["highway-shield-non-us", "de:national"],
                    ["highway-shield-us-interstate", "us-interstate"],
                    ["road_shield_us", "us-highway"],
                    ["road_shield_us", "us-state"],
                ] as const) {
                    const layer = style.layers.find((candidate) => candidate.id === id);
                    if (layer?.type !== "symbol") throw new Error(`missing layer ${id}`);
                    const expr = expression.createExpression(layer.layout?.["icon-image"], "road shield");
                    if (expr.result !== "success") throw new Error("invalid road shield expression");
                    for (let length = 1; length <= 6; length++) {
                        const feature = {
                            type: 2 as const,
                            properties: { network, ref: "1".repeat(length), ref_length: length },
                        };
                        expect(featureFilter(layer.filter, layer.id).filter({ zoom: 16 }, feature)).toBe(true);
                        const expected = String(expr.value.evaluate({ zoom: 16 }, feature, {}, undefined, origImages));
                        const actual = String(expr.value.evaluate({ zoom: 16 }, feature, {}, undefined, images));
                        expect(actual, `${theme} ${scale} ${network}_${length}`).toBe(expected);
                        expect(images, `${theme} ${scale} ${network}_${length}`).toContain(actual);
                    }
                }

                for (const literal of ["airport_11", "arrow", "circle_11_black"]) {
                    expect(images, `${theme} ${scale} ${literal}`).toContain(literal);
                }
            }
        }
    });

    it("preserves pixel-identical RGBA bytes for every retained icon while shrinking the PNGs", () => {
        for (const scale of ["", "@2x"] as const) {
            const origJson = JSON.parse(
                readFileSync(resolve(`public/styles/sprite/sprite${scale}.json`), "utf8"),
            ) as Record<string, { x: number; y: number; width: number; height: number; pixelRatio: number }>;
            const origPngBytes = readFileSync(resolve(`public/styles/sprite/sprite${scale}.png`));
            const origPng = decodeRgbaPng(origPngBytes);

            const trimmedJson = JSON.parse(
                decodeDataUrl(assets[`dcasset://assets/sprite${scale}.json`]!).toString("utf8"),
            ) as Record<string, { x: number; y: number; width: number; height: number; pixelRatio: number }>;
            const trimmedPngBytes = decodeDataUrl(assets[`dcasset://assets/sprite${scale}.png`]!);
            const trimmedPng = decodeRgbaPng(trimmedPngBytes);

            // Massive lossless reduction vs full 264-icon sprite sheet.
            expect(trimmedPngBytes.length, `${scale || "1x"} trimmed PNG size`).toBeLessThan(
                origPngBytes.length * 0.25,
            );

            for (const [key, entry] of Object.entries(trimmedJson)) {
                const orig = origJson[key];
                expect(orig, `source metadata for ${key}`).toBeDefined();
                expect(entry.width).toBe(orig!.width);
                expect(entry.height).toBe(orig!.height);
                expect(entry.pixelRatio).toBe(orig!.pixelRatio);
                for (let row = 0; row < entry.height; row++) {
                    const origStart = ((orig!.y + row) * origPng.width + orig!.x) * 4;
                    const trimmedStart = ((entry.y + row) * trimmedPng.width + entry.x) * 4;
                    const origRow = origPng.data.subarray(origStart, origStart + entry.width * 4);
                    const trimmedRow = trimmedPng.data.subarray(trimmedStart, trimmedStart + entry.width * 4);
                    expect(Buffer.compare(origRow, trimmedRow), `${scale} ${key} row ${row}`).toBe(0);
                }
            }
        }
    });
});
