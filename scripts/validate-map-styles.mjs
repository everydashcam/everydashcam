#!/usr/bin/env node
// Pre-flight check for the self-hosted style.json files in public/styles/.
// MapLibre throws at runtime for issues the style-spec validator misses
// (e.g. sprite URL must be absolute). Run after any edit to public/styles/.
//
//   node scripts/validate-map-styles.mjs

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { validateStyleMin } from "@maplibre/maplibre-gl-style-spec";
import { createMapStyleVariant, MAP_SDF_ICONS, MAP_STYLE_VARIANTS } from "./_map-style-palettes.mjs";
import { updateOpenMapTilesRoadLayers } from "./_map-road-layers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const THEMES = ["light", ...MAP_STYLE_VARIANTS];

let failed = 0;
// MapLibre ignores icon-color and halos on bitmap atlas entries.
for (const scale of ["", "@2x"]) {
    const rel = `public/styles/sprite/sprite${scale}.json`;
    const atlas = JSON.parse(await readFile(resolve(ROOT, rel), "utf8"));
    for (const id of MAP_SDF_ICONS) {
        if (atlas[id]?.sdf !== true) {
            console.error(`[${rel}] recolored icon must be SDF: ${id}`);
            failed++;
        }
    }
}

const light = JSON.parse(await readFile(resolve(ROOT, "public/styles/light.json"), "utf8"));
if (JSON.stringify(light) !== JSON.stringify(updateOpenMapTilesRoadLayers(light))) {
    console.error("[public/styles/light.json] stale generated roads; run node scripts/build-map-styles.mjs");
    failed++;
}

for (const theme of THEMES) {
    const rel = `public/styles/${theme}.json`;
    const path = resolve(ROOT, rel);
    const raw = await readFile(path, "utf8");
    const style = JSON.parse(raw);

    if (theme !== "light") {
        if (JSON.stringify(style) !== JSON.stringify(createMapStyleVariant(light, theme))) {
            console.error(`[${rel}] stale generated palette; run node scripts/build-map-styles.mjs`);
            failed++;
        }
    }

    // 1) Spec validation - paint property names, expression shapes, etc.
    const specErrors = validateStyleMin(style);
    for (const e of specErrors) {
        console.error(`[${rel}] spec: ${e.message}`);
        failed++;
    }

    // 2) URL constraints. MapLibre rejects relative URLs at runtime
    //    ("must be absolute"). We allow:
    //      - https?:// : works as-is.
    //      - /path     : same-origin absolute path; loadMapStyle resolves
    //                    these against location.origin before handing the
    //                    style to MapLibre.
    //    Anything else (./foo, foo, http://foo with no host) is rejected.
    for (const field of ["sprite", "glyphs"]) {
        const v = style[field];
        if (typeof v !== "string") continue;
        if (!/^https?:\/\//.test(v) && !v.startsWith("/")) {
            console.error(`[${rel}] ${field} must be absolute URL or absolute path starting with "/", got: ${v}`);
            failed++;
        }
    }
}

if (failed > 0) {
    console.error(`\nvalidate-map-styles: ${failed} issue(s)`);
    process.exit(1);
}
console.log("validate-map-styles: ok");
