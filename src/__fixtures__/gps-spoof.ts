// Synthetic loop recordings for the GPS spoofing repair tests. One camera
// drives east at a steady speed; a spoofer moves its receiver to the far side
// of the world and two years ahead. Positions follow the REAL time, so a
// repaired trip can be checked against the drive it really was.

import type { GpsRecord } from "../parsers/types.js";
import { rebuildLog } from "../parser.js";
import { cameraFingerprint } from "../parsers/camera-fingerprint.js";
import { buildProvisionalCandidate } from "../ui/ingest-candidate.js";
import type { Channel } from "../parsers/types.js";
import type { VideoCandidate } from "../trips.js";

/** The device clock the tests run against: 2026-11-30. */
export const NOW_MS = Date.UTC(2026, 10, 30);
/** Where the real drive starts: 2026-10-20 10:00 UTC. */
export const REAL_T0 = Date.UTC(2026, 9, 20, 10, 0, 0) / 1000;
/** The spoofer's clock: 2028-03-08 14:00 UTC. */
export const SPOOF_T0 = Date.UTC(2028, 2, 8, 14, 0, 0) / 1000;
export const CLIP_SEC = 60;
export const SPEED_MS = 25;

const START_LAT = 50;
const START_LON = 30;
const METERS_PER_DEG_LAT = 111_320;

/** Where the car really is at `realUnix`. */
export function realPosition(realUnix: number): { lat: number; lon: number } {
    const meters = (realUnix - REAL_T0) * SPEED_MS;
    return {
        lat: START_LAT,
        lon: START_LON + meters / (METERS_PER_DEG_LAT * Math.cos((START_LAT * Math.PI) / 180)),
    };
}

function record(unixSeconds: number, lat: number, lon: number, speedMs: number): GpsRecord {
    return {
        unixSeconds,
        active: true,
        lat,
        lon,
        speedMs,
        bearingDeg: 90,
        accelXg: 0,
        accelYg: 0,
        accelZg: 0,
        mp4Filename: "",
    };
}

/** One second of the clip: a real fix, or a spoofed one stamped `spoofUnix`. */
export type Second = { real: number } | { spoof: number };

export interface ClipSpec {
    name: string;
    /** The start the recording's own clocks report. */
    startUtc: number;
    /** One entry per second of GPS; empty for a camera without GPS. */
    seconds: readonly Second[];
    channel?: Channel;
    durationSec?: number;
}

export function realSeconds(realStart: number, count = CLIP_SEC): Second[] {
    return Array.from({ length: count }, (_, i) => ({ real: realStart + i }));
}

export function spoofSeconds(spoofStart: number, count = CLIP_SEC): Second[] {
    return Array.from({ length: count }, (_, i) => ({ spoof: spoofStart + i }));
}

/** A ready recording, as a clock pass would leave it before any repair. */
export function clip(spec: ClipSpec): VideoCandidate {
    const folder = { front: "Front", rear: "Rear", interior: "Inside", side: "Side" }[spec.channel ?? "front"];
    const file = {
        file: new File([], spec.name, { lastModified: 0 }),
        relativePath: `DCIM/Movie/${folder}/${spec.name}`,
        sourceKey: "card",
    };
    const records = spec.seconds.map((second) => {
        if ("real" in second) {
            const at = realPosition(second.real);
            return record(second.real, at.lat, at.lon, SPEED_MS);
        }
        // Lima, Peru, at an absurd speed: nothing here may reach the route.
        return record(second.spoof, -12.05, -77.04, 58);
    });
    for (const row of records) row.mp4Filename = spec.name;
    const candidate = buildProvisionalCandidate({
        file,
        fingerprint: cameraFingerprint(file),
        startUtc: spec.startUtc,
        startSource: "gps",
        cameraTzSec: null,
        durationSec: spec.durationSec ?? CLIP_SEC,
        appliedExtractors: records.length > 0 ? ["freegps"] : [],
        // Ordered as the app stores them: by GPS time, spoofed fixes last.
        records: rebuildLog([], records, []).byFilename.get(spec.name) ?? [],
    });
    candidate.fingerprint = "viofo-test";
    candidate.channel = spec.channel ?? "front";
    candidate.metadataReady = true;
    return candidate;
}

/** The time the clip's own clocks report, as a file name would carry it. */
export function reportedTime(candidate: VideoCandidate): Date {
    return new Date((candidate.gpsSpoof?.reportedStartUtc ?? candidate.startUtc) * 1000);
}
