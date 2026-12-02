import { constants as zlibConstants, gzipSync, zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { decodePortableHtml } from "../../scripts/_portable-content.mjs";
import { crc32Hex, encodeBase122 } from "./payload-codec.mjs";

function compressedGzip(html: string): string {
    return `<!doctype html><script id="dc-portable-payload" type="application/gzip">${gzipSync(html).toString("base64")}</script>`;
}

function compressedZstd(html: string): string {
    const raw = Buffer.from(html, "utf8");
    const zstd = zstdCompressSync(raw, {
        params: { [zlibConstants.ZSTD_c_compressionLevel]: 19, [zlibConstants.ZSTD_c_checksumFlag]: 1 },
    });
    const integrity = `${crc32Hex(zstd)}-${crc32Hex(raw)}`;
    return `<!doctype html><script id="dc-portable-payload" type="application/zstd+base122" data-integrity="${integrity}">${encodeBase122(zstd)}</script>`;
}

describe("portable content inspection", () => {
    it("preserves legacy portable and hosted HTML without a payload element", () => {
        const html = '<!doctype html><html lang="ru"><script>const title="Карта 🚗";</script></html>';
        expect(decodePortableHtml(html)).toBe(html);
    });

    it.each([
        ["zstd+base122", compressedZstd],
        ["legacy gzip+base64", compressedGzip],
    ])("decodes the complete logical document with exact Unicode and line endings (%s)", (_label, pack) => {
        const html =
            '<!doctype html><html lang="ru"><style>body::before{content:"日本語 🚗"}</style>\r\n' +
            '<script type="application/json" id="dc-i18n">{"label":"Карта"}</script>' +
            '<a href="https://example.invalid/ru/">Open</a><script type="module">const text="<\\/script>";</script></html>';
        const outer = pack(html);
        expect(outer).not.toContain("example.invalid");
        expect(decodePortableHtml(outer)).toBe(html);
    });

    it("reads reordered attributes and surrounding newline whitespace for both formats", () => {
        const html = "<!doctype html><title>Portable</title>";
        const gzipEncoded = gzipSync(html).toString("base64");
        expect(
            decodePortableHtml(
                `<script type='application/gzip' data-edition='portable' id='dc-portable-payload'>\n${gzipEncoded}\n</script>`,
            ),
        ).toBe(html);

        const raw = Buffer.from(html, "utf8");
        const zstd = zstdCompressSync(raw);
        const integrity = `${crc32Hex(zstd)}-${crc32Hex(raw)}`;
        const b122 = encodeBase122(zstd);
        expect(
            decodePortableHtml(
                `<script data-integrity='${integrity}' type='application/zstd+base122' id='dc-portable-payload'>\n${b122}\n</script>`,
            ),
        ).toBe(html);
    });

    it("preserves a significant trailing ASCII space in Base122 payloads when stripping surrounding newlines", () => {
        // Zstd frames always start with magic 0x28 (first 7 bits = 0x14, never 0x20),
        // so construct a real zstd payload whose Base122 output deterministically ends with " ".
        let html = "";
        let raw = Buffer.alloc(0);
        let zstd = Buffer.alloc(0);
        let b122 = "";
        for (let n = 0; n < 2000; n++) {
            html = `<!doctype html><title>Space edge ${n}</title>`;
            raw = Buffer.from(html, "utf8");
            zstd = zstdCompressSync(raw, { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } });
            b122 = encodeBase122(zstd);
            if (b122.endsWith(" ")) break;
        }
        expect(b122.endsWith(" "), "fixture ends with a significant ASCII space").toBe(true);
        const integrity = `${crc32Hex(zstd)}-${crc32Hex(raw)}`;
        expect(
            decodePortableHtml(
                `<script id="dc-portable-payload" type="application/zstd+base122" data-integrity="${integrity}">\r\n${b122}\n</script>`,
            ),
        ).toBe(html);
    });

    it.each([
        '<div id="dc-portable-payload">missing script</div>',
        '<script id="dc-portable-payload" type="application/json">AAAA</script>',
        '<script id="dc-portable-payload" type="application/gzip"></script>',
        '<script id="dc-portable-payload" type="application/gzip">%%%invalid%%%</script>',
        '<script id="dc-portable-payload" type="application/gzip">AB==</script>',
        '<script id="dc-portable-payload" type="application/zstd+base122">AAAA</script>',
        '<script id="dc-portable-payload" type="application/zstd+base122" data-integrity="00000000-00000000"></script>',
        '<script id="dc-portable-payload" type="application/zstd+base122" data-integrity="bad">AAAA</script>',
        `${compressedZstd("first")}${compressedZstd("second")}`,
        `${compressedGzip("first")}${compressedGzip("second")}`,
    ])("rejects malformed wrappers instead of silently treating them as legacy HTML: %s", (html) => {
        expect(() => decodePortableHtml(html)).toThrow();
    });

    it("rejects corrupted checksums, truncated streams, and invalid UTF-8 for both formats", () => {
        const gzip = gzipSync("valid HTML");
        const truncatedGzip = gzip.subarray(0, gzip.length - 4).toString("base64");
        expect(() =>
            decodePortableHtml(`<script id="dc-portable-payload" type="application/gzip">${truncatedGzip}</script>`),
        ).toThrow();
        const invalidUtf8Gzip = gzipSync(Buffer.from([0xff])).toString("base64");
        expect(() =>
            decodePortableHtml(`<script id="dc-portable-payload" type="application/gzip">${invalidUtf8Gzip}</script>`),
        ).toThrow();

        const raw = Buffer.from("valid HTML", "utf8");
        const zstd = zstdCompressSync(raw, { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } });
        const integrity = `${crc32Hex(zstd)}-${crc32Hex(raw)}`;
        const flipped = Buffer.from(zstd);
        flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 1;
        expect(() =>
            decodePortableHtml(
                `<script id="dc-portable-payload" type="application/zstd+base122" data-integrity="${integrity}">${encodeBase122(flipped)}</script>`,
            ),
        ).toThrow(/checksum mismatch/);

        const truncatedZstd = zstd.subarray(0, zstd.length - 4);
        const truncIntegrity = `${crc32Hex(truncatedZstd)}-${crc32Hex(raw)}`;
        expect(() =>
            decodePortableHtml(
                `<script id="dc-portable-payload" type="application/zstd+base122" data-integrity="${truncIntegrity}">${encodeBase122(truncatedZstd)}</script>`,
            ),
        ).toThrow();

        const invalidUtf8Raw = Buffer.from([0xff]);
        const invalidUtf8Zstd = zstdCompressSync(invalidUtf8Raw);
        const invalidIntegrity = `${crc32Hex(invalidUtf8Zstd)}-${crc32Hex(invalidUtf8Raw)}`;
        expect(() =>
            decodePortableHtml(
                `<script id="dc-portable-payload" type="application/zstd+base122" data-integrity="${invalidIntegrity}">${encodeBase122(invalidUtf8Zstd)}</script>`,
            ),
        ).toThrow();
    });
});
