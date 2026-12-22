import { readFileSync } from "node:fs";
import {
    BufferTarget,
    EncodedAudioPacketSource,
    EncodedPacket,
    EncodedPacketSink,
    EncodedVideoPacketSource,
    Input,
    MkvOutputFormat,
    Mp4OutputFormat,
    MovOutputFormat,
    Output,
    type InputTrack,
    type VideoTrackMetadata,
} from "./mediabunny.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { exportClip, probeAudioUniformity } from "./export.js";
import { _resetForTests as resetLog, getLogBuffer } from "./log.js";
import { getInputTimeOrigin } from "./media-time.js";
import { createRetryingBlobSource } from "./retrying-blob-source.js";
import { groupTrips, type VideoCandidate } from "./trips.js";
import { createInMemoryFileHandle } from "./ui/in-memory-file.js";
import { VIDEO_INPUT_FORMATS } from "./video-formats.js";
import { buildMp4Index } from "./parsers/internal/mp4-index.js";
import { indexMp4FileWithMoov } from "./parsers/internal/mp4-indexing.js";
import { findGpmdTrack } from "./parsers/internal/gpmf-extract.js";
import { findBox, readMediaTimescale, readSampleDurationsInTicks } from "./parsers/internal/mp4-walker.js";
import { withRepairedPhantomAudio } from "./repair/test-helpers.js";

const H264_FIXTURE = "../tests/testdata/70mai-multichannel/Normal/Front/NO20260101-120000-000001F.MP4";

function fixture(path: string): File {
    return new File([readFileSync(new URL(path, import.meta.url))], path.split("/").at(-1)!);
}

function open(file: File): Input {
    return new Input({ source: createRetryingBlobSource(file), formats: VIDEO_INPUT_FORMATS });
}

async function packets(track: InputTrack): Promise<EncodedPacket[]> {
    const sink = new EncodedPacketSink(track);
    const result: EncodedPacket[] = [];
    for (let packet = await sink.getFirstPacket(); packet; packet = await sink.getNextPacket(packet)) {
        result.push(packet);
    }
    return result;
}

async function tripOf(files: File[]) {
    let startUtc = 1_700_000_000;
    const candidates: VideoCandidate[] = [];
    for (const file of files) {
        const input = open(file);
        try {
            // Mirror the real viewer: index MP4/MOV duration from moov first, so a
            // truncated file with an intact header keeps its indexed clip duration.
            const durationSec =
                (await indexMp4FileWithMoov(file, false)).indexed?.durationSec ||
                (await input.computeDuration()) - (await getInputTimeOrigin(input));
            candidates.push({
                file,
                relativePath: file.name,
                fingerprint: "export-test-camera",
                appliedExtractors: [],
                classifierMatches: { time: null, channel: null, mode: null, sequence: null },
                channel: "front",
                channelConfident: true,
                sequence: candidates.length,
                recordingMode: "normal",
                isTimelapse: false,
                startUtc,
                durationSec,
                wallDurationSec: null,
                driftLeadSec: null,
                startSource: "mp4",
                cameraTzSec: 0,
                localClockOffsetHintSec: null,
                createdUtc: null,
                records: [],
                codec: null,
                codecParam: null,
                videoCodecString: null,
                rotation: 0,
                width: null,
                height: null,
                fps: 30,
                audio: null,
                canPlay: true,
                needsHevcRemux: false,
                isTransportStream: false,
                isMatroska: false,
                audioNeedsTranscode: false,
                embeddedStartUtcHint: null,
            });
            startUtc += durationSec;
        } finally {
            input.dispose();
        }
    }
    const trips = groupTrips(candidates);
    expect(trips).toHaveLength(1);
    return trips[0]!;
}

async function save(files: File[], options: { start?: number; end?: number; withGpmf?: boolean } = {}) {
    const trip = await tripOf(files);
    const handle = createInMemoryFileHandle(
        "export.mp4",
        files.reduce((sum, file) => sum + file.size, 0),
    );
    const result = await exportClip({
        trip,
        channel: "front",
        startTripSec: options.start ?? 0,
        endTripSec: options.end ?? trip.timeline.contentDurationSec,
        withAudio: true,
        withGpmf: options.withGpmf ?? false,
        mp4Writable: await handle.createWritable(),
        mp4Handle: handle,
        onProgress() {},
        signal: new AbortController().signal,
    });
    return { result, file: await handle.getFile() };
}

