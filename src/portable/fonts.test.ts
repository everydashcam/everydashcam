import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEV_DICTS } from "../i18n/dev-dicts.js";
import { LANGS } from "../i18n/languages.js";
import {
    _resetPortableFontSpecsForTests,
    loadFontsIntoScope,
    registerPortableFontSpecs,
} from "../transcode/worker-fonts.js";
import { filterAndInlinePortableFontCss, portableFontPathsForLocale } from "../../vite-plugins/portable-fonts.js";
import { collectDocumentFontSpecs } from "./fonts.js";

function parseUnicodeRanges(rangeList: string): Array<[number, number]> {
    return rangeList.split(",").map((part) => {
        const cleaned = part.trim().replace(/^U\+/i, "");
        if (cleaned.includes("-")) {
            const [start, end] = cleaned.split("-").map((hex) => Number.parseInt(hex, 16));
            return [start!, end!];
        }
        const value = Number.parseInt(cleaned, 16);
        return [value, value];
    });
}

function inRanges(codePoint: number, ranges: ReadonlyArray<readonly [number, number]>): boolean {
    return ranges.some(([start, end]) => codePoint >= start && codePoint <= end);
}

afterEach(() => {
    _resetPortableFontSpecsForTests();
    vi.unstubAllGlobals();
});

