import type { FontSpec } from "../transcode/worker-fonts.js";

const DATA_FONT_URL_RE = /url\(["']?(data:font\/woff2;base64,[A-Za-z0-9+/=]+)["']?\)/;

function unquoteFontFamily(value: string): string {
    return value.trim().replace(/^["']|["']$/g, "");
}

/**
 * Extracts embedded `@font-face` data URLs from the portable document's inline
 * stylesheets so workers reuse the single CSS copy instead of bundling duplicates.
 */
export function collectDocumentFontSpecs(): FontSpec[] {
    if (typeof document === "undefined" || !document.styleSheets) return [];
    const specs: FontSpec[] = [];
    for (const sheet of Array.from(document.styleSheets)) {
        let rules: CSSRuleList;
        try {
            rules = sheet.cssRules;
        } catch {
            continue;
        }
        for (const rule of Array.from(rules)) {
            // CSSRule.FONT_FACE_RULE === 5 (check numerically so JSDOM/minimal environments work too).
            if (rule.type !== 5) continue;
            const style = (rule as CSSFontFaceRule).style;
            const family = unquoteFontFamily(style.getPropertyValue("font-family"));
            const src = style.getPropertyValue("src");
            const match = DATA_FONT_URL_RE.exec(src);
            if (!family || !match?.[1]) continue;
            const weight = style.getPropertyValue("font-weight").trim() || "400";
            const unicodeRange = style.getPropertyValue("unicode-range").trim() || undefined;
            specs.push({ family, weight, url: match[1], ...(unicodeRange ? { unicodeRange } : {}) });
        }
    }
    return specs;
}