interface PcmFixtureOptions {
    format: "mov" | "mkv";
    sampleRate: number;
    packetFrames?: number;
    omitDuration?: boolean;
    extraAudioSec?: number;
}

/** Copies the fixture's video with a generated 16-bit PCM tone. */
async function withPcmAudio(file: File, options: PcmFixtureOptions): Promise<File> {
    const { format, sampleRate } = options;
    const input = open(file);
    const target = new BufferTarget();
    const output = new Output({ target, format: format === "mkv" ? new MkvOutputFormat() : new MovOutputFormat() });
    try {
        const track = await input.getPrimaryVideoTrack();
        if (!track) throw new Error("fixture has no video track");
        const codec = await track.getCodec();
        const config = await track.getDecoderConfig();
        if (!codec || !config) throw new Error("fixture has no video config");
        const video = new EncodedVideoPacketSource(codec);
        const audio = new EncodedAudioPacketSource("pcm-s16");
        output.addVideoTrack(video, { frameRate: 30 });
        output.addAudioTrack(audio);
        await output.start();
        const frameCount = Math.round(((await track.computeDuration()) + (options.extraAudioSec ?? 0)) * sampleRate);
        const tone = new Int16Array(frameCount).map((_, frame) =>
            Math.round(8000 * Math.sin((2 * Math.PI * 440 * frame) / sampleRate)),
        );
        const packetFrames = options.packetFrames ?? frameCount;
        for (let frame = 0; frame < frameCount; frame += packetFrames) {
            const frames = Math.min(packetFrames, frameCount - frame);
            await audio.add(
                new EncodedPacket(
                    new Uint8Array(tone.buffer, frame * 2, frames * 2),
                    "key",
                    frame / sampleRate,
                    options.omitDuration ? 0 : frames / sampleRate,
                ),
                frame === 0 ? { decoderConfig: { codec: "pcm-s16", sampleRate, numberOfChannels: 1 } } : undefined,
            );
        }
        let first = true;
        for (const packet of await packets(track)) {
            await video.add(packet, first ? { decoderConfig: config } : undefined);
            first = false;
        }
        await output.finalize();
        return new File([target.buffer!], `pcm.${format}`);
    } finally {
        input.dispose();
    }
}

async function remuxFixture(
    file: File,
    withPcm8Audio = false,
    metadata?: VideoTrackMetadata,
    fastStart: "in-memory" | false = false,
): Promise<File> {
    const input = open(file);
    const target = new BufferTarget();
    const output = new Output({
        target,
        format: withPcm8Audio ? new MovOutputFormat({ fastStart }) : new Mp4OutputFormat({ fastStart }),
    });
    try {
        const track = await input.getPrimaryVideoTrack();
        if (!track) throw new Error("fixture has no video track");
        const codec = await track.getCodec();
        const config = await track.getDecoderConfig();
        if (!codec || !config) throw new Error("fixture has no video config");
        const source = new EncodedVideoPacketSource(codec);
        output.addVideoTrack(source, metadata);
        const audioSource = withPcm8Audio ? new EncodedAudioPacketSource("pcm-u8") : null;
        if (audioSource) output.addAudioTrack(audioSource);
        await output.start();
        let first = true;
        for (const packet of await packets(track)) {
            await source.add(packet, first ? { decoderConfig: config } : undefined);
            first = false;
        }
        if (audioSource) {
            await audioSource.add(new EncodedPacket(new Uint8Array(8000).fill(128), "key", 0, 1), {
                decoderConfig: { codec: "pcm-u8", sampleRate: 8000, numberOfChannels: 1 },
            });
        }
        await output.finalize();
        return new File([target.buffer!], withPcm8Audio ? "pcm8.mov" : "silent.mp4");
    } finally {
        input.dispose();
    }
}