describe("portable fonts", () => {
    it("covers every Inter-representable UI glyph across all shipped locales", () => {
        const fontsCss = readFileSync(resolve("src/styles/fonts.css"), "utf8");
        const rangesByPath = new Map<string, Array<[number, number]>>();
        for (const match of fontsCss.matchAll(/@font-face\s*\{([^}]*)\}/g)) {
            const block = match[1]!;
            const url = block.match(/url\("(\/fonts\/inter-var-[^"]+\.woff2)"\)/)?.[1];
            const range = block.match(/unicode-range:\s*([^;]+);/s)?.[1];
            if (url && range) rangesByPath.set(url, parseUnicodeRanges(range));
        }
        const allInterRanges = [...rangesByPath.values()].flat();
        expect(allInterRanges.length).toBeGreaterThan(0);

        for (const { code: locale } of LANGS) {
            const allowed = portableFontPathsForLocale(locale);
            const keptRanges = [...rangesByPath.entries()]
                .filter(([path]) => allowed.has(path))
                .flatMap(([, ranges]) => ranges);
            const text = Object.values(DEV_DICTS[locale]).join("");
            const missing = new Set<string>();
            for (const ch of text) {
                const cp = ch.codePointAt(0)!;
                if (inRanges(cp, allInterRanges) && !inRanges(cp, keptRanges)) {
                    missing.add(`${ch}(U+${cp.toString(16).toUpperCase()})`);
                }
            }
            expect([...missing], `missing glyphs for locale ${locale}`).toEqual([]);
        }
    });

    it("filters unused @font-face subsets and inlines only locale-required fonts", () => {
        const css = `${readFileSync(resolve("src/styles/fonts.css"), "utf8")}\n${readFileSync(resolve("public/brand-mark.css"), "utf8")}`;
        const inlinedPaths: string[] = [];
        const enCss = filterAndInlinePortableFontCss(css, "en", (path) => {
            inlinedPaths.push(path);
            return `data:font/woff2;base64,TEST_${path.replace(/[^a-z0-9]/gi, "_")}`;
        });
        expect(inlinedPaths.sort()).toEqual([
            "/fonts/chakra-petch-700-latin.woff2",
            "/fonts/inter-var-latin.woff2",
            "/fonts/jetbrains-mono-var-latin.woff2",
        ]);
        expect(enCss).not.toMatch(/url\([^)]*\/fonts\//);
        expect([...enCss.matchAll(/@font-face\b/g)]).toHaveLength(3);

        const ruPaths: string[] = [];
        filterAndInlinePortableFontCss(css, "ru", (path) => {
            ruPaths.push(path);
            return "data:font/woff2;base64,AA==";
        });
        expect(ruPaths.sort()).toEqual([
            "/fonts/chakra-petch-700-latin.woff2",
            "/fonts/inter-var-cyrillic.woff2",
            "/fonts/inter-var-latin.woff2",
            "/fonts/jetbrains-mono-var-cyrillic.woff2",
            "/fonts/jetbrains-mono-var-latin.woff2",
        ]);

        const plPaths: string[] = [];
        filterAndInlinePortableFontCss(css, "pl", (path) => {
            plPaths.push(path);
            return "data:font/woff2;base64,AA==";
        });
        expect(plPaths.sort()).toEqual([
            "/fonts/chakra-petch-700-latin.woff2",
            "/fonts/inter-var-latin-ext.woff2",
            "/fonts/inter-var-latin.woff2",
            "/fonts/jetbrains-mono-var-latin-ext.woff2",
            "/fonts/jetbrains-mono-var-latin.woff2",
        ]);
    });

    it("extracts embedded font-face rules from document stylesheets", () => {
        vi.stubGlobal("document", {
            styleSheets: [
                {
                    get cssRules() {
                        throw new DOMException("cross-origin", "SecurityError");
                    },
                },
                {
                    cssRules: [
                        { type: 1 },
                        {
                            type: 5,
                            style: {
                                getPropertyValue: (prop: string) =>
                                    ({
                                        "font-family": '"Inter"',
                                        "font-weight": "400 900",
                                        src: 'url("data:font/woff2;base64,d09GMg==") format("woff2")',
                                        "unicode-range": "U+0000-00FF",
                                    })[prop] ?? "",
                            },
                        },
                    ],
                },
            ],
        });
        expect(collectDocumentFontSpecs()).toEqual([
            {
                family: "Inter",
                weight: "400 900",
                url: "data:font/woff2;base64,d09GMg==",
                unicodeRange: "U+0000-00FF",
            },
        ]);
    });

    it("loads forwarded portable fonts into a worker FontFaceSet without fetching /fonts URLs", async () => {
        vi.stubGlobal("__PORTABLE__", true);
        const created: Array<{ family: string; source: string; descriptors?: FontFaceDescriptors }> = [];
        const added: string[] = [];
        vi.stubGlobal("fonts", { add: (face: { family: string }) => added.push(face.family) });
        vi.stubGlobal(
            "FontFace",
            class {
                constructor(
                    readonly family: string,
                    source: string,
                    descriptors?: FontFaceDescriptors,
                ) {
                    created.push({ family, source, descriptors });
                }
                async load() {
                    return this;
                }
            },
        );
        registerPortableFontSpecs([
            {
                family: "Inter",
                weight: "400 900",
                url: "data:font/woff2;base64,INTER",
                unicodeRange: "U+0000-00FF",
            },
            {
                family: "JetBrains Mono",
                weight: "400 700",
                url: "data:font/woff2;base64,MONO",
                unicodeRange: "U+0000-00FF",
            },
            {
                family: "Chakra Petch",
                weight: "700",
                url: "data:font/woff2;base64,CHAKRA",
            },
        ]);
        await loadFontsIntoScope([
            { family: "Inter", weight: "100 900", url: "/fonts/inter-var-latin.woff2" },
            { family: "JetBrains Mono", weight: "100 800", url: "/fonts/jetbrains-mono-var-latin.woff2" },
        ]);
        expect(created).toEqual([
            {
                family: "Inter",
                source: "url(data:font/woff2;base64,INTER)",
                descriptors: { weight: "100 900", unicodeRange: "U+0000-00FF" },
            },
            {
                family: "JetBrains Mono",
                source: "url(data:font/woff2;base64,MONO)",
                descriptors: { weight: "100 800", unicodeRange: "U+0000-00FF" },
            },
        ]);
        expect(added).toEqual(["Inter", "JetBrains Mono"]);
    });

    it("preserves caller weight 100 800 on the main thread when reusing CSS font URLs", async () => {
        vi.stubGlobal("__PORTABLE__", true);
        const created: Array<{ family: string; source: string; descriptors?: FontFaceDescriptors }> = [];
        const added: string[] = [];
        vi.stubGlobal("document", {
            fonts: { add: (face: { family: string }) => added.push(face.family) },
            styleSheets: [
                {
                    cssRules: [
                        {
                            type: 5,
                            style: {
                                getPropertyValue: (prop: string) =>
                                    ({
                                        "font-family": '"JetBrains Mono"',
                                        "font-weight": "400 700",
                                        src: 'url("data:font/woff2;base64,MONO") format("woff2")',
                                        "unicode-range": "U+0000-00FF",
                                    })[prop] ?? "",
                            },
                        },
                    ],
                },
            ],
        });
        vi.stubGlobal(
            "FontFace",
            class {
                constructor(
                    readonly family: string,
                    source: string,
                    descriptors?: FontFaceDescriptors,
                ) {
                    created.push({ family, source, descriptors });
                }
                async load() {
                    return this;
                }
            },
        );
        await loadFontsIntoScope([
            { family: "JetBrains Mono", weight: "100 800", url: "/fonts/jetbrains-mono-var-latin.woff2" },
        ]);
        expect(created).toEqual([
            {
                family: "JetBrains Mono",
                source: "url(data:font/woff2;base64,MONO)",
                descriptors: { weight: "100 800", unicodeRange: "U+0000-00FF" },
            },
        ]);
        expect(added).toEqual(["JetBrains Mono"]);
    });
});
