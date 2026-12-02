#!/usr/bin/env node
import { decryptLigoGps } from "../src/parsers/internal/ligogps-cipher.ts";
import { box, findBox, fourCC, iterBoxes, u32be, walkPath } from "./_mp4-fixture.mjs";
// Anonymize CARCAM 4CH 360-WiFi MP4 into a public-safe fixture:
// 1. Parse the MP4 -> find the meta-track with LigoGPS samples (sampleSize ~184).
// 2. Take the first N samples, decrypt each, replace lat/lon/datetime with a
//    sentinel in the decoded ASCII, re-encrypt via the plain 0xc0 4-byte branch
//    (identity XOR with 0x20, see internal/ligogps.ts).
// 3. Pre-SKIP preamble (30 bytes) - lat double + lon double + datetime
//    metadata - zeroed out (the parser ignores it, but the binary still
//    carries PII).
// 4. Pack into a minimal MP4 with a single meta-track and a rebuilt
//    sample table.
//
// Usage:
//   node scripts/anonymize-carcam-mp4.mjs <input.mp4> <output.mp4> [numSamples]

import { openSync, readSync, closeSync, statSync, writeFileSync } from "node:fs";

const SCAN_HEAD_LIMIT = 16 << 20;

// ===== LigoGPS encrypt =====

// Encode bytes -> encrypted body. Uses the b=0xc0 4-byte branch:
// all masks are zero when b=0xc0, so output[i] = input[i] ^ 0x20.
// Pad input to a multiple of 4 bytes.
function encodeLigoGps(bytes) {
    const pad = (4 - (bytes.length % 4)) % 4;
    const padded = pad === 0 ? bytes : Buffer.concat([bytes, Buffer.alloc(pad)]);
    const out = [];
    for (let i = 0; i < padded.length; i += 4) {
        out.push(0xc0);
        out.push(padded[i] ^ 0x20);
        out.push(padded[i + 1] ^ 0x20);
        out.push(padded[i + 2] ^ 0x20);
        out.push(padded[i + 3] ^ 0x20);
    }
    return Buffer.from(out);
}

function findLigoGpsChunkOffset(payload) {
    const magic = Buffer.from("LIGOGPSINFO");
    const i = payload.indexOf(magic);
    if (i < 0) return null;
    const chunkStart = i + 0x14;
    if (chunkStart + 8 > payload.length) return null;
    if (
        payload[chunkStart] !== 0x23 ||
        payload[chunkStart + 1] !== 0x23 ||
        payload[chunkStart + 2] !== 0x23 ||
        payload[chunkStart + 3] !== 0x23
    )
        return null;
    return chunkStart;
}

// ===== Sample-table walker =====

function readSamples(buf, trak) {
    const stbl = walkPath(buf, trak, "mdia", "minf", "stbl");
    if (!stbl) return null;
    const stsz = findBox(buf, stbl.payloadStart, stbl.end, "stsz");
    const stco = findBox(buf, stbl.payloadStart, stbl.end, "stco") ?? findBox(buf, stbl.payloadStart, stbl.end, "co64");
    if (!stsz || !stco) return null;
    const fixedSize = buf.readUInt32BE(stsz.payloadStart + 4);
    const sampleCount = buf.readUInt32BE(stsz.payloadStart + 8);
    const isCo64 = stco.type === "co64";
    const chunkCount = buf.readUInt32BE(stco.payloadStart + 4);
    const samples = [];
    for (let i = 0; i < Math.min(sampleCount, chunkCount); i++) {
        const offBytes = stco.payloadStart + 8 + i * (isCo64 ? 8 : 4);
        const off = isCo64
            ? buf.readUInt32BE(offBytes) * 0x100000000 + buf.readUInt32BE(offBytes + 4)
            : buf.readUInt32BE(offBytes);
        const size = fixedSize > 0 ? fixedSize : buf.readUInt32BE(stsz.payloadStart + 12 + i * 4);
        samples.push({ offset: off, size });
    }
    return samples;
}

function readHandlerType(buf, trak) {
    const hdlr = walkPath(buf, trak, "mdia", "hdlr");
    if (!hdlr) return null;
    return buf.toString("ascii", hdlr.payloadStart + 8, hdlr.payloadStart + 12);
}

// ===== Anonymize sample text =====