describe("stream-copy export", () => {
    beforeEach(resetLog);

    it("preserves rotation and reflection when copying a video track", async () => {
        const file = await remuxFixture(fixture(H264_FIXTURE), false, { rotation: 90, flip: true });
        const input = open(file);
        const output = open((await save([file, file])).file);
        try {
            const source = (await input.getPrimaryVideoTrack())!;
            const video = (await output.getPrimaryVideoTrack())!;
            expect(await source.getFlip()).toBe(true);
            expect(await video.getTransformationMatrix()).toEqual(await source.getTransformationMatrix());
            expect((await packets(video)).length).toBe((await packets(source)).length * 2);
        } finally {
            input.dispose();
            output.dispose();
        }
    });

    it("rejects joining files with different reflection metadata", async () => {
        const source = fixture(H264_FIXTURE);
        const flipped = await remuxFixture(source, false, { flip: true });
        await expect(save([source, flipped])).rejects.toMatchObject({ name: "IncompatibleVideoConfigError" });
    });

    it.each([
        "./parsers/__fixtures__/juscar/real-anonymized.TS",
        "./parsers/__fixtures__/novatek-ts/real-anonymized.TS",
        "./parsers/__fixtures__/ligogps-trailer-ts/real-anonymized-count.TS",
        "./parsers/__fixtures__/ligogps-trailer-ts/real-anonymized-empty.TS",
        "./parsers/__fixtures__/ligogps-ts-pes/real-anonymized.TS",
    ])("copies video and audio from a transport clock in %s", async (path) => {
        const file = fixture(path);
        const source = open(file);
        const output = open((await save([file, file])).file);
        try {
            const sourceVideo = (await source.getPrimaryVideoTrack())!;
            const outputVideo = await output.getPrimaryVideoTrack();
            const outputAudio = await output.getPrimaryAudioTrack();
            expect(outputVideo).not.toBeNull();
            expect(outputAudio).not.toBeNull();
            const sourcePackets = await packets(sourceVideo);
            const outputPackets = await packets(outputVideo!);
            const origin = await getInputTimeOrigin(source);
            const firstVideoOffset = sourcePackets[0]!.timestamp - origin;
            const sourceDuration = (await source.computeDuration()) - origin;
            expect(outputPackets).toHaveLength(sourcePackets.length * 2);
            expect(firstVideoOffset).toBeGreaterThan(0);
            expect(outputPackets[0]!.timestamp).toBeCloseTo(firstVideoOffset);
            expect(outputPackets[sourcePackets.length]!.timestamp).toBeCloseTo(sourceDuration + firstVideoOffset);
            expect(outputPackets[sourcePackets.length]!.data).toEqual(outputPackets[0]!.data);
            expect((await packets(outputAudio!)).length).toBeGreaterThan(1);
        } finally {
            source.dispose();
            output.dispose();
        }
    });

    it("hides decoder preroll and preserves the selected start after GPS injection", async () => {
        const file = fixture(H264_FIXTURE);
        const source = open(file);
        const start = 0.35;
        const saved = await save([file], { start, withGpmf: true });
        const output = open(saved.file);
        try {
            const sourceVideo = (await source.getPrimaryVideoTrack())!;
            const video = (await output.getPrimaryVideoTrack())!;
            const sourcePackets = await packets(sourceVideo);
            const outputPackets = await packets(video);
            expect(outputPackets.map((packet) => packet.data)).toEqual(sourcePackets.map((packet) => packet.data));
            for (let i = 0; i < outputPackets.length; i++) {
                expect(outputPackets[i]!.timestamp).toBeCloseTo(sourcePackets[i]!.timestamp - start, 6);
            }
            expect(outputPackets[0]!.timestamp).toBeCloseTo(-start);
            expect(await video.computeDuration()).toBeCloseTo(2 - start);

            const sourceAudio = (await source.getPrimaryAudioTrack())!;
            const sourceBoundary = (await new EncodedPacketSink(sourceAudio).getPacket(start))!;
            const audio = (await output.getPrimaryAudioTrack())!;
            const outputBoundary = (await new EncodedPacketSink(audio).getFirstPacket())!;
            expect(outputBoundary.data).toEqual(sourceBoundary.data);
            expect(outputBoundary.timestamp).toBeCloseTo(sourceBoundary.timestamp - start, 6);
            expect(outputBoundary.timestamp).toBeLessThan(0);
            expect(outputBoundary.timestamp + outputBoundary.duration).toBeGreaterThan(0);
            expect(await audio.computeDuration()).toBeCloseTo(2 - start);

            expect(saved.result.gpmfInjected).toBe(true);
            const index = await buildMp4Index(saved.file);
            const gpmd = findGpmdTrack(index)!;
            expect(gpmd).not.toBeNull();
            const timescale = readMediaTimescale(index.moovView!, gpmd.trakBox)!;
            const durations = readSampleDurationsInTicks(index.moovView!, gpmd.trakBox)!;
            expect(durations.reduce((sum, duration) => sum + duration, 0) / timescale).toBeCloseTo(2 - start);
            const videoBox = index.tracks.find((track) => track.handlerType === "vide")!.trakBox;
            expect(findBox(index.moovView!, videoBox.payloadStart, videoBox.end, "edts")).not.toBeNull();
        } finally {
            source.dispose();
            output.dispose();
        }
    });

    it("keeps trimmed B-frame joins aligned across a long export", async () => {
        const file = fixture(H264_FIXTURE);
        const start = 0.35;
        const output = open((await save(Array<File>(30).fill(file), { start })).file);
        try {
            const video = (await output.getPrimaryVideoTrack())!;
            const audio = (await output.getPrimaryAudioTrack())!;
            const outputPackets = await packets(video);
            expect(outputPackets).toHaveLength(1800);
            expect(outputPackets[0]!.timestamp).toBeCloseTo(-start);
            expect(await video.computeDuration()).toBeCloseTo(60 - start);
            expect(await audio.computeDuration()).toBeCloseTo(60 - start);
            for (let i = 1; i < 30; i++) {
                expect(outputPackets[i * 60]!.timestamp).toBeCloseTo(i * 2 - start);
            }
            expect(new Set(outputPackets.map((packet) => packet.timestamp)).size).toBe(1800);
        } finally {
            output.dispose();
        }
    });

    it("retains complete GOPs when joining files that already contain decoder preroll", async () => {
        const file = (await save([fixture(H264_FIXTURE)], { start: 0.35 })).file;
        const output = open((await save([file, file])).file);
        try {
            const video = (await output.getPrimaryVideoTrack())!;
            const outputPackets = await packets(video);
            expect(outputPackets).toHaveLength(120);
            expect(outputPackets[0]!.timestamp).toBeCloseTo(-0.35);
            expect(outputPackets[60]!.timestamp).toBeCloseTo(1.65);
            expect(outputPackets[60]!.type).toBe("key");
            expect(await video.computeDuration()).toBeCloseTo(3.65);
            expect(new Set(outputPackets.map((packet) => packet.timestamp)).size).toBe(120);
        } finally {
            output.dispose();
        }
    });

    it("keeps B-frame segment joins on the complete presentation timeline", async () => {
        const file = fixture(H264_FIXTURE);
        const output = open((await save(Array<File>(30).fill(file))).file);
        try {
            const video = (await output.getPrimaryVideoTrack())!;
            const audio = (await output.getPrimaryAudioTrack())!;
            const outputPackets = await packets(video);
            expect(outputPackets).toHaveLength(1800);
            expect(await video.computeDuration()).toBeCloseTo(60);
            expect(await audio.computeDuration()).toBeCloseTo(60);
            expect(outputPackets[60]!.timestamp).toBeCloseTo(2);
            expect(new Set(outputPackets.map((packet) => packet.timestamp)).size).toBe(1800);
        } finally {
            output.dispose();
        }
    });

    it("retains in-range B-frames and the later-presented references they depend on", async () => {
        const file = fixture(H264_FIXTURE);
        const source = open(file);
        const output = open((await save([file], { end: 0.5 })).file);
        try {
            const sourcePackets = await packets((await source.getPrimaryVideoTrack())!);
            const outputPackets = await packets((await output.getPrimaryVideoTrack())!);
            for (const packet of sourcePackets.filter((packet) => packet.timestamp < 0.5)) {
                expect(outputPackets.find((candidate) => candidate.timestamp === packet.timestamp)?.data).toEqual(
                    packet.data,
                );
            }
            expect(outputPackets.some((packet) => packet.timestamp > 0.5)).toBe(true);
            expect(outputPackets.map((packet) => packet.data)).toEqual(
                sourcePackets.slice(0, outputPackets.length).map((packet) => packet.data),
            );
        } finally {
            source.dispose();
            output.dispose();
        }
    });

    // A copied track has no packets for an audio-less file, and the MP4 muxer
    // holds every video packet until the audio passes it. Such ranges re-encode
    // the audio instead. Node decodes PCM but has no audio encoder, so there the
    // re-encode path is visible as a track dropped for the missing encoder.
    it("re-encodes instead of copying audio across a file without audio", async () => {
        const pcm = await withPcmAudio(fixture(H264_FIXTURE), { format: "mov", sampleRate: 8000 });
        const silent = await remuxFixture(fixture(H264_FIXTURE));
        const probe = await probeAudioUniformity([silent, pcm]);
        expect(probe.uniform).toBe(true);
        expect(probe.firstFile).toBe(pcm);
        expect(probe.hasAudiolessFiles).toBe(true);

        const alone = await save([pcm]);
        expect(alone.result.audioDroppedNoEncoder, "a range with audio throughout copies it").toBe(false);
        const saved = await save([silent, pcm]);
        expect(saved.result.audioDroppedHeterogeneous).toBe(false);
        expect(saved.result.audioDroppedNoEncoder, "the copy is refused for a re-encode").toBe(true);
        const output = open(saved.file);
        try {
            expect(await output.getPrimaryAudioTrack()).toBeNull();
            expect(await (await output.getPrimaryVideoTrack())!.computeDuration()).toBeCloseTo(4, 1);
        } finally {
            output.dispose();
        }
    });

    it("counts a repaired audio track without packets as a file without audio", async () => {
        const file = fixture(H264_FIXTURE);
        const repaired = await withRepairedPhantomAudio(file);
        const repairedInput = open(repaired);
        try {
            const emptyTrack = await repairedInput.getPrimaryAudioTrack();
            expect(emptyTrack, "repaired file keeps its audio track").not.toBeNull();
            expect(await emptyTrack!.getDecoderConfig(), "repaired track keeps its configuration").not.toBeNull();
            expect(await new EncodedPacketSink(emptyTrack!).getFirstPacket(), "repaired track is empty").toBeNull();
        } finally {
            repairedInput.dispose();
        }

        const probe = await probeAudioUniformity([repaired, file]);
        expect(probe.uniform).toBe(true);
        expect(probe.firstFile).toBe(file);
        expect(probe.hasAudiolessFiles).toBe(true);
        expect((await probeAudioUniformity([file, file])).hasAudiolessFiles).toBe(false);
    });

    it("keeps every video packet when AAC Main cannot be copied or decoded", async () => {
        const file = fixture("../tests/testdata/audio-export/__fixtures__/aac-main/20260101_120000.TS");
        const source = open(file);
        const saved = await save([file]);
        const output = open(saved.file);
        const reference = open(await remuxFixture(file));
        try {
            expect((await (await source.getPrimaryAudioTrack())!.getDecoderConfig())?.codec).toBe("mp4a.40.1");
            expect(saved.result.audioDroppedUnsupported).toBe(true);
            expect(saved.result.audioDroppedNoEncoder).toBe(false);
            expect(await output.getPrimaryAudioTrack()).toBeNull();
            const expected = await packets((await reference.getPrimaryVideoTrack())!);
            const actual = await packets((await output.getPrimaryVideoTrack())!);
            expect(actual.map((packet) => packet.data)).toEqual(expected.map((packet) => packet.data));
            expect(await (await output.getPrimaryVideoTrack())!.computeDuration()).toBeCloseTo(
                (await (await source.getPrimaryVideoTrack())!.computeDuration()) - (await getInputTimeOrigin(source)),
            );
        } finally {
            source.dispose();
            output.dispose();
            reference.dispose();
        }
    });

    it.each([
        { format: "mov", sampleRate: 8000 },
        { format: "mkv", sampleRate: 8000, omitDuration: true },
        { format: "mkv", sampleRate: 48000, packetFrames: 1024 },
    ] satisfies PcmFixtureOptions[])(
        "copies $format PCM at $sampleRate Hz alongside the video without losing frames",
        async (options: PcmFixtureOptions) => {
            const file = await withPcmAudio(fixture(H264_FIXTURE), options);
            const source = open(file);
            let output: Input | undefined;
            try {
                const sourceAudio = (await source.getPrimaryAudioTrack())!;
                const sourcePackets = await packets(sourceAudio);
                if (!options.packetFrames) expect(sourcePackets, "the source audio is one packet").toHaveLength(1);
                if (options.omitDuration) {
                    expect(
                        sourcePackets[0]!.duration,
                        "Matroska derives an omitted PCM block duration from its bytes",
                    ).toBeCloseTo(sourcePackets[0]!.byteLength / (2 * options.sampleRate));
                }
                if (options.packetFrames) {
                    expect(sourcePackets[1]!.timestamp, "Matroska rounds PCM timestamps to milliseconds").toBeLessThan(
                        options.packetFrames / options.sampleRate,
                    );
                }
                const saved = await save([file]);
                output = open(saved.file);
                expect(saved.result.audioDroppedUnsupported).toBe(false);
                const outputAudio = await output.getPrimaryAudioTrack();
                expect(outputAudio).not.toBeNull();
                expect(await outputAudio!.getCodec()).toBe("pcm-s16");
                const outputPackets = await packets(outputAudio!);
                // The output reads back one packet per chunk; several chunks mean the
                // audio was written alongside the video instead of after it.
                if (!options.packetFrames) {
                    expect(outputPackets.length, "the copied audio is split into chunks").toBeGreaterThan(1);
                }
                const original = Buffer.concat(sourcePackets.map((packet) => packet.data));
                expect(
                    Buffer.concat(outputPackets.map((packet) => packet.data)).equals(original),
                    "the copy is lossless",
                ).toBe(true);
                expect(await outputAudio!.getFirstTimestamp()).toBeCloseTo(0);
                const config = (await sourceAudio.getDecoderConfig())!;
                const frameCount = original.byteLength / (2 * config.numberOfChannels);
                expect(await outputAudio!.computeDuration()).toBeCloseTo(frameCount / config.sampleRate);
                expect((await packets((await output.getPrimaryVideoTrack())!)).map((packet) => packet.data)).toEqual(
                    (await packets((await source.getPrimaryVideoTrack())!)).map((packet) => packet.data),
                );
            } finally {
                source.dispose();
                output?.dispose();
            }
        },
    );

    it("ends a one-chunk PCM track with the video when the clip ends inside the chunk", async () => {
        const file = await withPcmAudio(fixture(H264_FIXTURE), { format: "mov", sampleRate: 8000 });
        const source = open(file);
        let output: Input | undefined;
        try {
            const sourceAudio = (await source.getPrimaryAudioTrack())!;
            const sourcePackets = await packets(sourceAudio);
            expect(sourcePackets, "the source audio is one packet").toHaveLength(1);
            const sourceDuration = await sourceAudio.computeDuration();
            const saved = await save([file], { end: sourceDuration / 2 });
            output = open(saved.file);
            const videoEnd = await (await output.getPrimaryVideoTrack())!.computeDuration();
            expect(videoEnd, "the clip ends inside the chunk").toBeLessThan(sourceDuration - 0.5);
            const outputAudio = (await output.getPrimaryAudioTrack())!;
            expect(await outputAudio.computeDuration(), "the audio ends with the video").toBeCloseTo(videoEnd, 3);
            const copied = Buffer.concat((await packets(outputAudio)).map((packet) => packet.data));
            expect(copied.byteLength).toBeLessThan(sourcePackets[0]!.byteLength);
            expect(
                copied.equals(sourcePackets[0]!.data.subarray(0, copied.byteLength)),
                "the copy is a lossless prefix",
            ).toBe(true);
        } finally {
            source.dispose();
            output?.dispose();
        }
    });

    it("leaves the part of a one-chunk PCM track before the clip out of the file", async () => {
        const file = await withPcmAudio(fixture(H264_FIXTURE), { format: "mov", sampleRate: 8000 });
        const source = open(file);
        let output: Input | undefined;
        try {
            const sourceAudio = (await source.getPrimaryAudioTrack())!;
            const sourcePackets = await packets(sourceAudio);
            expect(sourcePackets, "the source audio is one packet").toHaveLength(1);
            const start = (await sourceAudio.computeDuration()) / 2;
            const saved = await save([file], { start });
            output = open(saved.file);
            const outputPackets = await packets((await output.getPrimaryAudioTrack())!);
            expect(outputPackets[0]!.timestamp, "the copy starts at the clip start").toBeCloseTo(0, 3);
            const copied = Buffer.concat(outputPackets.map((packet) => packet.data));
            const skippedBytes = sourcePackets[0]!.byteLength - copied.byteLength;
            expect(skippedBytes / 2 / 8000, "the stored audio skips the trimmed head").toBeCloseTo(start, 2);
            expect(copied.equals(sourcePackets[0]!.data.subarray(skippedBytes)), "the copy is a lossless suffix").toBe(
                true,
            );
        } finally {
            source.dispose();
            output?.dispose();
        }
    });

    it("keeps video when MOV audio cannot be represented in an MP4 track", async () => {
        const file = await remuxFixture(fixture(H264_FIXTURE), true);
        const source = open(file);
        const output = open((await save([file])).file);
        try {
            expect(await (await source.getPrimaryAudioTrack())!.getCodec()).toBe("pcm-u8");
            expect(await output.getPrimaryAudioTrack()).toBeNull();
            const expected = await packets((await source.getPrimaryVideoTrack())!);
            const actual = await packets((await output.getPrimaryVideoTrack())!);
            expect(actual).toHaveLength(expected.length);
            expect(actual.map((packet) => packet.data)).toEqual(expected.map((packet) => packet.data));
        } finally {
            source.dispose();
            output.dispose();
        }
    });

    it("reports a file whose data ends before its index", async () => {
        const whole = await remuxFixture(fixture(H264_FIXTURE), false, undefined, "in-memory");
        const cut = new File([whole.slice(0, Math.floor(whole.size * 0.6))], whole.name);
        const trip = await tripOf([cut]);
        expect(trip.timeline.contentDurationSec, "the index still covers the whole clip").toBeCloseTo(2, 1);

        expect((await save([whole])).result.decodeTruncated, "an intact file is not reported").toBe(false);
        expect((await save([cut], { end: 0.5 })).result.decodeTruncated, "the selected footage exists").toBe(false);
        const saved = await save([cut]);
        expect(saved.result.decodeTruncated).toBe(true);
        const output = open(saved.file);
        try {
            const duration = await (await output.getPrimaryVideoTrack())!.computeDuration();
            expect(duration, "the clip keeps the footage that exists").toBeGreaterThan(0.5);
            expect(duration, "the clip lacks the missing footage").toBeLessThan(1.6);
        } finally {
            output.dispose();
        }
        await expect(save([cut], { start: 1.6 })).rejects.toThrow("no video packets in selected range in file");
    });

    it("does not report an intact file whose audio extends past its video", async () => {
        const file = await withPcmAudio(fixture(H264_FIXTURE), {
            format: "mov",
            sampleRate: 8000,
            packetFrames: 4000,
            extraAudioSec: 1,
        });
        const trip = await tripOf([file]);
        expect(trip.timeline.contentDurationSec, "container duration covers the audio tail").toBeGreaterThan(2.5);
        const saved = await save([file]);
        expect(saved.result.decodeTruncated).toBe(false);
    });

    it("rejects incompatible video before committing any output", async () => {
        const files = [fixture(H264_FIXTURE), fixture("../tests/testdata/no-gps-h264/clip-no-gps.mp4")];
        const trip = await tripOf(files);
        const handle = createInMemoryFileHandle("export.mp4");
        await expect(
            exportClip({
                trip,
                channel: "front",
                startTripSec: 0,
                endTripSec: trip.timeline.contentDurationSec,
                withAudio: true,
                withGpmf: false,
                mp4Writable: await handle.createWritable(),
                onProgress() {},
            }),
        ).rejects.toMatchObject({ name: "IncompatibleVideoConfigError" });
        expect((await handle.getFile()).size).toBe(0);
    });

    it("rejects packet framing changes with an otherwise identical video configuration", async () => {
        const file = fixture("./parsers/__fixtures__/juscar/real-anonymized.TS");
        const remuxed = await remuxFixture(file);
        const source = open(file);
        const mp4 = open(remuxed);
        try {
            const originalConfig = await (await source.getPrimaryVideoTrack())!.getDecoderConfig();
            const remuxedConfig = await (await mp4.getPrimaryVideoTrack())!.getDecoderConfig();
            expect(originalConfig?.codec).toBe(remuxedConfig?.codec);
            expect(originalConfig?.codedWidth).toBe(remuxedConfig?.codedWidth);
            expect(originalConfig?.description).toBeUndefined();
            expect(remuxedConfig?.description).toBeDefined();
        } finally {
            source.dispose();
            mp4.dispose();
        }
        await expect(save([file, remuxed])).rejects.toMatchObject({ name: "IncompatibleVideoConfigError" });
    });

    it("preserves an existing destination when cancelled after copying begins", async () => {
        const file = fixture(H264_FIXTURE);
        const trip = await tripOf([file]);
        const handle = createInMemoryFileHandle("existing.mp4", file.size);
        const existing = await handle.createWritable();
        await existing.write(await file.arrayBuffer());
        await existing.close();
        const controller = new AbortController();
        // The progress throttle is the cancellation trigger under test.
        vi.useFakeTimers({ toFake: ["performance"] });
        try {
            vi.advanceTimersByTime(1000);
            await expect(
                exportClip({
                    trip,
                    channel: "front",
                    startTripSec: 0,
                    endTripSec: trip.timeline.contentDurationSec,
                    withAudio: false,
                    withGpmf: false,
                    mp4Writable: await handle.createWritable(),
                    signal: controller.signal,
                    onProgress(progress) {
                        if (progress.pct !== undefined) controller.abort();
                    },
                }),
            ).rejects.toMatchObject({ name: "AbortError" });
            expect(await (await handle.getFile()).arrayBuffer()).toEqual(await file.arrayBuffer());
            expect(getLogBuffer().filter((entry) => entry.msg.startsWith("writable close"))).toHaveLength(0);
            expect(getLogBuffer().filter((entry) => entry.msg === "segment copy failed")).toHaveLength(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it("identifies a damaged TS segment and discards its output without closing the aborted file", async () => {
        const original = fixture("./parsers/__fixtures__/juscar/real-anonymized.TS");
        const bytes = new Uint8Array(await original.arrayBuffer());
        bytes[Math.floor(bytes.length / 188 / 2) * 188] = 0;
        const damaged = new File([bytes], "damaged.ts");
        // Index the intact recording; corruption is encountered during the packet walk.
        const trip = await tripOf([original, original]);
        trip.frames[1]!.channels.front!.file = damaged;
        const handle = createInMemoryFileHandle("existing.mp4");
        const existing = await handle.createWritable();
        const previousBytes = new Uint8Array([1, 2, 3]);
        await existing.write(previousBytes);
        await existing.close();

        await expect(
            exportClip({
                trip,
                channel: "front",
                startTripSec: 0,
                endTripSec: trip.timeline.contentDurationSec,
                withAudio: true,
                withGpmf: false,
                mp4Writable: await handle.createWritable(),
                onProgress() {},
            }),
        ).rejects.toThrow("Invalid TS packet sync byte");

        expect(new Uint8Array(await (await handle.getFile()).arrayBuffer())).toEqual(previousBytes);
        const failure = getLogBuffer().find((entry) => entry.msg === "segment copy failed");
        expect(failure?.ctx).toMatchObject({
            segmentNumber: 2,
            segmentsCount: 2,
            file: damaged.name,
            fileSizeBytes: damaged.size,
            videoPackets: 0,
            audioPackets: 0,
        });
        expect(getLogBuffer().filter((entry) => entry.msg === "segment copied")).toHaveLength(1);
        expect(getLogBuffer().filter((entry) => entry.msg.startsWith("writable close"))).toHaveLength(0);
    });

    it("propagates an exhausted source-read failure during audio preflight", async () => {
        const file = fixture(H264_FIXTURE);
        const failure = new DOMException("requested file could not be read", "NotReadableError");
        const slice = file.slice.bind(file);
        let attempts = 0;
        file.slice = (...args) => {
            const blob = slice(...args);
            blob.stream = () =>
                new ReadableStream({
                    start(controller) {
                        attempts++;
                        controller.error(failure);
                    },
                });
            return blob;
        };
        vi.useFakeTimers();
        try {
            const rejected = expect(probeAudioUniformity([file])).rejects.toBe(failure);
            await vi.advanceTimersByTimeAsync(10_000);
            await rejected;
            expect(attempts).toBeGreaterThan(1);
        } finally {
            vi.useRealTimers();
        }
    });
});
