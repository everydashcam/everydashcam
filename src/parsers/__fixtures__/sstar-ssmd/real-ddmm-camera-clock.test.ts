import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { groupTrips, rederiveStartUtcForCandidates, type VideoCandidate } from "../../../trips.js";
import { buildProvisionalCandidate } from "../../../ui/ingest-candidate.js";
import { vendorFileKey } from "../../../vendor-file-key.js";
import { cameraFingerprint } from "../../camera-fingerprint.js";
import { classifyFilenameTime } from "../../filename/index.js";
import { classifyGpsSource } from "../../gps-source-hints.js";
import { buildMp4Index } from "../../internal/mp4-index.js";
import { readMediaTimescale, readSampleDurationsInTicks } from "../../internal/mp4-walker.js";
import { sstarSsmdPrimitive } from "../../primitives/sstar-ssmd.js";
import { classifyFiles, dispatchParseVideoEmbeddedGps } from "../../registry.js";
import { expectPlausibleGpsTrack, makeVendorFile } from "../helpers.js";

// HP f491x: GPS-only fixtures with the real sample cadence; video, audio, the
// JPEG thumbnail and the telemetry track are removed by
// scripts/anonymize-sstar-ssmd-mp4.mjs. Both channels carry the same rows.
const CLIPS = [
    { path: "Video/F/HPIM261128-142246-000187F.mp4", count: 60 },
    { path: "Video/R/HPIM261128-142246-000187R.mp4", count: 60 },
    { path: "Video/F/HPIM261128-142346-000188F.mp4", count: 59 },
    { path: "Video/R/HPIM261128-142346-000188R.mp4", count: 59 },
];

function fixtureBytes(path: string): Buffer {
    return Buffer.from(readFileSync(new URL(`./ddmm-camera-clock/${path}`, import.meta.url)));
}

function fixture(path: string) {
    return makeVendorFile(`card/${path}`, new Uint8Array(fixtureBytes(path)));
}

function sampleRows(bytes: Buffer, size: number): Buffer[] {
    const payload = bytes.indexOf(Buffer.from("mdat", "ascii")) + 4;
    const rows: Buffer[] = [];
    for (let offset = payload; offset < bytes.length; offset += size) rows.push(bytes.subarray(offset, offset + size));
    return rows;
}

async function parseBytes(bytes: Buffer, name: string) {
    const file = new File([new Uint8Array(bytes)], name);
    return await sstarSsmdPrimitive.parse({ file, relativePath: name }, await buildMp4Index(file));
}

async function durationSec(file: ReturnType<typeof fixture>): Promise<number> {
    const index = await buildMp4Index(file.file);
    const track = index.tracks[0]!;
    const durations = readSampleDurationsInTicks(index.moovView!, track.trakBox)!;
    return durations.reduce((sum, duration) => sum + duration, 0) / readMediaTimescale(index.moovView!, track.trakBox)!;
}

/** Runs a card through parsing, start derivation and trip grouping. */
async function groupCard(files: ReturnType<typeof fixture>[]) {
    const parsed = await dispatchParseVideoEmbeddedGps(await classifyFiles(files));
    const candidates: VideoCandidate[] = [];
    for (const file of files) {
        candidates.push(
            buildProvisionalCandidate({
                file,
                fingerprint: cameraFingerprint(file),
                startUtc: 0,
                startSource: "mtime",
                cameraTzSec: null,
                durationSec: await durationSec(file),
                records: parsed.records.filter((record) => record.videoKey === vendorFileKey(file)),
                appliedExtractors: parsed.appliedExtractors,
            }),
        );
    }
    rederiveStartUtcForCandidates(candidates, classifyFilenameTime);
    return { parsed, candidates, trips: groupTrips(candidates) };
}

