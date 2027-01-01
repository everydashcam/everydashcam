#!/usr/bin/env node
import { box, findFirstChild, fourCC, readBoxBytes, readBoxHeader, u32be } from "./_mp4-fixture.mjs";
// Build the public-safe GPS spoofing fixture from real VIOFO recordings (Type-3
// freeGPS blocks listed by the moov `gps ` table).
//
// Usage:
//   node scripts/anonymize-viofo-spoof-mp4.mjs <input folder> <output folder> <source.mp4>=<target.mp4>...
//
// Each target name is the recording's invented local time, and its real clocks
// move by the same amount. A source may sit in a subfolder. The first target starts the made-up drive. Original
// names carry the real date, so they belong on the command line, not in here.
// Leaving out recordings without any signal and moving the rest together gives
// a condensed real case, not an uncut recording.
//
// Kept REAL: which second of each recording has a real fix, a spoofed fix or
// none; the spoofed clock; the spacing of the real clock; the recording's
// duration and how far its container time is from its name; the table and
// block layout.
// REPLACED: every position (whole-degree sentinels plus a made-up steady drive),
// speed and course (together they could trace the route), the real date and time.
// LEFT OUT: video, audio, the `skip` box (may hold a preview picture), udta.
// Output is assembled from an allow-list: any byte this script does not know
// makes it stop instead of being copied.

import { closeSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const BLOCK_SIZE = 256;
const MAC_EPOCH_SEC = 2_082_844_800;
/** Fixes dated from here on are the spoofer's: the recordings are from 2026. */
const SPOOFED_FROM = Date.UTC(2027, 0, 1) / 1000;

const REAL_START = { lat: 50, lon: 30 };
const SPOOFED_AT = { lat: -10, lon: -70 };
const KNOTS_TO_MS = 0.514444;
const REAL_SPEED_KNOTS = 40;
const SPOOFED_SPEED_KNOTS = 100;
const COURSE_DEG = 90;
const METERS_PER_DEG = 111_320;

// Offsets in a block, counted from its box start (the literal sits at 4).
const TIME = 16; // hour, minute, second, year, month, day as u32le
const STATUS = 40; // active, ns, ew
const FIX_END = 60;

function nameTime(name) {
    const match = /^(\d{4})_(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)_/.exec(basename(name));
    if (!match) throw new Error(`${name}: expected VIOFO YYYY_MMDD_HHMMSS_* filename`);
    const [, y, mo, d, h, mi, s] = match.map(Number);
    return Date.UTC(y, mo - 1, d, h, mi, s) / 1000;
}

function ddmm(degrees) {
    const abs = Math.abs(degrees);
    return Math.floor(abs) * 100 + (abs - Math.floor(abs)) * 60;
}

function assertZero(bytes, what) {
    if (bytes.some((byte) => byte !== 0)) throw new Error(`${what}: unknown content, refusing to publish it`);
}

function anonymizeBlock(source, shiftSec, driveStart, what) {
    if (source.toString("latin1", 4, 12) !== "freeGPS ") throw new Error(`${what}: no freeGPS block`);
    assertZero(source.subarray(FIX_END), what);
    const out = Buffer.alloc(BLOCK_SIZE);
    out.writeUInt32BE(BLOCK_SIZE, 0);
    source.copy(out, 4, 4, TIME); // literal and the constant payload length
    if (source[STATUS] !== 0x41) {
        assertZero(source.subarray(TIME, FIX_END), what);
        return out;
    }

    const [hour, minute, second, year, month, day] = [0, 1, 2, 3, 4, 5].map((i) => source.readUInt32LE(TIME + i * 4));
    const unix = Date.UTC(2000 + year, month - 1, day, hour, minute, second) / 1000;
    const isSpoofed = unix >= SPOOFED_FROM;
    const time = new Date((isSpoofed ? unix : unix + shiftSec) * 1000);
    const fields = [
        time.getUTCHours(),
        time.getUTCMinutes(),
        time.getUTCSeconds(),
        time.getUTCFullYear() - 2000,
        time.getUTCMonth() + 1,
        time.getUTCDate(),
    ];
    for (const [i, value] of fields.entries()) out.writeUInt32LE(value, TIME + i * 4);

    const meters = (time.getTime() / 1000 - driveStart) * REAL_SPEED_KNOTS * KNOTS_TO_MS;
    const eastDeg = meters / (METERS_PER_DEG * Math.cos((REAL_START.lat * Math.PI) / 180));
    const at = isSpoofed ? SPOOFED_AT : { lat: REAL_START.lat, lon: REAL_START.lon + eastDeg };
    out.write(`A${at.lat < 0 ? "S" : "N"}${at.lon < 0 ? "W" : "E"}`, STATUS, "latin1");
    out.writeFloatLE(ddmm(at.lat), 44);
    out.writeFloatLE(ddmm(at.lon), 48);
    out.writeFloatLE(isSpoofed ? SPOOFED_SPEED_KNOTS : REAL_SPEED_KNOTS, 52);
    out.writeFloatLE(COURSE_DEG, 56);
    return out;
}

/** The container clock and duration, in a header with no other content. */
function anonymizeMvhd(source, shiftSec) {
    const payload = Buffer.alloc(source.length - 8);
    if (source[8] !== 0) throw new Error("mvhd: only version 0 is supported");
    const created = source.readUInt32BE(12);
    const isSpoofed = created - MAC_EPOCH_SEC >= SPOOFED_FROM;
    const shifted = isSpoofed ? created : created + shiftSec;
    payload.writeUInt32BE(shifted, 4);
    payload.writeUInt32BE(shifted, 8);
    source.copy(payload, 12, 20, 28); // timescale, duration
    return box("mvhd", payload);
}

function anonymize(inputPath, shiftSec, driveStart) {
    const fd = openSync(inputPath, "r");
    try {
        const { size } = statSync(inputPath);
        let moov = null;
        for (let offset = 0; !moov && offset + 8 <= size; ) {
            const header = readBoxHeader(fd, offset, size);
            if (!header) break;
            if (header.type === "moov") moov = { offset, ...header };
            offset += header.size;
        }
        const mvhd = moov && findFirstChild(fd, moov, size, "mvhd");
        const table = moov && findFirstChild(fd, moov, size, "gps ");
        if (!mvhd || !table) throw new Error(`${inputPath}: no mvhd or gps table`);

        const entries = readBoxBytes(fd, table);
        const count = entries.readUInt32BE(12);
        const blocks = Array.from({ length: count }, (_, i) => {
            const offset = entries.readUInt32BE(16 + i * 8);
            const block = Buffer.alloc(entries.readUInt32BE(20 + i * 8));
            readSync(fd, block, 0, block.length, offset);
            return anonymizeBlock(block, shiftSec, driveStart, `${inputPath} block ${i}`);
        });

        const ftyp = box("ftyp", Buffer.concat([fourCC("isom"), u32be(512), fourCC("isom"), fourCC("avc1")]));
        const firstBlock = ftyp.length + 8;
        const rows = blocks.flatMap((block, i) => [u32be(firstBlock + i * BLOCK_SIZE), u32be(block.length)]);
        const gps = box("gps ", Buffer.concat([entries.subarray(8, 16), ...rows]));
        return Buffer.concat([
            ftyp,
            box("mdat", Buffer.concat(blocks)),
            box("moov", Buffer.concat([anonymizeMvhd(readBoxBytes(fd, mvhd), shiftSec), gps])),
        ]);
    } finally {
        closeSync(fd);
    }
}

const [, , inputDir, outputDir, ...pairs] = process.argv;
const clips = pairs.map((pair) => pair.split("="));
if (!inputDir || !outputDir || clips.length === 0 || clips.some((clip) => clip.length !== 2)) {
    console.error("usage: anonymize-viofo-spoof-mp4.mjs <input folder> <output folder> <source.mp4>=<target.mp4>...");
    process.exit(1);
}
mkdirSync(outputDir, { recursive: true });
for (const [source, target] of clips) {
    const out = anonymize(join(inputDir, source), nameTime(target) - nameTime(source), nameTime(clips[0][1]));
    writeFileSync(join(outputDir, target), out);
    console.error(`${target}: ${out.length} bytes`);
}