// Replaces datetime/lat/lon/speed with a sentinel, preserving structure:
//   `\0\0\0\02025/06/07 18:06:17 N:55.123 E:33.456 25.5`
// -> `\0\0\0\02000/01/01 00:00:00 N:50.000000 E:30.000000 0.0`
function anonymizeText(decoded, recordIdx) {
    if (decoded.length < 4) return null;
    // The first 4 bytes are a binary counter that may contain 0x0a/0x0d or
    // high-bit bytes; keep them raw instead of matching with regex `.`.
    const prefix = decoded.subarray(0, 4);
    const body = Buffer.from(decoded.subarray(4)).toString("latin1");
    // Regex captures: datetime, NS, lat, EW, lon, speed.
    const m = body.match(
        /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([NS?]):(-?[.\d]+) ([EW?]):(-?[.\d]+) ([.\d]+)/,
    );
    if (!m) return null;
    // Datetime: fixed 2025-06-07 18:06:00 + recordIdx seconds (sentinel
    // trip starts at a "round" moment so it's convenient in snapshots).
    const baseDate = new Date(Date.UTC(2025, 5, 7, 18, 6, 0));
    baseDate.setUTCSeconds(baseDate.getUTCSeconds() + recordIdx);
    const yyyy = baseDate.getUTCFullYear();
    const mm = String(baseDate.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(baseDate.getUTCDate()).padStart(2, "0");
    const hh = String(baseDate.getUTCHours()).padStart(2, "0");
    const mi = String(baseDate.getUTCMinutes()).padStart(2, "0");
    const ss = String(baseDate.getUTCSeconds()).padStart(2, "0");
    // Sentinel coords - 50.0 N / 30.0 E + tiny offset per record.
    const lat = (50 + recordIdx * 0.0001).toFixed(6);
    const lon = (30 + recordIdx * 0.0001).toFixed(6);
    const speed = "10.0";
    const text = `${yyyy}/${mm}/${dd} ${hh}:${mi}:${ss} N:${lat} E:${lon} ${speed}`;
    return Buffer.concat([prefix, Buffer.from(text, "ascii")]);
}

// ===== Main =====

const [, , inputPath, outputPath, numSamplesArg] = process.argv;
if (!inputPath || !outputPath) {
    console.error("usage: anonymize-carcam-mp4.mjs <input.mp4> <output.mp4> [numSamples=3]");
    process.exit(1);
}
const numSamples = Number(numSamplesArg ?? 3);

const fd = openSync(inputPath, "r");
const stat = statSync(inputPath);
const headSz = Math.min(stat.size, SCAN_HEAD_LIMIT);
const headerBuf = Buffer.alloc(headSz);
readSync(fd, headerBuf, 0, headSz, 0);

// Find LigoGPS meta-track
const moov = findBox(headerBuf, 0, headerBuf.length, "moov");
if (!moov) {
    console.error("no moov in first 16MB");
    process.exit(1);
}

let ligoTrak = null;
let ligoSamples = null;
for (const trak of iterBoxes(headerBuf, moov.payloadStart, moov.end)) {
    if (trak.type !== "trak") continue;
    if (readHandlerType(headerBuf, trak) !== "meta") continue;
    const samples = readSamples(headerBuf, trak);
    if (!samples || samples.length === 0) continue;
    // LigoGPS meta-track: sample size ~184 bytes.
    if (samples[0].size < 64 || samples[0].size > 1024) continue;
    // Probe first sample for LIGOGPSINFO magic.
    const probe = Buffer.alloc(samples[0].size);
    readSync(fd, probe, 0, samples[0].size, samples[0].offset);
    if (findLigoGpsChunkOffset(probe) === null) continue;
    ligoTrak = trak;
    ligoSamples = samples;
    break;
}
if (!ligoTrak || !ligoSamples) {
    console.error("no LigoGPS meta-track found");
    process.exit(1);
}
console.error(`found LigoGPS track with ${ligoSamples.length} samples`);

// Re-build numSamples samples with sentinel coords.
const newSamples = [];
let processed = 0;
for (let i = 0; i < ligoSamples.length && newSamples.length < numSamples; i++) {
    const s = ligoSamples[i];
    const orig = Buffer.alloc(s.size);
    readSync(fd, orig, 0, s.size, s.offset);
    const chunkOff = findLigoGpsChunkOffset(orig);
    if (chunkOff === null) continue;
    const decrypted = decryptLigoGps(orig.subarray(chunkOff));
    if (!decrypted) continue;
    const anonBytes = anonymizeText(decrypted, processed);
    if (!anonBytes) continue;
    const reEncrypted = encodeLigoGps(anonBytes);

    // Re-build sample: zeros preamble (chunkOff bytes) + LIGOGPSINFO header
    // (between original sample structure preserved) + new chunk.
    // More precisely: skip-box header + LIGOGPSINFO magic preserved, only the
    // chunk payload and pre-SKIP preamble get replaced.
    const newSample = Buffer.alloc(s.size);
    // Copy bytes from chunkOff (= LIGOGPSINFO + 0x14, i.e. start of chunk).
    // Bytes [0..chunkOff): zero-fill (preamble + SKIP-box header + LIGOGPSINFO + spare).
    // We need to preserve SKIP-box structure - actually the parser doesn't look
    // at it, it just scans for the LIGOGPSINFO substring. Copy the magic region.
    // Pre-SKIP (bytes 0..chunkOff-0x14-11) - PII (binary lat/lon doubles), zero them.
    const magicStart = chunkOff - 0x14; // LIGOGPSINFO position
    // [0..magicStart-8): zero-fill (binary preamble).
    // [magicStart-8..magicStart): SKIP-box header (size + "SKIP"). Keep as-is.
    if (magicStart >= 8) {
        orig.copy(newSample, magicStart - 8, magicStart - 8, magicStart);
    }
    // [magicStart..chunkOff): "LIGOGPSINFO" + 4 zero pad + 5 spare. Keep as-is.
    orig.copy(newSample, magicStart, magicStart, chunkOff);
    // [chunkOff..chunkOff+4): "####".
    Buffer.from("####", "ascii").copy(newSample, chunkOff);
    // [chunkOff+4..chunkOff+8): u32 LE num.
    newSample.writeUInt32LE(reEncrypted.length, chunkOff + 4);
    // [chunkOff+8..]: encrypted body.
    reEncrypted.copy(newSample, chunkOff + 8);

    newSamples.push(newSample);
    processed++;
}
closeSync(fd);

if (newSamples.length === 0) {
    console.error("no samples could be anonymized");
    process.exit(1);
}
console.error(`anonymized ${newSamples.length} samples`);

// Build minimal MP4 with single meta-track.
const ftyp = box("ftyp", Buffer.concat([fourCC("isom"), u32be(512), fourCC("isom"), fourCC("avc1"), fourCC("mp41")]));

const mdat = box("mdat", Buffer.concat(newSamples));

const stsdPayload = Buffer.concat([
    Buffer.alloc(4),
    u32be(1),
    Buffer.concat([u32be(16), fourCC("ssmd"), Buffer.alloc(8)]),
]);
const stsd = box("stsd", stsdPayload);
const stts = box("stts", Buffer.concat([Buffer.alloc(4), u32be(1), u32be(newSamples.length), u32be(1)]));
const stsc = box("stsc", Buffer.concat([Buffer.alloc(4), u32be(1), u32be(1), u32be(1), u32be(1)]));

const sizesTable = Buffer.alloc(newSamples.length * 4);
for (let i = 0; i < newSamples.length; i++) sizesTable.writeUInt32BE(newSamples[i].length, i * 4);
const stsz = box("stsz", Buffer.concat([Buffer.alloc(4), u32be(0), u32be(newSamples.length), sizesTable]));

const stco = box(
    "stco",
    Buffer.concat([Buffer.alloc(4), u32be(newSamples.length), Buffer.alloc(newSamples.length * 4)]),
);
const stbl = box("stbl", Buffer.concat([stsd, stts, stsc, stsz, stco]));

const hdlr = box(
    "hdlr",
    Buffer.concat([Buffer.alloc(8), fourCC("meta"), Buffer.alloc(12), Buffer.from("\0", "ascii")]),
);
const mdhd = box(
    "mdhd",
    Buffer.concat([
        Buffer.alloc(4),
        Buffer.alloc(4),
        Buffer.alloc(4),
        u32be(1),
        u32be(newSamples.length),
        Buffer.alloc(4),
    ]),
);
const minf = box("minf", stbl);
const mdia = box("mdia", Buffer.concat([mdhd, hdlr, minf]));
const tkhd = box("tkhd", Buffer.alloc(84));
const trak = box("trak", Buffer.concat([tkhd, mdia]));
const mvhd = box("mvhd", Buffer.alloc(108));
const moovOut = box("moov", Buffer.concat([mvhd, trak]));

// Patch stco offsets after we know mdat-payload start.
const mdatPayloadStart = ftyp.length + moovOut.length + 8;
const stcoMagic = Buffer.from("stco", "ascii");
const stcoIdx = moovOut.indexOf(stcoMagic);
if (stcoIdx < 0) {
    console.error("stco not found in moov");
    process.exit(1);
}
let writeOff = stcoIdx + 4 + 4 + 4;
let cumulativeOffset = mdatPayloadStart;
for (const s of newSamples) {
    moovOut.writeUInt32BE(cumulativeOffset, writeOff);
    cumulativeOffset += s.length;
    writeOff += 4;
}

const out = Buffer.concat([ftyp, moovOut, mdat]);
writeFileSync(outputPath, out);
console.error(`wrote ${out.length} bytes to ${outputPath}`);