describe("real-anonymized HP f491x dual-channel card", () => {
    it.each(CLIPS)("decodes the camera-clock rows of $path on media time without claiming UTC", async ({
        path,
        count,
    }) => {
        const file = fixture(path);
        expect(classifyGpsSource(file)).toBe("embedded");
        const index = await buildMp4Index(file.file);
        expect(index.tracks.map((track) => [track.handlerType, track.sampleFormat])).toEqual([["meta", "ssmd"]]);
        expect(file.file.size).toBeLessThan(5_000_000);
        expect(await sstarSsmdPrimitive.marker(file, index)).toBe(true);
        const result = await sstarSsmdPrimitive.parse(file, index);
        expect(result.records).toHaveLength(count);
        expect(result.skipped).toEqual([]);
        // The row clock is the camera's local clock (it equals the name and
        // the burned-in OSD), so no frame-0 UTC is offered.
        expect(result.videoStartUtcHint).toBeUndefined();
        expectPlausibleGpsTrack(result.records, { minCount: count });
        let previous = Number.NEGATIVE_INFINITY;
        let sawMotion = false;
        for (const [i, record] of result.records.entries()) {
            const label = `record ${i}`;
            expect(record.lat, label).toBe(Math.round(record.lat));
            expect(record.lon, label).toBe(Math.round(record.lon));
            expect(record.timeUnsynced, label).toBe(true);
            expect(record.unixSeconds, label).toBe(0);
            expect(record.relStartSeconds, label).toBeGreaterThan(previous);
            previous = record.relStartSeconds!;
            expect(record.speedMs, label).toBeGreaterThanOrEqual(0);
            expect(record.speedMs, label).toBeLessThan(200 / 3.6);
            if (record.speedMs > 50 / 3.6) sawMotion = true;
            expect(record.bearingDeg, label).toBeGreaterThanOrEqual(0);
            expect(record.bearingDeg, label).toBeLessThan(360);
        }
        expect(sawMotion).toBe(true);
    });

    it("matches the burned-in OSD of the first clip", async () => {
        // OSD at 14:22:50 read 19 km/h; the row clock started at the name's
        // 14:22:46, so that is the fifth row. Course bytes are 2-degree units.
        const file = fixture(CLIPS[0]!.path);
        const result = await sstarSsmdPrimitive.parse(file, await buildMp4Index(file.file));
        expect(result.records[4]!.speedMs).toBeCloseTo(19 / 3.6, 9);
        expect(result.records[4]!.relStartSeconds).toBeCloseTo(4, 2);
        expect(result.records[0]!.bearingDeg).toBe(160);
    });

    it("keeps the camera clock when one row carries a corrupt month byte", async () => {
        // 0x0a -> 0x0b reads as a GPS-clock November row; one row must not
        // claim UTC for its 59 camera-clock neighbors or push them out.
        const bytes = fixtureBytes(CLIPS[0]!.path);
        sampleRows(bytes, 32)[30]!.writeUInt8(0x0b, 23);
        const result = await parseBytes(bytes, "HPIM261128-142246-000187F.mp4");
        expect(result.records).toHaveLength(60);
        expect(result.skipped).toEqual([]);
        expect(result.records.every((record) => record.timeUnsynced && record.unixSeconds === 0)).toBe(true);
        expect(result.videoStartUtcHint).toBeUndefined();
    });

    it("keeps every row across a camera clock step", async () => {
        // A DST change halfway through: the camera clock steps back an hour,
        // the rows stay on their media offsets.
        const bytes = fixtureBytes(CLIPS[0]!.path);
        for (const row of sampleRows(bytes, 32).slice(30)) row.writeUInt8(row.readUInt8(25) - 1, 25);
        const result = await parseBytes(bytes, "HPIM261128-142246-000187F.mp4");
        expect(result.records).toHaveLength(60);
        expect(result.skipped).toEqual([]);
        expect(result.records[0]!.relStartSeconds).toBe(0);
    });

    it("claims no UTC after a rename to an arbitrary date", async () => {
        // November counted from 0 is October counted from 1: a bare date one
        // month early must not turn the camera clock into GPS time.
        const result = await parseBytes(fixtureBytes(CLIPS[0]!.path), "clip-20261028.mp4");
        expect(result.records).toHaveLength(60);
        expect(result.records.every((record) => record.timeUnsynced && record.unixSeconds === 0)).toBe(true);
        expect(result.videoStartUtcHint).toBeUndefined();
    });

    it("pairs both channels into one trip anchored on the filename clock", async () => {
        const files = CLIPS.map(({ path }) => fixture(path));
        const { parsed, candidates, trips } = await groupCard(files);
        expect(parsed.appliedExtractors).toEqual(["sstar-ssmd"]);
        expect(parsed.errors).toEqual([]);
        expect(parsed.records).toHaveLength(CLIPS.reduce((sum, clip) => sum + clip.count, 0));
        for (const file of files) {
            expect(parsed.videoStartUtcHintByFileKey.get(vendorFileKey(file))).toBeUndefined();
        }
        expect(new Set(candidates.map((candidate) => candidate.fingerprint)).size).toBe(1);
        expect(candidates.map((candidate) => candidate.channel)).toEqual(["front", "rear", "front", "rear"]);
        expect(candidates.every((candidate) => candidate.channelConfident)).toBe(true);
        expect(candidates.every((candidate) => candidate.startSource === "name")).toBe(true);
        expect(candidates.map((candidate) => candidate.sequence)).toEqual([187, 187, 188, 188]);
        // Tests run with TZ=UTC, so the viewer reads the camera clock as UTC.
        expect(candidates[0]!.startUtc).toBe(Date.UTC(2026, 10, 28, 14, 22, 46) / 1000);
        expect(candidates[2]!.startUtc).toBe(Date.UTC(2026, 10, 28, 14, 23, 46) / 1000);

        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(2);
        for (const frame of trips[0]!.frames) {
            expect(Object.keys(frame.channels).sort()).toEqual(["front", "rear"]);
            expect(frame.channels.front!.startUtc).toBe(frame.channels.rear!.startUtc);
        }
        const front = candidates[0]!;
        const frontRecords = trips[0]!.records.filter((record) => record.mp4Filename === front.file.name);
        expect(frontRecords).toHaveLength(CLIPS[0]!.count);
        for (const record of frontRecords) {
            expect(record.unixSeconds).toBeCloseTo(front.startUtc + record.relStartSeconds!, 5);
        }
    });

    it("drops a single equator row from the paired trip track", async () => {
        // Every HP row is unsynced, so the trip-level teleport filter must judge
        // them by media time: one row at lat 0 would otherwise add an
        // out-and-back trip to the equator (~4,400 km) to the distance. Both
        // channels carry identical rows, so the glitch is written into both.
        const clean = await groupCard(CLIPS.map(({ path }) => fixture(path)));
        const glitched = await groupCard(
            CLIPS.map(({ path }) => {
                const bytes = fixtureBytes(path);
                if (path.includes("-000187")) sampleRows(bytes, 32)[30]!.writeDoubleLE(0, 0);
                return makeVendorFile(`card/${path}`, new Uint8Array(bytes));
            }),
        );
        expect(glitched.parsed.records.filter((record) => record.lat === 0), "parsed glitch rows").toHaveLength(2);
        expect(clean.trips).toHaveLength(1);
        expect(glitched.trips).toHaveLength(1);
        const trip = glitched.trips[0]!;
        expect(trip.records.some((record) => record.lat === 0)).toBe(false);
        expect(trip.records).toHaveLength(clean.trips[0]!.records.length - 1);
        expect(trip.distanceKm).toBeCloseTo(clean.trips[0]!.distanceKm, 9);
    });
});

