import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { crc32Hex, decodeBase122, encodeBase122, stripPayloadLineBreaks } from "./payload-codec.mjs";

describe("portable payload codec", () => {
    it("matches Node zlib.crc32 across empty, ASCII, and binary buffers", () => {
        for (const bytes of [
            new Uint8Array(0),
            new TextEncoder().encode("123456789"),
            Uint8Array.from({ length: 256 }, (_, i) => i),
        ]) {
            const expected = (crc32(bytes) >>> 0).toString(16).padStart(8, "0");
            expect(crc32Hex(bytes)).toBe(expected);
        }
        expect(crc32Hex(new TextEncoder().encode("123456789"))).toBe("cbf43926");
    });

    it("round-trips every length from 0 to 128 and all edge-case byte patterns", () => {
        for (let len = 0; len <= 128; len++) {
            const bytes = Uint8Array.from({ length: len }, (_, i) => (i * 73 + len * 19) & 0xff);
            const encoded = encodeBase122(bytes);
            expect(decodeBase122(encoded), `length ${len}`).toEqual(bytes);
            expect(encoded).not.toMatch(/[\0\n\r"&<\\]/);
        }
        for (const fill of [0x00, 0x0a, 0x0d, 0x22, 0x26, 0x3c, 0x5c, 0x7f, 0x80, 0xff]) {
            for (const len of [1, 2, 3, 4, 5, 6, 7, 8, 9, 15, 16, 64]) {
                const bytes = new Uint8Array(len).fill(fill);
                const encoded = encodeBase122(bytes);
                expect(decodeBase122(encoded), `fill=0x${fill.toString(16)} len=${len}`).toEqual(bytes);
                expect(encoded).not.toMatch(/[\0\n\r"&<\\]/);
            }
        }
    });

    it("keeps UTF-8 encoded overhead at 8/7 (+14.3%) and valid UTF-8 on large binary input", () => {
        const bytes = new Uint8Array(65_536);
        let state = 0x12345678;
        for (let i = 0; i < bytes.length; i++) {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            bytes[i] = state >>> 24;
        }
        const encoded = encodeBase122(bytes);
        const utf8Bytes = Buffer.from(encoded, "utf8");
        expect(new TextDecoder("utf-8", { fatal: true }).decode(utf8Bytes)).toBe(encoded);
        expect(utf8Bytes.length).toBeLessThanOrEqual(Math.ceil((bytes.length * 8) / 7) + 1);
        expect(decodeBase122(encoded)).toEqual(bytes);
    });

    it("round-trips payloads starting and ending with significant ASCII spaces while stripping only CR/LF", () => {
        // 7 bytes -> 8 exact 7-bit chunks: first 7 bits = 0x20 (byte 0 = 0x40), last 7 bits = 0x20 (byte 6 = 0x20).
        const bytes = new Uint8Array([0x40, 0x11, 0x22, 0x33, 0x44, 0x55, 0x20]);
        const encoded = encodeBase122(bytes);
        expect(encoded.startsWith(" ")).toBe(true);
        expect(encoded.endsWith(" ")).toBe(true);
        expect(decodeBase122(stripPayloadLineBreaks(`\r\n${encoded}\n`))).toEqual(bytes);
    });

    it("rejects illegal characters, non-final terminators, invalid lengths, and non-zero padding", () => {
        expect(() => decodeBase122("abc<def")).toThrow(/invalid base122 character/);
        expect(() => decodeBase122("abc\ndef")).toThrow(/invalid base122 character/);
        expect(() => decodeBase122("abc\rdef")).toThrow(/invalid base122 character/);
        expect(() => decodeBase122("abc\0def")).toThrow(/invalid base122 character/);
        expect(() => decodeBase122("abc\u0085def")).toThrow(/invalid base122 code point/);
        expect(() => decodeBase122("\u0480a")).toThrow(/invalid base122 terminator/);
        expect(() => decodeBase122("a")).toThrow(/invalid base122 length/);
        // 1 byte (0x00) uses 2 chunks (14 bits): top 8 bits = 0, bottom 6 padding bits must be 0.
        // Setting the second chunk to 0x01 sets a non-zero padding bit.
        expect(() => decodeBase122(String.fromCharCode(0x0100 + 1))).toThrow(/non-canonical base122 padding/);
    });
});
