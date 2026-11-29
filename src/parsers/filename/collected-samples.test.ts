import { describe, expect, it } from "vitest";
import { frameRecordingMode, groupTrips, tripAllCandidates } from "../../trips.js";
import { buildProvisionalCandidate } from "../../ui/ingest-candidate.js";
import { cameraFingerprint } from "../camera-fingerprint.js";
import { shouldTryEmbeddedGps } from "../gps-source-hints.js";
import type { VendorFile } from "../types.js";
import {
    classifyFilenameChannel,
    classifyFilenameMode,
    classifyFilenameSequence,
    classifyFilenameTime,
    classifyFilenameTimelapse,
} from "./index.js";

function vf(path: string): VendorFile {
    return { file: new File([], path.split("/").at(-1)!), relativePath: path };
}

describe("collected recording filenames", () => {
    it.each(["vantrue-n2s-dzien-front.MP4", "vantrue-n2s-dzien-wnetrze.MP4", "vantrue-n2s-noc-front.MP4", "day-a.MP4"])(
        "leaves descriptive review filename %s unclassified while allowing embedded GPS",
        (name) => {
            const file = vf(name);
            expect(classifyFilenameChannel(file)).toBeNull();
            expect(classifyFilenameTime(file)).toBeNull();
            expect(classifyFilenameMode(file)).toBeNull();
            expect(classifyFilenameSequence(file)).toBeNull();
            expect(shouldTryEmbeddedGps(file, false)).toBe(true);
        },
    );

    it.each(["20240812_125341F.MOV", "20241218_095819F.MOV"])(
        "recognizes the Type S MOV clock and front channel in %s",
        (name) => {
            const file = vf(name);
            expect(classifyFilenameChannel(file)).toEqual({ channel: "front", confident: true });
            expect(classifyFilenameTime(file)).not.toBeNull();
            expect(shouldTryEmbeddedGps(file, false)).toBe(true);
            const rear = vf(name.replace("F.MOV", "R.mov"));
            const unknown = vf(name.replace("F.MOV", "X.MOV"));
            expect(classifyFilenameChannel(rear)).toEqual({ channel: "rear", confident: true });
            expect(classifyFilenameChannel(unknown)).toEqual({ channel: "side", confident: false });
            expect(cameraFingerprint(file)).toBe(cameraFingerprint(rear));
            expect(cameraFingerprint(file)).toBe(cameraFingerprint(unknown));
            expect(cameraFingerprint(file)).not.toBe(cameraFingerprint(vf(name.replace(".MOV", ".mp4"))));
        },
    );

    it("reads the documented FineVu clock and stream tokens without inferring a recording mode", () => {
        const file = vf("20200830-17h11m13s_FR_N.mp4");
        expect(classifyFilenameTime(file)?.toISOString()).toBe("2020-08-30T17:11:13.000Z");
        expect(classifyFilenameMode(file)).toBeNull();
        expect(classifyFilenameChannel(file)).toBeNull();
        const other = vf("20200830-17h36m08s_FR_N.mp4");
        expect(classifyFilenameTime(other)?.toISOString()).toBe("2020-08-30T17:36:08.000Z");
        expect(cameraFingerprint(other)).toBe(cameraFingerprint(file));
        const front = vf("20230921-11h17m59s_FO_N.mp4");
        const rear = vf("20230921-11h17m59s_OR_N.mp4");
        expect(classifyFilenameChannel(front)).toEqual({ channel: "front", confident: true });
        expect(classifyFilenameChannel(rear)).toEqual({ channel: "rear", confident: true });
        expect(cameraFingerprint(front)).toBe(cameraFingerprint(rear));
        expect(cameraFingerprint(front)).not.toBe(cameraFingerprint(file));
        for (const mode of ["N", "E", "P", "X"]) {
            expect(classifyFilenameMode(vf(`20230921-11h17m59s_FO_${mode}.mp4`))).toBeNull();
        }
        const unknown = vf("20230921_11h17m59s_XY_N.mp4");
        expect(classifyFilenameTime(unknown)?.toISOString()).toBe("2023-09-21T11:17:59.000Z");
        expect(classifyFilenameChannel(unknown)).toBeNull();
        expect(cameraFingerprint(unknown)).not.toBe(cameraFingerprint(front));
        expect(classifyFilenameTime(vf("20200230-17h11m13s_FR_N.mp4"))).toBeNull();
        expect(classifyFilenameTime(vf("20200830-25h11m13s_FR_N.mp4"))).toBeNull();
        expect(classifyFilenameMode(vf("20200830-17h11m13s_FR_X.mp4"))).toBeNull();
        expect(shouldTryEmbeddedGps(file, false)).toBe(true);
    });

    it("keeps Garmin's counter separate from time and uses only the adjacent card mode folder", () => {
        expect(classifyFilenameSequence(vf("GRMN0240.MP4"))).toBe(240);
        expect(classifyFilenameTime(vf("GRMN0240.MP4"))).toBeNull();
        expect(classifyFilenameMode(vf("GRMN0240.MP4"))).toBeNull();
        const folders = [
            "100EVENT",
            "102SAVED",
            "103PARKM",
            "104TLPSE",
            "104UNSVD",
            "105UNSVD",
            "101SAVED",
            "203PARKM",
            "105TLPSE",
        ];
        const files = folders.map((folder) => vf(`card/DCIM/${folder}/GRMN0240.MP4`));
        expect(files.map(classifyFilenameMode)).toEqual([
            "event",
            "manual",
            "parking",
            "normal",
            "normal",
            "normal",
            "manual",
            "parking",
            "normal",
        ]);
        expect(files.map(classifyFilenameTimelapse)).toEqual([
            false,
            false,
            false,
            true,
            false,
            false,
            false,
            false,
            true,
        ]);
        expect(new Set(files.map(cameraFingerprint)).size).toBe(1);
        expect(classifyFilenameMode(vf("card/DCIM/100EVENT/archive/GRMN0240.MP4"))).toBeNull();
        expect(classifyFilenameSequence(vf("GRMN9007199254740992.MP4"))).toBeNull();
        expect(cameraFingerprint(files[0]!)).not.toBe(cameraFingerprint(vf("other/DCIM/100EVENT/GRMN0240.MP4")));
        expect(classifyFilenameMode(vf("card/DCIM/101SAVED/clip.mp4"))).toBeNull();
        expect(classifyFilenameMode(vf("card/DCIM/101SAVED-extra/GRMN0240.MP4"))).toBeNull();
    });

    it("keeps Kaiser duration suffixes and event folders out of sequence and camera identity", () => {
        const normal = vf("card/DCIM/100video/20240113175633_163.MP4");
        const event = vf("card/DCIM/101video/20240113175916_10.MP4");
        expect(classifyFilenameMode(normal)).toBe("normal");
        expect(classifyFilenameMode(event)).toBe("event");
        expect(classifyFilenameSequence(normal)).toBeNull();
        expect(classifyFilenameSequence(event)).toBeNull();
        expect(cameraFingerprint(normal)).toBe(cameraFingerprint(event));
        const shortEvent = vf("card/DCIM/101video/20240113175916_1.MP4");
        expect(classifyFilenameMode(shortEvent)).toBe("event");
        expect(classifyFilenameSequence(shortEvent)).toBeNull();
        expect(classifyFilenameChannel(shortEvent)).toEqual({ channel: "front", confident: false });
        expect(cameraFingerprint(normal)).toBe(cameraFingerprint(shortEvent));
        expect(cameraFingerprint(normal)).not.toBe(cameraFingerprint(vf("other/DCIM/100video/20240113175633_163.MP4")));
        expect(classifyFilenameSequence(vf("20240113175633_163.MP4"))).toBe(163);
        const ddpaiFront = vf("DCIM/100video/20190719161640_0060.mp4");
        const ddpaiRear = vf("DCIM/100video/20190719161640_0060_A.mp4");
        expect(cameraFingerprint(ddpaiFront)).toBe(cameraFingerprint(ddpaiRear));
        expect(classifyFilenameSequence(ddpaiFront)).toBe(60);
        const unpaddedFront = vf("DCIM/100video/20190719161640_60.mp4");
        const unpaddedRear = vf("DCIM/100video/20190719161640_60_A.mp4");
        expect(cameraFingerprint(unpaddedFront)).toBe(cameraFingerprint(unpaddedRear));
    });

    it.each(["DCIM/100video", "DCIM/101video", "100video", "101video"])(
        "keeps unpadded DDPai siblings together in %s",
        (folder) => {
            const files = ["20190719161640_60.mp4", "20190719161640_60_A.mp4"].map((name) =>
                vf(`card/${folder}/${name}`),
            );
            expect(new Set(files.map(cameraFingerprint)).size).toBe(1);
            expect(files.map(classifyFilenameMode)).toEqual(
                folder.endsWith("101video") ? ["event", "event"] : ["normal", "normal"],
            );
            const candidates = files.map((file) =>
                buildProvisionalCandidate({
                    file,
                    fingerprint: cameraFingerprint(file),
                    startUtc: classifyFilenameTime(file)!.getTime() / 1000,
                    startSource: "name",
                    cameraTzSec: null,
                    durationSec: 60,
                    records: [],
                    appliedExtractors: [],
                }),
            );
            const trips = groupTrips(candidates);
            expect(trips).toHaveLength(1);
            expect(Object.keys(trips[0]!.frames[0]!.channels).sort()).toEqual(["front", "rear"]);
        },
    );

    it.each(["HP", "\\"])("chains HP f491x loop and event clips into one paired trip under %s", (root) => {
        // Names and layout from a reported card: one counter across HPIM and
        // EMER, an event clip filed under Emergency/ in place of a loop segment.
        const names = [
            "Video/F/HPIM261127-191045-000095F.mp4",
            "Video/R/HPIM261127-191045-000095R.mp4",
            "Emergency/F/EMER261127-191145-000096F.mp4",
            "Emergency/R/EMER261127-191145-000096R.mp4",
            "Video/F/HPIM261127-191245-000097F.mp4",
            "Video/R/HPIM261127-191245-000097R.mp4",
        ];
        const files = names.map((name) => vf(`${root}/${name}`));
        expect(files.map((file) => classifyFilenameChannel(file))).toEqual(
            files.map((_, i) => ({ channel: i % 2 === 0 ? "front" : "rear", confident: true })),
        );
        expect(files.map(classifyFilenameMode)).toEqual(["normal", "normal", "event", "event", "normal", "normal"]);
        expect(files.map(classifyFilenameSequence)).toEqual([95, 95, 96, 96, 97, 97]);
        expect(classifyFilenameTime(files[2]!)?.toISOString()).toBe("2026-11-27T19:11:45.000Z");
        expect(classifyFilenameTime(vf("HPIM261327-191045-000095F.mp4"))).toBeNull();
        expect(files.every((file) => shouldTryEmbeddedGps(file, false))).toBe(true);
        expect(new Set(files.map(cameraFingerprint)).size).toBe(1);
        expect(cameraFingerprint(files[0]!)).not.toBe(cameraFingerprint(vf(`other/${names[0]}`)));
        // The f969x TS family keeps its own shape and fingerprint.
        expect(cameraFingerprint(vf(`${root}/Normal/F/HPIM20261127-191045F.TS`))).not.toBe(
            cameraFingerprint(files[0]!),
        );

        const candidates = files.map((file) =>
            buildProvisionalCandidate({
                file,
                fingerprint: cameraFingerprint(file),
                startUtc: classifyFilenameTime(file)!.getTime() / 1000,
                startSource: "name",
                cameraTzSec: null,
                durationSec: 60,
                records: [],
                appliedExtractors: [],
            }),
        );
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames).toHaveLength(3);
        for (const frame of trips[0]!.frames) {
            expect(Object.keys(frame.channels).sort()).toEqual(["front", "rear"]);
        }
        expect(trips[0]!.frames.map(frameRecordingMode)).toEqual(["normal", "event", "normal"]);

        // A lower-cased copy of the card keeps one camera across both prefixes.
        const lower = names.map((name) => vf(`${root}/${name.toLowerCase()}`));
        expect(new Set(lower.map(cameraFingerprint)).size).toBe(1);
        expect(lower.map(classifyFilenameMode)).toEqual(["normal", "normal", "event", "event", "normal", "normal"]);
    });

    describe("BlackVue Record/ drives", () => {
        // BlackVue writes every clip to Record/ and names each with its
        // date, time, mode letter and channel letter.
        function blackvueTrips(names: readonly string[]) {
            const candidates = names.map((name) => {
                const file = vf(`BlackVue/Record/${name}`);
                return buildProvisionalCandidate({
                    file,
                    fingerprint: cameraFingerprint(file),
                    startUtc: classifyFilenameTime(file)!.getTime() / 1000,
                    startSource: "name",
                    cameraTzSec: null,
                    durationSec: 60,
                    records: [],
                    appliedExtractors: [],
                });
            });
            return groupTrips(candidates);
        }
        const frameNames = (trip: ReturnType<typeof blackvueTrips>[number]) =>
            trip.frames.map((frame) =>
                Object.values(frame.channels)
                    .map((candidate) => candidate.file.name)
                    .sort(),
            );

        it.each(["E", "O", "A", "T", "B", "R", "X"])("keeps a %s event clip inside its drive", (mode) => {
            // The event clip takes the place of a loop segment.
            const trips = blackvueTrips([
                "20250722_110221_NF.mp4",
                "20250722_110221_NR.mp4",
                `20250722_110321_${mode}F.mp4`,
                `20250722_110321_${mode}R.mp4`,
                "20250722_110421_NF.mp4",
                "20250722_110421_NR.mp4",
            ]);
            expect(trips).toHaveLength(1);
            expect(trips[0]!.isParking).toBe(false);
            expect(trips[0]!.frames.map((frame) => Object.keys(frame.channels).sort())).toEqual([
                ["front", "rear"],
                ["front", "rear"],
                ["front", "rear"],
            ]);
            expect(trips[0]!.frames.map(frameRecordingMode)).toEqual(["normal", "event", "normal"]);
        });

        it("opens the parking session with a parking impact", () => {
            const trips = blackvueTrips([
                "20250722_110221_NF.mp4",
                "20250722_110221_NR.mp4",
                "20250722_110321_IF.mp4",
                "20250722_110321_IR.mp4",
                "20250722_110421_PF.mp4",
                "20250722_110421_PR.mp4",
            ]);
            expect(trips.map((trip) => trip.isParking)).toEqual([false, true]);
            expect(trips[1]!.frames.map(frameRecordingMode)).toEqual(["event", "parking"]);
            // With no parked loop clip at all the impact is still a parking session.
            expect(blackvueTrips(["20250722_110321_IF.mp4", "20250722_110321_IR.mp4"])[0]!.isParking).toBe(true);
        });

        it("pairs the channels of a Live Event upload without its originals", () => {
            // The manufacturer's own example name, plus its rear sibling.
            const trips = blackvueTrips(["20210510_162559_IFL.mp4", "20210510_162559_IRL.mp4"]);
            expect(trips).toHaveLength(1);
            expect(trips[0]!.isParking).toBe(true);
            expect(frameNames(trips[0]!)).toEqual([["20210510_162559_IFL.mp4", "20210510_162559_IRL.mp4"]]);
        });

        it("never plays two recordings of one snap window as a synchronized pair", () => {
            // Only the loop front and the rear of an event cut 10 s later.
            const partial = blackvueTrips(["20250722_120000_NF.mp4", "20250722_120010_ER.mp4"]);
            expect(partial).toHaveLength(1);
            expect(frameNames(partial[0]!)).toEqual([["20250722_120000_NF.mp4"], ["20250722_120010_ER.mp4"]]);
            // Every channel of both recordings: each pairs with its own sibling.
            const full = blackvueTrips([
                "20250722_120000_NF.mp4",
                "20250722_120000_NR.mp4",
                "20250722_120010_EF.mp4",
                "20250722_120010_ER.mp4",
            ]);
            expect(frameNames(full[0]!)).toEqual([
                ["20250722_120000_NF.mp4", "20250722_120000_NR.mp4"],
                ["20250722_120010_EF.mp4", "20250722_120010_ER.mp4"],
            ]);
            // A protected event copy carries the loop clip's stamp and pairs
            // with that moment's other channel.
            expect(frameNames(blackvueTrips(["20250722_120000_EF.mp4", "20250722_120000_NR.mp4"])[0]!)).toEqual([
                ["20250722_120000_EF.mp4", "20250722_120000_NR.mp4"],
            ]);
        });

        it("keys one camera across modes and letter case", () => {
            const names = ["20250722_110221_NF.mp4", "20250722_110321_ef.mp4", "20250722_110421_PR.MP4"];
            const keys = names.map((name) => cameraFingerprint(vf(`BlackVue/Record/${name}`)));
            // The loop-clip key is the one BlackVue cards always had.
            expect(new Set(keys)).toEqual(new Set(["blackvue|BlackVue/Record|#_#_N.mp#"]));
        });
    });

    it.each(["GKU", "\\"])("pairs GKU Video_front and Video_rear clips under %s", (root) => {
        const names = [
            "Video_front/20261101_130759_F.TS",
            "Video_rear/20261101_130759_R.TS",
            "Video_front/20261101_130908_GAP_F.TS",
            "Video_rear/20261101_130908_GAP_R.TS",
        ];
        const files = names.map((name) => vf(`${root}/${name}`));
        expect(files.map((file) => classifyFilenameChannel(file)?.channel)).toEqual(["front", "rear", "front", "rear"]);
        expect(files.map(classifyFilenameTimelapse)).toEqual([false, false, true, true]);
        expect(files.map(classifyFilenameMode)).toEqual(["normal", "normal", "parking", "parking"]);
        expect(classifyFilenameTime(files[2]!)?.toISOString()).toBe("2026-11-01T13:09:08.000Z");
        expect(files.every((file) => shouldTryEmbeddedGps(file, false))).toBe(true);
        expect(new Set(files.map(cameraFingerprint)).size).toBe(1);
        expect(cameraFingerprint(files[0]!)).not.toBe(cameraFingerprint(vf(`other/${names[0]}`)));

        const loopCandidates = files.slice(0, 2).map((file) =>
            buildProvisionalCandidate({
                file,
                fingerprint: cameraFingerprint(file),
                startUtc: classifyFilenameTime(file)!.getTime() / 1000,
                startSource: "name",
                cameraTzSec: null,
                durationSec: 26,
                records: [],
                appliedExtractors: [],
            }),
        );
        const trips = groupTrips(loopCandidates);
        expect(trips).toHaveLength(1);
        expect(Object.keys(trips[0]!.frames[0]!.channels).sort()).toEqual(["front", "rear"]);
    });

    it.each(["GKU", "\\"])("pairs GKU D600 Pro video_front and video_back clips under %s", (root) => {
        // Layout and names from a reported card; `\` is the root name Chrome
        // gives a whole Windows drive.
        const front = vf(`${root}/video_front/2026-11-14_07_12_52_f.ts`);
        const rear = vf(`${root}/video_back/2026-11-14_07_12_53_b.ts`);
        const lockedFront = vf(`${root}/video_front_lock/2026-11-10_14_00_25_f.ts`);
        const lockedRear = vf(`${root}/video_back_lock/2026-11-10_14_00_25_b.ts`);
        const files = [front, rear, lockedFront, lockedRear];
        expect(files.map((file) => classifyFilenameChannel(file))).toEqual([
            { channel: "front", confident: true },
            { channel: "rear", confident: true },
            { channel: "front", confident: true },
            { channel: "rear", confident: true },
        ]);
        expect(files.map(classifyFilenameMode)).toEqual(["normal", "normal", "event", "event"]);
        expect(files.every((file) => shouldTryEmbeddedGps(file, false))).toBe(true);
        expect(cameraFingerprint(rear)).toBe(cameraFingerprint(front));
        expect(cameraFingerprint(lockedRear)).toBe(cameraFingerprint(lockedFront));
        expect(cameraFingerprint(lockedFront), "protected clips keep their own key").not.toBe(cameraFingerprint(front));
        expect(cameraFingerprint(front)).not.toBe(cameraFingerprint(vf("other/video_front/2026-11-14_07_12_52_f.ts")));

        const loopCandidates = [front, rear].map((file) =>
            buildProvisionalCandidate({
                file,
                fingerprint: cameraFingerprint(file),
                startUtc: classifyFilenameTime(file)!.getTime() / 1000,
                startSource: "name",
                cameraTzSec: null,
                durationSec: 180,
                records: [],
                appliedExtractors: [],
            }),
        );
        const trips = groupTrips(loopCandidates);
        expect(trips).toHaveLength(1);
        expect(Object.keys(trips[0]!.frames[0]!.channels).sort()).toEqual(["front", "rear"]);
    });

    it("pairs DVR-prefixed CarDV MOVIE_F and MOVIE_R clips whose counters run per channel", () => {
        // Shape of a reported Mangoal card: the rear counter lags the front one
        // and the rear clip may start a second later. Dates are synthetic.
        const front = vf("CARDV/MOVIE_F/DVR20260101092833_000486_F.MP4");
        const rear = vf("CARDV/MOVIE_R/DVR20260101092834_000474_R.MP4");
        const nextFront = vf("CARDV/MOVIE_F/DVR20260101093133_000487_F.MP4");
        const nextRear = vf("CARDV/MOVIE_R/DVR20260101093134_000475_R.MP4");
        const files = [front, rear, nextFront, nextRear];
        expect(files.map((file) => classifyFilenameChannel(file))).toEqual([
            { channel: "front", confident: true },
            { channel: "rear", confident: true },
            { channel: "front", confident: true },
            { channel: "rear", confident: true },
        ]);
        expect(files.map(classifyFilenameMode)).toEqual(["normal", "normal", "normal", "normal"]);
        expect(files.map(classifyFilenameSequence)).toEqual([486, 474, 487, 475]);
        expect(classifyFilenameTime(rear)?.toISOString()).toBe("2026-01-01T09:28:34.000Z");
        expect(files.every((file) => shouldTryEmbeddedGps(file, false))).toBe(true);
        expect(new Set(files.map(cameraFingerprint)).size).toBe(1);
        expect(cameraFingerprint(front)).not.toBe(
            cameraFingerprint(vf("other/CARDV/MOVIE_F/DVR20260101092833_000486_F.MP4")),
        );

        const candidates = files.map((file) =>
            buildProvisionalCandidate({
                file,
                fingerprint: cameraFingerprint(file),
                startUtc: classifyFilenameTime(file)!.getTime() / 1000,
                startSource: "name",
                cameraTzSec: null,
                durationSec: 180,
                records: [],
                appliedExtractors: [],
            }),
        );
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.frames.map((frame) => Object.keys(frame.channels).sort())).toEqual([
            ["front", "rear"],
            ["front", "rear"],
        ]);
    });

    it("splits a GKU parking time-lapse from the drives right before and after it", () => {
        // Seconds-apart clips, the shape of the reported card around a stop.
        const clips = [
            ["Video_front/20261031_153237_F.TS", 87],
            ["Video_front/20261031_153407_GAP_F.TS", 180],
            ["Video_front/20261031_153710_F.TS", 60],
        ] as const;
        const candidates = clips.map(([path, durationSec]) => {
            const file = vf(`GKU/${path}`);
            return buildProvisionalCandidate({
                file,
                fingerprint: cameraFingerprint(file),
                startUtc: classifyFilenameTime(file)!.getTime() / 1000,
                startSource: "name",
                cameraTzSec: null,
                durationSec,
                records: [],
                appliedExtractors: [],
            });
        });
        const trips = groupTrips(candidates);
        expect(trips.map((trip) => trip.isParking)).toEqual([false, true, false]);
    });

    it.each([
        ["Vantrue S1 Pro Max", ["20250617_133014_00031_N_A.MP4", "20250617_133014_00031_N_B.MP4"]],
        ["Mikavi PQ6", ["20210913120104_0000574A.MP4", "20210913120104_0000575B.MP4", "20210913120104_0000576C.MP4"]],
    ])("groups the collected %s channels into one recording", (_model, names) => {
        const files = names.map((name) => vf(`card/${name}`));
        expect(new Set(files.map(cameraFingerprint)).size).toBe(1);
        const candidates = files.map((file) =>
            buildProvisionalCandidate({
                file,
                fingerprint: cameraFingerprint(file),
                startUtc: classifyFilenameTime(file)!.getTime() / 1000,
                startSource: "name",
                cameraTzSec: null,
                durationSec: 60,
                records: [],
                appliedExtractors: [],
            }),
        );
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        expect(tripAllCandidates(trips[0]!)).toHaveLength(names.length);
        expect(new Set(candidates.map((candidate) => candidate.channel)).size).toBe(names.length);
        expect(classifyFilenameChannel(files[1]!)?.confident).toBe(false);
    });

    // Vantrue N4 card from a user report: split-date names with no counter.
    // The manual E clip starts one second before the loop clip ends and fills
    // the gap until the next loop clip, so it belongs to the same drive.
    const vantrueN4Clips = [
        ["2026_11_16_155830_N_A.MP4", 180],
        ["2026_11_16_155830_N_B.MP4", 180],
        ["2026_11_16_155830_N_C.MP4", 180],
        ["2026_11_16_160129_E_A.MP4", 22],
        ["2026_11_16_160129_E_B.MP4", 21],
        ["2026_11_16_160129_E_C.MP4", 21],
        ["2026_11_16_160150_N_A.MP4", 180],
        ["2026_11_16_160150_N_B.MP4", 180],
        ["2026_11_16_160150_N_C.MP4", 180],
        ["2026_11_16_160450_N_A.MP4", 180],
        ["2026_11_16_160450_N_B.MP4", 180],
        ["2026_11_16_160450_N_C.MP4", 180],
        ["2026_11_16_160751_N_A.MP4", 88],
        ["2026_11_16_160751_N_B.MP4", 89],
        ["2026_11_16_160751_N_C.MP4", 89],
    ] as const;

    it("reads the Vantrue N4 split-date clock, channel and mode letters", () => {
        const front = vf("card/2026_11_16_160129_E_A.MP4");
        expect(classifyFilenameTime(front)?.toISOString()).toBe("2026-11-16T16:01:29.000Z");
        expect(classifyFilenameMode(front)).toBe("event");
        expect(classifyFilenameSequence(front)).toBeNull();
        expect(classifyFilenameChannel(front)).toEqual({ channel: "front", confident: false });
        expect(classifyFilenameChannel(vf("card/2026_11_16_160129_E_B.MP4"))).toEqual({
            channel: "interior",
            confident: false,
        });
        expect(classifyFilenameChannel(vf("card/2026_11_16_160129_E_C.MP4"))).toEqual({
            channel: "rear",
            confident: false,
        });
        expect(classifyFilenameMode(vf("card/2026_11_16_155830_N_A.MP4"))).toBe("normal");
        expect(classifyFilenameMode(vf("card/2026_11_16_155830_P_A.MP4"))).toBe("parking");
        // The optional GPS mount shares the Novatek probe with the counter spelling.
        expect(shouldTryEmbeddedGps(front, false)).toBe(true);
        expect(classifyFilenameChannel(vf("card/2026_11_16_155830_X_A.MP4"))).toBeNull();
        expect(classifyFilenameTime(vf("card/2026_13_16_155830_N_A.MP4"))).toBeNull();
    });

    it("groups the Vantrue N4 loop and event clips of all channels into one drive", () => {
        const candidates = vantrueN4Clips.map(([name, durationSec]) => {
            const file = vf(`card/${name}`);
            return buildProvisionalCandidate({
                file,
                fingerprint: cameraFingerprint(file),
                startUtc: classifyFilenameTime(file)!.getTime() / 1000,
                startSource: "name",
                cameraTzSec: null,
                durationSec,
                records: [],
                appliedExtractors: [],
            });
        });
        expect(new Set(candidates.map((candidate) => candidate.fingerprint)).size).toBe(1);
        const trips = groupTrips(candidates);
        expect(trips).toHaveLength(1);
        const trip = trips[0]!;
        expect(tripAllCandidates(trip)).toHaveLength(vantrueN4Clips.length);
        expect(trip.frames.map((frame) => Object.keys(frame.channels).sort())).toEqual(
            trip.frames.map(() => ["front", "interior", "rear"]),
        );
        expect(trip.frames.map(frameRecordingMode)).toEqual(["normal", "event", "normal", "normal", "normal"]);
    });

    it("keeps Vantrue event and parking clips on the loop clips' camera key", () => {
        const loop = vf("DCIM/Video/Normal/20241223_195136_00305_N_A.MP4");
        const event = vf("DCIM/Video/Event/20241223_195436_00306_E_B.MP4");
        const parking = vf("DCIM/Video/Normal/20241223_205436_00307_P_C.MP4");
        expect(cameraFingerprint(event)).toBe(cameraFingerprint(loop));
        expect(cameraFingerprint(parking)).toBe(cameraFingerprint(loop));
        const splitLoop = vf("DCIM/Video/Normal/2026_11_16_155830_N_A.MP4");
        const splitEvent = vf("DCIM/Video/Event/2026_11_16_160129_E_A.MP4");
        expect(cameraFingerprint(splitEvent)).toBe(cameraFingerprint(splitLoop));
        // The spellings are different firmware families, not one camera.
        expect(cameraFingerprint(splitLoop)).not.toBe(cameraFingerprint(loop));
    });
});