describe("sstar-ssmd fixture anonymizer", () => {
    const script = fileURLToPath(new URL("../../../../scripts/anonymize-sstar-ssmd-mp4.mjs", import.meta.url));

    function anonymize(input: Buffer): Buffer {
        const dir = mkdtempSync(resolve(tmpdir(), "sstar-anonymizer-"));
        try {
            const inputPath = resolve(dir, "input.mp4");
            const outputPath = resolve(dir, "output.mp4");
            writeFileSync(inputPath, input);
            const result = spawnSync(process.execPath, [script, inputPath, outputPath], { encoding: "utf8" });
            expect(result.status).toBe(0);
            return readFileSync(outputPath);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }

    function fixtureFile(path: string): Buffer {
        return Buffer.from(readFileSync(new URL(`./${path}`, import.meta.url)));
    }

    it.each([
        { fixture: "ddmm-camera-clock/Video/F/HPIM261128-142246-000187F.mp4", size: 32 },
        { fixture: "synthetic-happy.mp4", size: 40 },
    ])("scrubs a $size-byte row the parser would not decode", ({ fixture: path, size }) => {
        const input = fixtureFile(path);
        const row = sampleRows(input, size)[1]!;
        const word = row.readUInt16LE(22);
        row.fill(0, 0, 16); // empty position
        row.writeUInt8(0, 24); // day 0
        row.fill(0xab, 16, 20);
        row.fill(0xab, 29, size);
        const scrubbed = sampleRows(anonymize(input), size)[1]!;
        const expected = Buffer.alloc(size);
        expected.writeUInt16LE(word, 22);
        expect(scrubbed.toString("hex")).toBe(expected.toString("hex"));
    });

    it.each([
        {
            fixture: "ddmm-camera-clock/Video/F/HPIM261128-142246-000187F.mp4",
            name: "HPIM261128-142246-000187F.mp4",
            size: 32,
            empty: [0, 0],
            second: [1954.5432, 9912.1234],
            rounded: [20, 99],
        },
        {
            fixture: "synthetic-happy.mp4",
            name: "INF20260315-203950-7-F.mp4",
            size: 40,
            empty: [0, 0],
            second: [50.1234, 30.5678],
            rounded: [50, 31],
        },
        {
            fixture: "synthetic-ktrx-happy.mp4",
            name: "REC20260902-231922-661.mp4",
            size: 56,
            // KTRX encodes a zero position as its offsets.
            empty: [114.712, 224.222],
            second: null,
            rounded: [50, 30],
        },
    ])("keeps a $size-byte track recognizable when its first position is empty", async ({
        fixture: path,
        name,
        size,
        empty,
        second,
        rounded,
    }) => {
        const input = fixtureFile(path);
        const [first, next] = sampleRows(input, size);
        first!.fill(0xab, 16, 20);
        first!.writeDoubleLE(empty[0]!, 0);
        first!.writeDoubleLE(empty[1]!, 8);
        if (second) {
            next!.writeDoubleLE(second[0]!, 0);
            next!.writeDoubleLE(second[1]!, 8);
        }
        const output = anonymize(input);
        const rebuilt = sampleRows(output, size)[0]!;
        expect(rebuilt.subarray(16, 20).toString("hex")).toBe("00000000");
        const file = new File([new Uint8Array(output)], name);
        const vf = { file, relativePath: name };
        const index = await buildMp4Index(file);
        expect(await sstarSsmdPrimitive.marker(vf, index)).toBe(true);
        const result = await sstarSsmdPrimitive.parse(vf, index);
        expect(result.skipped.map((row) => [row.line, row.reason])).toEqual([[1, "empty sstar ssmd position"]]);
        // KTRX decoding leaves floating-point noise on the rounded degrees.
        expect(result.records[0]!.lat).toBeCloseTo(rounded[0]!, 9);
        expect(result.records[0]!.lon).toBeCloseTo(rounded[1]!, 9);
    });
});
