const BASE_PORTABLE_FONTS = [
    "/fonts/inter-var-latin.woff2",
    "/fonts/jetbrains-mono-var-latin.woff2",
    "/fonts/chakra-petch-700-latin.woff2",
] as const;

const LOCALE_EXTRA_FONTS: Readonly<Record<string, readonly string[]>> = {
    pl: ["/fonts/inter-var-latin-ext.woff2", "/fonts/jetbrains-mono-var-latin-ext.woff2"],
    ru: ["/fonts/inter-var-cyrillic.woff2", "/fonts/jetbrains-mono-var-cyrillic.woff2"],
};

/** Returns the self-hosted font URLs required for a single-locale portable HTML bundle. */
export function portableFontPathsForLocale(locale: string): ReadonlySet<string> {
    return new Set([...BASE_PORTABLE_FONTS, ...(LOCALE_EXTRA_FONTS[locale] ?? [])]);
}

const FONT_URL_RE = /url\((["']?)(\/fonts\/[^"')\s]+\.woff2)\1\)/g;
const FONT_FACE_BLOCK_RE = /@font-face\s*\{[^{}]*\}/g;

/**
 * Strips `@font-face` rules for font subsets unused by `locale` and inlines
 * the retained `/fonts/*.woff2` URLs through `resolveDataUrl`.
 */
export function filterAndInlinePortableFontCss(
    css: string,
    locale: string,
    resolveDataUrl: (path: string) => string,
): string {
    const allowed = portableFontPathsForLocale(locale);
    const filtered = css.replace(FONT_FACE_BLOCK_RE, (block) => {
        const urls = [...block.matchAll(FONT_URL_RE)].map((match) => match[2]!);
        if (!urls.length) return block;
        if (urls.every((url) => allowed.has(url))) return block;
        return "";
    });
    return filtered.replace(FONT_URL_RE, (_match, _quote, path: string) => {
        if (!allowed.has(path)) {
            throw new Error(`unexpected portable font reference outside @font-face: ${path}`);
        }
        return `url("${resolveDataUrl(path)}")`;
    });
}
