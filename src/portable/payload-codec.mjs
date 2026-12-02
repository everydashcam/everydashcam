// Compact HTML-safe Base122 codec and IEEE 802.3 CRC-32 for portable payloads.
//
// Why Base122 over Base64: Base64 adds +33.3% to already-compressed bytes.
// Packing 7 bits per 1-byte ASCII character and folding each escaped 7-bit
// value together with the following 7-bit chunk into a single 2-byte UTF-8
// code point (U+0100..U+047F) keeps overhead at 8/7 (+14.3%) while avoiding
// every character that HTML5 script tokenization or input preprocessing can
// alter (\0, \n, \r, <) as well as quotes, ampersands and backslashes.

const ILLEGAL_CHARS = [0x00, 0x0a, 0x0d, 0x22, 0x26, 0x3c, 0x5c];
const ILLEGAL_INDEX = new Int8Array(128).fill(-1);
for (let i = 0; i < ILLEGAL_CHARS.length; i++) {
    ILLEGAL_INDEX[ILLEGAL_CHARS[i]] = i;
}

const PAIR_ESCAPE_BASE = 0x0100; // U+0100..U+047F: (illegalIdx << 7) | next7
const PAIR_ESCAPE_MAX = PAIR_ESCAPE_BASE + (ILLEGAL_CHARS.length << 7) - 1;
const FINAL_ESCAPE_BASE = 0x0480; // U+0480..U+0486: lone trailing illegal 7-bit chunk
const FINAL_ESCAPE_MAX = FINAL_ESCAPE_BASE + ILLEGAL_CHARS.length - 1;

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
    let c = i;
    for (let bit = 0; bit < 8; bit++) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    CRC32_TABLE[i] = c >>> 0;
}

/** Strips only leading/trailing CR/LF around a Base122 payload, preserving significant 0x20 spaces. */
export function stripPayloadLineBreaks(text) {
    return text.replace(/^[\r\n]+|[\r\n]+$/g, "");
}

/** Computes standard IEEE 802.3 CRC-32 and formats it as 8 lowercase hex digits. */
export function crc32Hex(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
        crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

/** Encodes raw bytes into canonical HTML-<script>-safe UTF-8 Base122 text. */
export function encodeBase122(bytes) {
    if (bytes.length === 0) return "";
    const totalChunks = Math.ceil((bytes.length * 8) / 7);
    const chunks = new Uint8Array(totalChunks);
    let bitBuf = 0;
    let bitCount = 0;
    let outIdx = 0;
    for (let i = 0; i < bytes.length; i++) {
        bitBuf = (bitBuf << 8) | bytes[i];
        bitCount += 8;
        while (bitCount >= 7) {
            bitCount -= 7;
            chunks[outIdx++] = (bitBuf >>> bitCount) & 0x7f;
        }
    }
    if (bitCount > 0) {
        chunks[outIdx++] = (bitBuf << (7 - bitCount)) & 0x7f;
    }

    const codeUnits = new Uint16Array(totalChunks);
    let unitCount = 0;
    for (let i = 0; i < totalChunks; i++) {
        const value = chunks[i];
        const illegal = ILLEGAL_INDEX[value];
        if (illegal === -1) {
            codeUnits[unitCount++] = value;
        } else if (i + 1 < totalChunks) {
            const next = chunks[++i];
            codeUnits[unitCount++] = PAIR_ESCAPE_BASE + (illegal << 7) + next;
        } else {
            codeUnits[unitCount++] = FINAL_ESCAPE_BASE + illegal;
        }
    }

    const parts = [];
    const sliceSize = 16_384;
    for (let i = 0; i < unitCount; i += sliceSize) {
        parts.push(String.fromCharCode(...codeUnits.subarray(i, Math.min(unitCount, i + sliceSize))));
    }
    return parts.join("");
}

/** Decodes canonical Base122 text back into raw bytes, rejecting malformed or non-canonical input. */
export function decodeBase122(encoded) {
    if (encoded.length === 0) return new Uint8Array(0);
    let totalChunks = 0;
    for (let i = 0; i < encoded.length; i++) {
        const code = encoded.charCodeAt(i);
        if (code < 0x80) {
            if (ILLEGAL_INDEX[code] !== -1) throw new Error("invalid base122 character");
            totalChunks += 1;
        } else if (code >= PAIR_ESCAPE_BASE && code <= PAIR_ESCAPE_MAX) {
            totalChunks += 2;
        } else if (code >= FINAL_ESCAPE_BASE && code <= FINAL_ESCAPE_MAX) {
            if (i !== encoded.length - 1) throw new Error("invalid base122 terminator position");
            totalChunks += 1;
        } else {
            throw new Error("invalid base122 code point");
        }
    }
    if (totalChunks % 8 === 1) throw new Error("invalid base122 length");

    const out = new Uint8Array(Math.floor((totalChunks * 7) / 8));
    let outIdx = 0;
    let bitBuf = 0;
    let bitCount = 0;
    const push7 = (chunk) => {
        bitBuf = (bitBuf << 7) | chunk;
        bitCount += 7;
        if (bitCount >= 8) {
            bitCount -= 8;
            out[outIdx++] = (bitBuf >>> bitCount) & 0xff;
        }
    };

    for (let i = 0; i < encoded.length; i++) {
        const code = encoded.charCodeAt(i);
        if (code < 0x80) {
            push7(code);
        } else if (code <= PAIR_ESCAPE_MAX) {
            const packed = code - PAIR_ESCAPE_BASE;
            push7(ILLEGAL_CHARS[packed >>> 7]);
            push7(packed & 0x7f);
        } else {
            push7(ILLEGAL_CHARS[code - FINAL_ESCAPE_BASE]);
        }
    }
    if (bitCount > 0 && (bitBuf & ((1 << bitCount) - 1)) !== 0) {
        throw new Error("non-canonical base122 padding");
    }
    return out;
}
