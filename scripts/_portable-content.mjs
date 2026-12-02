import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { crc32Hex, decodeBase122, stripPayloadLineBreaks } from "../src/portable/payload-codec.mjs";

const PAYLOAD_ID = /(?:^|\s)id\s*=\s*(?:"dc-portable-payload"|'dc-portable-payload'|dc-portable-payload(?=\s|>|$))/;
const GZIP_TYPE = /(?:^|\s)type\s*=\s*(?:"application\/gzip"|'application\/gzip'|application\/gzip(?=\s|$))/;
const ZSTD_B122_TYPE =
    /(?:^|\s)type\s*=\s*(?:"application\/zstd\+base122"|'application\/zstd\+base122'|application\/zstd\+base122(?=\s|$))/;
const INTEGRITY_ATTR =
    /(?:^|\s)data-integrity\s*=\s*(?:"([0-9a-f]{8})-([0-9a-f]{8})"|'([0-9a-f]{8})-([0-9a-f]{8})'|([0-9a-f]{8})-([0-9a-f]{8})(?=\s|$))/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Inspect logical content without changing the bytes used for publication integrity. */
export function decodePortableHtml(html) {
    const ids = html.match(new RegExp(PAYLOAD_ID.source, "g"));
    if (!ids) return html;
    const payloads = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)].filter((match) =>
        PAYLOAD_ID.test(match[1]),
    );
    if (ids.length !== 1 || payloads.length !== 1) {
        throw new Error("invalid portable payload element");
    }
    const attrs = payloads[0][1];
    const body = payloads[0][2];

    if (ZSTD_B122_TYPE.test(attrs)) {
        const integrity = INTEGRITY_ATTR.exec(attrs);
        if (!integrity) throw new Error("missing portable payload integrity");
        const expectedCompressedCrc = integrity[1] ?? integrity[3] ?? integrity[5];
        const expectedRawCrc = integrity[2] ?? integrity[4] ?? integrity[6];
        const encoded = stripPayloadLineBreaks(body);
        if (!encoded) throw new Error("empty portable zstd payload");
        const compressed = decodeBase122(encoded);
        if (crc32Hex(compressed) !== expectedCompressedCrc) {
            throw new Error("portable compressed payload checksum mismatch");
        }
        const decompressed = zstdDecompressSync(compressed);
        if (crc32Hex(decompressed) !== expectedRawCrc) {
            throw new Error("portable decompressed payload checksum mismatch");
        }
        return new TextDecoder("utf-8", { fatal: true }).decode(decompressed);
    }

    if (GZIP_TYPE.test(attrs)) {
        const encoded = body.trim();
        if (!encoded || !BASE64.test(encoded)) throw new Error("invalid portable payload base64");
        const bytes = Buffer.from(encoded, "base64");
        if (bytes.toString("base64") !== encoded) throw new Error("non-canonical portable payload base64");
        return new TextDecoder("utf-8", { fatal: true }).decode(gunzipSync(bytes));
    }

    throw new Error("unsupported portable payload type");
}
