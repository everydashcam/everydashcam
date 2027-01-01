// Groups video files into trips by time gap.
// Deterministic: input is an array of video metadata, output is an array of
// trips. The one input mutation is the session-drift pass (writes
// candidate.driftLeadSec, see channel-drift.ts) - it resets before measuring
// and derives only from the candidates, so regrouping is idempotent.

import { readLocalStorage, writeLocalStorage } from "./local-storage.js";
import { getClockCorrectionMin } from "./clock-correction-pref.js";
import { applyChannelDriftLead } from "./channel-drift.js";
import { detectEvents, type TripEvent } from "./events.js";
import { detectInferredSegments, type InferredSegment } from "./inferred-events.js";
import {
    accelMagnitude,
    dropTeleportOutliers,
    firstSyncedRecord,
    isValidGpsFix,
    lastSyncedRecord,
    totalDistanceKm,
} from "./parser.js";
import type { GpsRecord, Channel, RecordingMode, VendorFile, VideoWithRecordingCopies } from "./parsers/types.js";
import type { VideoCodec } from "./mediabunny.js";
import type { Mp4Rotation } from "./indexer.js";
import { createLogger } from "./log.js";
import { knownFileMtime } from "./file-mtime.js";
import {
    classifyFilenameIndependentCut,
    classifyFilenamePairStamp,
    classifyFilenameParkedIncident,
    classifyFilenameRecordingKey,
    classifyFilenameTime,
} from "./parsers/filename/index.js";
import { analyzeStaleGpsCandidates, type StaleGpsFix, usableCandidateRecords } from "./stale-gps.js";
import {
    type GpsSpoofMark,
    markGpsSpoofCandidates,
    placeGpsSpoofCandidates,
    realCreatedUtc,
    realEmbeddedStartUtcHint,
    withoutSpoofedRecords,
} from "./gps-spoof.js";
import { estimateTriggerNamedStartOffsets } from "./trigger-named-start.js";
import { normalizeTripTrackSegments, type TripGpsSource } from "./trip-track-segments.js";

const log = createLogger("trips");

/**
 * Source of startUtc for a specific file. Priority (most to least accurate):
 *   "embedded" - wall-clock of media-time 0 reported by the GPS extractor itself
 *             (e.g. RVMI tReV OLE-date). Authoritative when present: the
 *             primitive ties absolute UTC to media-time 0, no inference needed.
 *             Survives container quirks like fragment-of-original-MP4 where
 *             mvhd.creation_time refers to the parent file, not this clip.
 *   "mp4"   - mvhd.creation_time from container, corrected for camera TZ.
 *             Accurate to the second, reflects actual recording start (not the
 *             first GPS record which may arrive 5-10s later due to GPS fix delay).
 *             Falls back to "gps" if TZ cannot be estimated, or to "mp4 as-is"
 *             (risky - may be off by hours with local-as-UTC mvhd semantics).
 *   "gps"   - first GPS record for this MP4. Last-resort anchor for a file that
 *             HAS GPS: used only when no named claim (mvhd/filename) places the
 *             GPS window correctly. Less accurate by N seconds where N = GPS fix
 *             delay after recording start, which on a cold start reaches tens of
 *             seconds - hence the named claims are tried first.
 *   "name"  - time from filename (vendor-specific format), the camera's own clock
 *             (filename = t=0). For a camera without usable mvhd (70mai) this is
 *             the PRIMARY anchor: filename minus the run-measured precise clock
 *             offset (GPS only measured the offset). It outranks "gps" because it
 *             carries no per-file cold-start lag. The lone-clip fallback instead
 *             self-calibrates and is window-validated like mvhd.
 *   "mtime" - File.lastModified - durationSec. Last resort. mtime is a FS
 *             metadata field overwritten by any touch/cp/trim, so it cannot be
 *             trusted as absolute recording time. Shown as unreliable in the UI.
 */
export type StartSource = "embedded" | "gps" | "mp4" | "name" | "mtime";

// Classifier ids (from filename/index.ts) that recognised the filename.
// null means no classifier matched for that field.
export interface ClassifierMatches {
    time: string | null;
    channel: string | null;
    mode: string | null;
    sequence: string | null;
}

// Video candidate for grouping.
export interface VideoCandidate extends VideoWithRecordingCopies {
    // Stable camera key (see camera-fingerprint.ts). Used for trip-grouping
    // and per-fingerprint TZ heuristics. Replaces the old vendorId.
    fingerprint: string;
    // Extractor ids that produced GPS records for this file. Empty if the
    // file has no GPS (or has not been parsed yet). Surfaced in diagnostics;
    // the UI does not use it. Usually 1-2 entries (1 video-embedded + maybe
    // 1 sidecar).
    appliedExtractors: string[];
    // Which classifiers (by id from filename/index.ts) recognised the
    // filename. null means no classifier matched - the value came from a
    // default or fallback. Diagnostics-only; the UI does not use it.
    classifierMatches: ClassifierMatches;
    // Channel for multi-camera dashcam (front/rear/interior). null for single-
    // channel models and plugins without detectChannel.
    channel: Channel | null;
    // Whether `channel` was recognised from a trustworthy signal (mnemonic
    // letter under a vendor-specific pattern, spelled-out path, or single
    // channel) vs guessed from an index letter (CarCam A/B/C/D, Vantrue A/B/C).
    // false when channel is null. Drives whether the UI shows the semantic
    // label ("Rear camera") or a positional one ("Channel N"). See ChannelMatch.
    channelConfident: boolean;
    // Sequence number from filename - tiebreaker in groupTrips when startUtc
    // values are equal. null means stable sort by startUtc only.
    sequence: number | null;
    // Recording mode (Normal/Event/Parking/Manual). null if plugin doesn't know
    // or the format doesn't distinguish.
    recordingMode: RecordingMode | null;
    // Time-lapse recording (camera captured frames slower than playback, so the
    // clip is time-compressed and its clock does not track real elapsed time).
    // Derived from an explicit filename marker, or from a filename-family gate
    // plus corroborating container clock evidence; orthogonal to recordingMode.
    // Drives the sidebar time-lapse chip and the "clock is not real-time" marker.
    isTimelapse: boolean;
    // unix seconds (UTC) of recording start
    startUtc: number;
    // mp4 duration (from indexer.ts)
    durationSec: number;
    // Real-world (wall-clock) span the clip covers when it differs from the
    // video duration - i.e. for time-lapse clips (a 6.5 s LA clip covering 98
    // real seconds). null = realtime (wall span == durationSec). Derived from
    // per-file evidence in deriveWallDurationSec; drives the wall-scaled
    // timeline segments, gap math and unsynced-record spreading.
    wallDurationSec: number | null;
    // How many seconds this file's CONTENT is ahead of its nominal timestamps
    // (frame-count-cut muxers with schedule-derived names drift about a second
    // per hour - see channel-drift.ts). Consumers that fetch this channel's
    // content (export segment placement, slave-channel playback sync) shift the
    // file this much later on the content axis; the nominal axis itself -
    // startUtc, frame grouping, timeline, GPS - never moves. null = no
    // correction (single-channel, healthy camera, or an unmeasurable session).
    driftLeadSec: number | null;
    startSource: StartSource;
    // Camera-clock zone for DISPLAY: explicit choice or snapshot of the
    // per-fingerprint filenameTzSec estimate (see displayTzSec for the invariant
    // it feeds). null when neither a choice nor a filename/GPS pair is available.
    // Deliberately NOT mvhdTzSec-backed: honest-UTC-mvhd firmware yields 0
    // there and would flip the display from the viewer's zone to raw UTC.
    cameraTzSec: number | null;
    // Explicit zone of the camera's filename clock: positive means local time
    // is ahead of UTC. Null/absent keeps automatic inference. This preference
    // changes recording anchors and display, never the parser-owned GPS axis.
    cameraTimezoneOverrideSec?: number | null;
    // Per-file evidence that this file's GPS record clocks are the camera's
    // LOCAL wall time (zone baked in): the extractor's cold-start clock-jump
    // measurement (ParsedRecords.localClockOffsetHintSec). A parse-time
    // constant - never recomputed. Aggregated per fingerprint and applied to
    // the record axis by applyLocalClockCorrections; null = no evidence in
    // this file (most files - only a clip that catches the GPS fix mid-file
    // can measure the jump).
    localClockOffsetHintSec: number | null;
    // mvhd.creation_time as Date (interpreted as UTC directly). Stored in the
    // candidate so startUtc can be recalculated after camera TZ is refined
    // from the complete set of indexed recordings. Null when the filename
    // family declares the stamp is not a clock (containerClockUtc).
    createdUtc: Date | null;
    // GPS points for this MP4 (may be empty)
    records: GpsRecord[];
    // Recomputed from the loaded recording set; raw GPS stays available for
    // diagnosis, but cannot anchor clocks or contribute to the displayed track.
    hasStaleGps?: boolean;
    // Recomputed from the loaded recording set when a clip opens with a frozen
    // fix carried over from an earlier advancing clip before live GPS resumes.
    // Raw records stay intact; usableCandidateRecords withholds only the
    // carried-over embedded rows matching this fix.
    staleLeadingFix?: StaleGpsFix;
    // Set while the user's GPS spoofing repair is on and one of this file's
    // clocks is spoofed (gps-spoof.ts): the spoofed fixes stop counting and
    // startUtc may be an estimate placed next to a normal recording.
    gpsSpoof?: GpsSpoofMark;
    // A filename clock recovered without corroborating UTC from nearby footage.
    hasUncalibratedClock?: boolean;
    // startUtc reads the camera's own clock alone (file name, container stamp
    // or file time) with no GPS to calibrate it, so the time on screen is what
    // that clock showed. See StartAnchor.isCameraClockOnly.
    hasCameraClockOnly?: boolean;
    // codec of primary video track (from indexer). null if undetermined;
    // canPlay is then optimistically true.
    codec: VideoCodec | null;
    // FourCC sample-entry of the primary video track ('avc1' / 'hvc1' / 'hev1' /
    // 'av01' / 'vp09'), or null (TS / undetermined). Diagnostics-only (attach
    // log, feedback report). The full RFC 6381 string with profile/level lives
    // in videoCodecString.
    codecParam: string | null;
    // Full RFC 6381 codec string when derivable ("avc1.640028" / "hev1.2.4.L153",
    // from avcC/hvcC for MP4 / getCodecParameterString for TS and MKV). null
    // when undetermined. Feeds the config-aware canPlay check
    // (video-decode-support.ts) so HEVC Main10 / a too-high level the browser
    // cannot decode is caught; without a string the check stays optimistic.
    videoCodecString: string | null;
    // MP4 display-matrix rotation. Passed to export so the output MP4
    // opens in the correct orientation.
    rotation: Mp4Rotation;
    // Technical metadata for the sidebar's per-clip details panel (see
    // ui/file-details.ts). fps also drives frame stepping and re-encode timing;
    // null while metadata is pending or when no video track is measurable.
    width: number | null;
    height: number | null;
    fps: number | null;
    audio: { codec: string | null; channels: number; sampleRate: number } | null;
    // Whether the browser can decode this file's codec. Computed in batch
    // after ingest by checkCanPlay (VideoDecoder.isConfigSupported, memoized).
    // false means playFile shows an overlay instead of a black <video>.
    canPlay: boolean;
    // True if the file needs MSE remux before playback, i.e. native
    // <video>.src=URL.createObjectURL(File) produces a black screen. True for
    // HEVC files with sample entry hev1 (BlackVue ELITE 9 / Vantrue N2X) or
    // with invalid NAL arrays in hvcC (BlackVue ELITE 9 firmware padding).
    // Propagated from Mp4Index during ingest. Handled in playFrame:
    // true = per-file MSE via hevc-remux.ts; false = regular <video>.src.
    needsHevcRemux: boolean;
    // True if the container is MPEG-TS (.ts/.m2ts). MPEG-TS is not natively
    // decodable by <video> in Chromium/Firefox, so playback is forced through
    // PerFileMseBackend, which uses mediabunny to remux to fragmented MP4 on
    // the fly. Decision is by filename only (see video-formats.ts) - set in
    // ingest.ts when the VideoCandidate is built.
    isTransportStream: boolean;
    // True if the container is Matroska (.mkv). Like MPEG-TS, Matroska is not
    // natively decodable by <video>.src in any target browser, so playback is
    // forced through PerFileMseBackend (mediabunny remuxes to fragmented MP4).
    // Decision is by filename only - set when the VideoCandidate is built.
    isMatroska: boolean;
    // True if the audio track is IMA ADPCM (Mio/Navman MiVue), which no browser
    // decodes natively - the file would play with silent audio on the native
    // <video> path. Routes playback through PerFileMseBackend, which decodes the
    // ADPCM and re-encodes it to an MSE-playable codec on the fly while
    // stream-copying the video. Propagated from IndexedMp4 during ingest. See
    // requiresMseBackend.
    audioNeedsTranscode: boolean;
    // Absolute UTC of video frame 0, when the GPS extractor itself can tie it
    // (e.g. RVMI tReV baseline). null when unknown - deriveStartUtc then falls
    // back to mvhd/firstGps/etc. See ParsedRecords.videoStartUtcHint.
    embeddedStartUtcHint: number | null;
    // Duration counted by a log for a video that cannot state its own (a raw
    // HEVC stream has no timestamps; see VideoTimingHint). Wins over the
    // indexer's nominal value when metadata is applied. Absent for every
    // other recording.
    logDurationSec?: number;
    // False while byte-derived recording metadata is pending: durationSec is an
    // estimate and codec/container fields are placeholders. Undefined or true
    // means ready, preserving compatibility with cached candidates that predate
    // this explicit state. See needsRecordingMetadata.
    metadataReady?: boolean;
    // Terminal failure of the mandatory metadata read. The scheduler must not
    // retry it within the same ingest run; the closing commit removes it from the
    // playable trip list and reports the file as unreadable.
    metadataFailed?: boolean;
}

/**
 * Whether mandatory byte-derived metadata is still pending. Ready and terminally
 * failed candidates are both complete from the scheduler's perspective.
 */
export function needsRecordingMetadata(candidate: VideoCandidate): boolean {
    return candidate.metadataReady === false && candidate.metadataFailed !== true;
}

/** Whether any recording of the trip still waits for its mandatory metadata read. */
export function tripNeedsRecordingMetadata(trip: Trip): boolean {
    return tripAllCandidates(trip).some(needsRecordingMetadata);
}

/**
 * Frame - a set of synchronized files for one trip moment across channels
 * (front + rear + interior for three-channel models). Single-channel models
 * have exactly one channel ("front") per frame.
 *
 * Contract:
 *   - Before interval normalization, `startUtc` = canonical channel startUtc
 *     (front > rear > interior > side > any).
 *     This is the **real** wall-clock time of the canonical channel's first frame,
 *     not snapped. Multi-channel grouping into one frame uses a snap key inside
 *     groupTrips, but frame.startUtc itself stays real-time. Other channels'
 *     startUtc may differ by 0.x sec due to different startSource.
 *   - Before interval normalization, `durationSec` =
 *     max(channel.startUtc + channel.durationSec) - frame.startUtc.
 *     Frame spans as long as any channel is recording; end = end of the longest
 *     channel, duration measured from canonical startUtc.
 *   - 'front' is NOT required. If the front file is lost/corrupt, the frame may
 *     contain only rear and/or interior. Active channel is selected by priority
 *     front -> rear -> interior with fallback to any present channel.
 *   - Realtime channel timing differences use playback intervals. Their
 *     mediaOffsetSec maps interval-local time to each original file; candidates
 *     can belong to several intervals without changing their source timing.
 *     Sequential pairs retain all footage even when their wall clocks overlap.
 */
export interface TripFrame {
    startUtc: number;
    durationSec: number;
    // Real-world span the frame covers; == durationSec except for time-lapse
    // clips (VideoCandidate.wallDurationSec). Gap/overlap math and the
    // content<->wall projections use THIS; durationSec stays the footage
    // (video) length that the player/scrubber/export live on.
    wallDurationSec: number;
    channels: Partial<Record<Channel, VideoCandidate>>;
    mediaOffsetSec?: Partial<Record<Channel, number>>;
    /** Set on the tail intervals of a pair (markPairedTails): the pair's
     *  channels whose files ended at or before this interval's start while a
     *  sibling plays on, and the interval's offset from the pair's shared
     *  media origin. The trip records the fact; the viewer decides whether
     *  such a channel keeps its last frame on screen. */
    pairedTail?: PairedTail;
}

export interface PairedTail {
    /** Offset of the interval's start from the pair's media time zero. */
    pairOffsetSec: number;
    endedChannels: Partial<Record<Channel, VideoCandidate>>;
}

/** File-local position of a playback interval's first frame. */
export function frameMediaOffset(frame: TripFrame, channel: Channel): number {
    return frame.mediaOffsetSec?.[channel] ?? 0;
}

/**
 * One contiguous footage span on the content-time axis. A trip with N frames
 * has N segments laid back-to-back with NO gaps between them: pauses in the
 * recording are removed from the content axis and surfaced as TripGap dividers
 * instead. `contentStart` is the footage-second where the frame begins,
 * `wallStart` its real UTC - the pair is what wallToContentSec / contentToWallUtc
 * interpolate across.
 */
export interface ContentSegment {
    contentStart: number;
    contentEnd: number;
    wallStart: number;
    durationSec: number;
    // Wall-clock span of the segment: == durationSec for realtime footage,
    // larger for a time-lapse frame (its content second covers
    // wallDurationSec/durationSec real seconds). The projections interpolate
    // with that ratio so the clock/marker/chart track real time through a
    // sped-up clip.
    wallDurationSec: number;
    frameIndex: number;
}

/**
 * A recording pause between two frames, positioned on the content axis. The
 * divider sits at `contentPos` (= end of the preceding segment); `durationSec`
 * is the real wall-clock length of the pause (what "pause N min" shows).
 */
export interface TripGap {
    contentPos: number;
    wallStart: number;
    durationSec: number;
}

/** A stretch of a trip's content (footage) axis: `[startSec, endSec)`. */
export interface ContentSpan {
    startSec: number;
    endSec: number;
}

/**
 * Footage-time view of a trip. The content axis is the sum of frame durations
 * with pauses removed - this is the single coordinate system the player
 * scrubber, chart, export range and playhead all live on. Physical time
 * (GpsRecord.unixSeconds, frame.startUtc, GPSU stamps, filenames) stays
 * wall-clock UTC and is crossed only through the projection functions below
 * (wallToContentSec / contentToWallUtc / contentToFrame).
 *
 * PLAIN DATA on purpose: the timeline rides on Trip, and Trip is structured-
 * cloned across the transcode worker boundary (postMessage). Methods/closures
 * would throw DataCloneError, so the projectors are free functions taking the
 * timeline as their first argument rather than instance methods.
 */
export interface TripTimeline {
    // sum of frame durations, gaps removed - the content-axis length
    contentDurationSec: number;
    segments: ContentSegment[];
    gaps: TripGap[];
}

// A trip is a sequence of consecutive frames.
export interface Trip {
    frames: TripFrame[];
    // start of the first frame
    startUtc: number;
    // end of the last frame
    endUtc: number;
    // endUtc - startUtc (including possible micro-gaps between frames). This is
    // the WALL-CLOCK span; for the footage-time axis used by the UI and export
    // use `timeline.contentDurationSec`. Kept for the title/end-time display.
    durationSec: number;
    // Footage-time projection of the frames - the coordinate system shared by
    // player/chart/export-range. Rebuilt whenever frames change (finalizeTrip).
    timeline: TripTimeline;
    // sum of all file sizes across all channels, in bytes
    totalBytes: number;
    // total GPS distance in km (0 if no points)
    distanceKm: number;
    // concatenation of records from all files on all channels, sorted by
    // unixSeconds, deduped by (unixSeconds, lat, lon). Dedup is unnecessary
    // for 70mai (GPS only on front), but guards against duplicates if a future
    // vendor writes GPS on multiple channels simultaneously.
    records: GpsRecord[];
    // Presentation-time GPS calibration. Candidate.records and state.gpsLog
    // always keep the parser's original timestamps; this derived Trip view may
    // shift them so every consumer (map, chart, events and export) sees one
    // synchronized clock. Optional keeps cached/test Trip literals compatible.
    gpsOffsetSec?: number;
    // When true, the derived records view omits points outside actual footage
    // wall-clock spans. False preserves the historical full-route behavior.
    gpsTrimToVideo?: boolean;
    // auto-detected events (brakes, turns, stops)
    events: TripEvent[];
    // Inferred ranged signals (stop / brake / turn / accel) derived from
    // speed and bearing. Used by the chart strip to render colored bars under
    // the timeline. Empty when records.length < 2.
    inferredSegments: InferredSegment[];
    // True when the trip is a parking session: at least one frame is
    // parking-class (see frameTripClass). The mode-class split in groupTrips
    // guarantees a trip never mixes parking-class and driving-class frames,
    // so "any" equals "all class-defining". Drives the sidebar "P" badge.
    isParking: boolean;
    // Channels whose semantic mount is trusted across the whole trip - a
    // channel is here only if EVERY file on it was confidently classified.
    // Channels present in the trip but absent from this set are shown as
    // positional "Channel N" (their letter->mount mapping is a vendor
    // convention we can't verify). See VideoCandidate.channelConfident.
    confidentChannels: Set<Channel>;
    // Camera-clock zone for DISPLAY, lifted from the trip's candidates (one
    // fingerprint per trip - the grouping key - so any non-null value is THE
    // camera's). A trip that reads its camera's clock alone carries the viewer's
    // zone at its start instead, the zone that clock was read in. Null means
    // GPS time shown in the viewer's zone. Feed it to displayTzSec on the main
    // thread only: the user's clock correction is not available in workers.
    cameraTzSec: number | null;
    // First-frame preview of the first MP4 in the trip (JPEG dataURL).
    // Filled in background during ingest (see ui/trip-preview.ts) - does not
    // block ingest. Stays undefined if the decoder failed (corrupt codec / no
    // primary video track); sidebar shows the dark placeholder instead.
    previewDataUrl?: string;
}

/**
 * Standard channel priority for selecting the active channel. Matches the
 * "driver usually looks forward" expectation, with fallback in descending order.
 * If none of these channels are present in the frame, pick any available.
 */
export const CHANNEL_PRIORITY: readonly Channel[] = ["front", "rear", "interior", "side"];

/**
 * Active VideoCandidate in a frame for the requested channel. Falls back through
 * CHANNEL_PRIORITY if the requested channel is absent (e.g. user selected rear
 * but only front exists), then to any present channel. Returns null only for an
 * empty frame (should not happen in practice).
 */
export function pickFrameChannel(
    frame: TripFrame,
    preferred: Channel,
): { candidate: VideoCandidate; channel: Channel } | null {
    const exact = frame.channels[preferred];
    if (exact) return { candidate: exact, channel: preferred };
    for (const ch of CHANNEL_PRIORITY) {
        const c = frame.channels[ch];
        if (c) return { candidate: c, channel: ch };
    }
    const entries = Object.entries(frame.channels) as Array<[Channel, VideoCandidate]>;
    const first = entries[0];
    return first ? { candidate: first[1], channel: first[0] } : null;
}

/**
 * Orders a set of present channels: CHANNEL_PRIORITY first (front, rear,
 * interior, side), then any leftover channels in their original iteration
 * order. Shared by frameChannels and tripChannels so the ordering rule has one
 * definition.
 */
function orderChannels(present: Iterable<Channel>): Channel[] {
    const set = present instanceof Set ? present : new Set(present);
    const ordered: Channel[] = [];
    for (const ch of CHANNEL_PRIORITY) {
        if (set.has(ch)) ordered.push(ch);
    }
    for (const ch of set) {
        if (!ordered.includes(ch)) ordered.push(ch);
    }
    return ordered;
}

/**
 * Channels present in a frame in stable UI order (front, rear, interior).
 * Channels outside CHANNEL_PRIORITY (if ever added) appear at the end in
 * insertion order.
 */
export function frameChannels(frame: TripFrame): Channel[] {
    return orderChannels(Object.keys(frame.channels) as Channel[]);
}

/**
 * All channels present across all frames in a trip (union). Used for the
 * sidebar badge and the channel selector in the export modal.
 */
export function tripChannels(trip: Trip): Channel[] {
    const seen = new Set<Channel>();
    for (const frame of trip.frames) {
        for (const ch of Object.keys(frame.channels) as Channel[]) seen.add(ch);
    }
    return orderChannels(seen);
}

/**
 * All VideoCandidates in a trip, ordered by frame then by channel within each frame.
 * Replaces the old `trip.files` for code that needs to iterate all files
 * (aggregates, codec checks).
 */
export function tripAllCandidates(trip: Trip): VideoCandidate[] {
    return uniqueFrameCandidates(trip.frames);
}

function uniqueFrameCandidates(frames: readonly TripFrame[]): VideoCandidate[] {
    const seen = new Set<VideoCandidate>();
    const out: VideoCandidate[] = [];
    for (const frame of frames) {
        for (const ch of frameChannels(frame)) {
            const c = frame.channels[ch];
            if (c && !seen.has(c)) {
                seen.add(c);
                out.push(c);
            }
        }
    }
    return out;
}

/**
 * VideoCandidates for a specific channel in frame order. Used in playback
 * (sequential single-channel playback across frames) and in export
 * (mediabunny concatenation per channel). Frames without this channel are
 * skipped - playback and export both omit them.
 */
export function tripCandidatesByChannel(trip: Trip, channel: Channel): VideoCandidate[] {
    const seen = new Set<VideoCandidate>();
    const out: VideoCandidate[] = [];
    for (const frame of trip.frames) {
        const c = frame.channels[channel];
        if (c && !seen.has(c)) {
            seen.add(c);
            out.push(c);
        }
    }
    return out;
}

/**
 * If the gap between the end of the current file and the start of the next is
 * at most this value, the files belong to the same trip. Otherwise a new trip starts.
 *
 * 30 seconds covers: typical file close/open overhead on SD card (1-2s),
 * small mp4 duration / mtime inaccuracies, and hour-boundary crossings. Real
 * pauses between trips are much larger: the driver shuts off the engine, the
 * dashcam stops recording, and the next file only appears at the next power-on.
 */
const TRIP_GAP_THRESHOLD_SEC = 30;

// User-configurable override. localStorage["everydashcam:trips:gapSec"] can
// override the default; UI exposes presets (5min / 15min / 60min / off=Infinity).
// "off" stores Number.POSITIVE_INFINITY worth of seconds (we serialize as the
// literal string "off" to keep JSON-parseable).
const STORAGE_KEY_TRIP_GAP = "everydashcam:trips:gapSec";

/** Current gap threshold in seconds, or +Infinity for "never split into trips". */
export function getTripGapSec(): number {
    const raw = readLocalStorage(STORAGE_KEY_TRIP_GAP);
    if (raw === null) return TRIP_GAP_THRESHOLD_SEC;
    if (raw === "off") return Number.POSITIVE_INFINITY;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : TRIP_GAP_THRESHOLD_SEC;
}

/**
 * Persists the gap threshold. Accepts a finite positive number of seconds,
 * or `Number.POSITIVE_INFINITY` for "off" (never split into separate trips).
 * A 0-second threshold means "split on every gap" which is never useful, so
 * we clamp the minimum to 1 second.
 */
export function setTripGapSec(sec: number): void {
    writeLocalStorage(STORAGE_KEY_TRIP_GAP, Number.isFinite(sec) ? String(Math.max(1, Math.floor(sec))) : "off");
}

/**
 * Snap startUtc to a coarse grid for frame grouping. Synchronized channels
 * of a multi-channel dashcam start "simultaneously", but real startUtc values
 * can diverge:
 *  - 70mai-mc F/B: different startSource (F got GPS-first, B got mvhd+vendor-tz)
 *    diverge by 1-2s.
 *  - CARCAM 4CH A/B/C/D: channels resolving different sources (GPS-first vs
 *    filename-time) diverged by 1-2s before the fleet clock-offset anchor
 *    made them symmetric; D also runs an independent sequence counter. The
 *    tolerance stays: any camera where siblings resolve different sources
 *    can reproduce the same 1-2s skew.
 *
 * Snap grid = 30s with Math.round-half-up: the effective snap radius is 15s.
 * Two adjacent clips on the same channel collide only if their startUtc values
 * differ by less than 15s. Real dashcam clips (including parking mode) are
 * 20s+, so collisions don't happen in practice. The dup1/dup2 channel-conflict
 * fallback below still handles them safely if they ever do.
 */
const FRAME_TIMESTAMP_SNAP_SEC = 30;

/**
 * Default channel for files with null channel. Used when a plugin does not
 * return a channel (single-channel models like x800) - files go to "front"
 * as the most natural default.
 */
const DEFAULT_CHANNEL: Channel = "front";

/**
 * Wall-clock overlap (seconds) between two consecutive normal-mode clips of one
 * fingerprint that flips the trip-walk from "merge" to "split". One camera
 * cannot record two overlapping clips on a single channel, so a real overlap
 * means two distinct sessions whose timestamps collide - a clock reset, or two
 * physically identical cameras that hash to the same fingerprint (camera-key
 * strips the folder, so same-model units in different dumps are indistinguishable).
 *
 * Set above the few-second startUtc jitter between adjacent clips (a contiguous
 * run routinely derives startUtc from different sources per file - mvhd on one,
 * GPS-first on the next - and durationSec is rounded) and well below a real
 * collision, which overlaps by a full clip length (60s+). Only positive overlap
 * beyond this triggers a split; smaller overlaps stay one trip.
 */
export const OVERLAP_SPLIT_TOLERANCE_SEC = 15;

/**
 * Provisional clip duration used before the moov is read. groupTrips
 * splits trips on `gap = next.startUtc - (prev.startUtc + prev.durationSec)`, so
 * a missing duration makes the gap walk meaningless. We feed a synthetic
 * durationSec = the camera's own modal inter-clip spacing; contiguous segments
 * then give gap ~= 0 and a real engine-off pause still stands out. Replaced by
 * the true durationSec on metadata read, which triggers a regroup.
 */
const PROVISIONAL_DEFAULT_SEC = 60;
// Clamp band for the estimate. A too-small value only UNDERshoots (gap stays a
// small positive < threshold, clips stay merged - safe); a too-large value can
// OVERshoot into a spurious overlap-split. So the band is tight on the high end
// and the mode tie-break below leans small.
const PROVISIONAL_MIN_SEC = 1;
const PROVISIONAL_MAX_SEC = 600;

/**
 * Estimates a provisional clip duration per camera fingerprint from filename
 * start times alone, without reading file bytes.
 *
 * Per fingerprint: sort the candidates' startUtc, collapse clips recorded at the
 * same instant into one "moment" (multi-channel F+R+I share a startUtc within a
 * few tenths of a second - the SAME_MOMENT window is FRAME_TIMESTAMP_SNAP_SEC/2,
 * the exact "same moment" tolerance groupTrips' boundary-rescue uses), then take
 * the mode of the inter-moment deltas. Collapsing first is mandatory: without it
 * F+R+I inject 0-deltas whose mode is 0. We do NOT snap the delta itself to the
 * 30s grid - that would quantize a 100s segment into alternating 90/120 deltas
 * and the 120 overshoot would split a contiguous run. Engine-off pauses (delta >
 * MAX) are excluded so they do not define the segment length; ties break toward
 * the smaller delta because overshoot is the only dangerous direction.
 *
 * Returns fingerprint -> provisional durationSec (clamped to [MIN, MAX]). A
 * fingerprint with a single distinct moment has no delta and gets the default.
 */
interface ProvisionalTimingCandidate {
    fingerprint: string;
    startUtc: number;
    /** Optional classifier evidence. Supplying it lets the estimator tell two
     *  adjacent short clips on one camera apart from simultaneous cameras. */
    channel?: Channel | null;
    sequence?: number | null;
}

export function estimateProvisionalDurationByFingerprint(
    candidates: ReadonlyArray<ProvisionalTimingCandidate>,
): Map<string, number> {
    const startsByFingerprint = new Map<string, ProvisionalTimingCandidate[]>();
    for (const candidate of candidates) {
        let starts = startsByFingerprint.get(candidate.fingerprint);
        if (!starts) {
            starts = [];
            startsByFingerprint.set(candidate.fingerprint, starts);
        }
        starts.push(candidate);
    }

    const sameMomentSec = FRAME_TIMESTAMP_SNAP_SEC / 2;
    const result = new Map<string, number>();
    for (const [fingerprint, starts] of startsByFingerprint) {
        starts.sort((a, b) => a.startUtc - b.startUtc);
        // Distinct moments: a clip more than sameMomentSec after the previous
        // moment starts a new one. Within the window it is another channel of the
        // same instant (real adjacent single-channel clips are 60s+ apart).
        const moments: Array<{
            startUtc: number;
            channels: Set<Channel>;
            sequences: Set<number>;
            hasIdentity: boolean;
        }> = [];
        for (const candidate of starts) {
            const last = moments[moments.length - 1];
            const channel = candidate.channel ?? DEFAULT_CHANNEL;
            const hasIdentity = candidate.channel !== undefined || candidate.sequence !== undefined;
            const withinWindow = last !== undefined && candidate.startUtc - last.startUtc <= sameMomentSec;
            // Filename classifiers distinguish the ambiguous short-clip case:
            // another file on an already-occupied channel is the NEXT moment even
            // when it starts inside the broad cross-channel snap window. Distinct
            // channels (or an explicitly shared sequence) are simultaneous.
            const canJoinByIdentity =
                last !== undefined &&
                (candidate.sequence !== null &&
                candidate.sequence !== undefined &&
                last.sequences.has(candidate.sequence)
                    ? true
                    : !last.channels.has(channel));
            // Time-only callers collapse every candidate inside the snap window;
            // progressive ingest supplies classifier fields for finer grouping.
            const sameMoment = withinWindow && (canJoinByIdentity || (!hasIdentity && !last!.hasIdentity));
            if (!sameMoment) {
                moments.push({
                    startUtc: candidate.startUtc,
                    channels: new Set([channel]),
                    sequences:
                        candidate.sequence !== null && candidate.sequence !== undefined
                            ? new Set([candidate.sequence])
                            : new Set(),
                    hasIdentity,
                });
                continue;
            }
            last!.channels.add(channel);
            if (candidate.sequence !== null && candidate.sequence !== undefined) {
                last!.sequences.add(candidate.sequence);
            }
            last!.hasIdentity ||= hasIdentity;
        }
        // Mode of inter-moment deltas, rounded to whole seconds (collapses sub-
        // second timescale jitter). Sorted distinct moments are strictly
        // increasing, so deltas are positive - no negative-jitter poisoning.
        const deltaCounts = new Map<number, number>();
        for (let i = 1; i < moments.length; i++) {
            const delta = Math.round(moments[i]!.startUtc - moments[i - 1]!.startUtc);
            if (delta < PROVISIONAL_MIN_SEC || delta > PROVISIONAL_MAX_SEC) continue;
            deltaCounts.set(delta, (deltaCounts.get(delta) ?? 0) + 1);
        }
        let bestDelta = PROVISIONAL_DEFAULT_SEC;
        let bestCount = 0;
        for (const [delta, count] of deltaCounts) {
            if (count > bestCount || (count === bestCount && delta < bestDelta)) {
                bestDelta = delta;
                bestCount = count;
            }
        }
        result.set(fingerprint, Math.min(PROVISIONAL_MAX_SEC, Math.max(PROVISIONAL_MIN_SEC, bestDelta)));
    }
    return result;
}

/**
 * Groups candidates into trips. Two-pass algorithm:
 *
 *  1. Candidates are grouped into frames by key `(fingerprint, snappedStartUtc,
 *     sequence)`. One frame = one trip moment across channels. If a file would
 *     go into a frame where that channel is already taken, a new frame is created
 *     (guards against duplicates and anomalies).
 *  2. Frames are sorted by startUtc and split into trips at gaps larger than
 *     TRIP_GAP_THRESHOLD_SEC between frame end and next frame start, and at
 *     every driving<->parking mode-class transition (frameTripClass) - a
 *     parking time-lapse walls the engine-off pause with its wallDurationSec,
 *     so without the class split a whole day of drives and parking sessions
 *     glues into one trip.
 *
 * Sequence (counter from filename) is a tiebreaker and the mc-pairing key:
 * on 70mai-mc, synchronized F/B files share the same counter so they
 * deterministically land in the same frame. Single-channel models without
 * sequence degrade to timestamp-only key - each file gets its own frame.
 */
export function groupTrips(videos: VideoCandidate[], gapSec: number = getTripGapSec()): Trip[] {
    if (videos.length === 0) return [];

    // Stable sort by (startUtc, sequence) so equal keys are processed deterministically.
    const sorted = [...videos].sort((a, b) => {
        if (a.startUtc !== b.startUtc) return a.startUtc - b.startUtc;
        const aSeq = a.sequence ?? Number.POSITIVE_INFINITY;
        const bSeq = b.sequence ?? Number.POSITIVE_INFINITY;
        return aSeq - bSeq;
    });
    const collisionOwners = collisionFrameOwners(sorted);

    // Step 1: group into frames. Key = `${fingerprint}|t${snapped}`.
    // fingerprint is cross-channel (camera-key library strips channel letter
    // and channel folder from filename / path), so F+R+I of one physical
    // camera share a fingerprint and merge into one frame via the channel
    // logic below. Two distinct cameras dropped together get DIFFERENT
    // fingerprints and stay in separate frames even if their timestamps fall
    // inside the same 30s snap window.
    //
    // Sequence is NOT part of the key:
    //  - 70mai-mc F/B share the same sequence and fall into the same bucket via snap.
    //  - CARCAM 4CH A/B/C/D: D has an independent sequence counter
    //    (515 for D vs 527 for A), so only the timestamp snap groups them.
    //  - Single-channel (70mai x800): adjacent clips 60+ sec apart exceed
    //    the 30s snap boundary, so each file gets its own frame.
    const framesByKey = new Map<string, TripFrame>();
    // Families whose channels repeat one name stamp (classifyFilenamePairStamp)
    // tell a sibling channel from another recording that starts inside the same
    // snap window - a BlackVue event clip cut 10 s into a loop clip - which must
    // not play as one synchronized moment even when its channel slot is free.
    const pairStamps = new Map<VideoCandidate, string | null>();
    const pairStampOf = (candidate: VideoCandidate): string | null => {
        if (!pairStamps.has(candidate)) pairStamps.set(candidate, classifyFilenamePairStamp(candidate));
        return pairStamps.get(candidate)!;
    };
    const frameAccepts = (frame: TripFrame, video: VideoCandidate, channel: Channel): boolean => {
        if (frame.channels[channel]) return false;
        const stamp = pairStampOf(video);
        if (stamp === null) return true;
        return Object.values(frame.channels).every((other) => {
            const otherStamp = pairStampOf(other);
            return otherStamp === null || otherStamp === stamp;
        });
    };
    for (const video of sorted) {
        const channel: Channel = video.channel ?? DEFAULT_CHANNEL;
        const owner = collisionOwners.get(video) ?? candidateGroupingKey(video);
        // Snap is used ONLY as the grouping key for multi-channel frames:
        // F and B are recorded simultaneously but their startUtc may differ by 0.x sec
        // (different startSource: F used GPS-first, B used mvhd+TZ).
        // Snap to 30s tolerates this. For single-channel, the threshold is inactive:
        // adjacent clips are 60+ sec apart and won't collapse into the same key.
        const snapped = Math.round(video.startUtc / FRAME_TIMESTAMP_SNAP_SEC) * FRAME_TIMESTAMP_SNAP_SEC;
        let key = `${owner}|t${snapped}`;

        let existing = framesByKey.get(key);
        // Boundary rescue: simultaneous channels whose startUtc straddle the
        // middle of a snap interval round to ADJACENT buckets (1004.8 -> 990,
        // 1005.2 -> 1020 - a real 1-2 s inter-channel delta, see CARCAM note
        // above) and would silently split into two single-channel frames. When
        // the exact bucket is empty, probe the two neighbour buckets for a
        // same-fingerprint frame whose anchor is within half a snap interval -
        // the actual "same moment" tolerance the snap exists to express.
        // Single-channel clips are safe: the channel slot is already taken
        // and adjacent clips are 60+ s apart anyway (> SNAP/2).
        if (!existing) {
            for (const delta of [-FRAME_TIMESTAMP_SNAP_SEC, FRAME_TIMESTAMP_SNAP_SEC]) {
                const neighborKey = `${owner}|t${snapped + delta}`;
                const neighbor = framesByKey.get(neighborKey);
                if (
                    neighbor &&
                    frameAccepts(neighbor, video, channel) &&
                    Math.abs(video.startUtc - neighbor.startUtc) <= FRAME_TIMESTAMP_SNAP_SEC / 2
                ) {
                    key = neighborKey;
                    existing = neighbor;
                    break;
                }
            }
        }

        // If a frame exists for this key and the channel is taken, create a new
        // frame. This is an anomaly (two F files with the same timestamp+sequence)
        // but shouldn't be fatal.
        if (existing && !frameAccepts(existing, video, channel)) {
            let suffix = 1;
            let dup = framesByKey.get(`${key}|dup${suffix}`);
            while (dup && !frameAccepts(dup, video, channel)) {
                suffix++;
                dup = framesByKey.get(`${key}|dup${suffix}`);
            }
            key = `${key}|dup${suffix}`;
            existing = dup;
        }
        if (!existing) {
            existing = {
                // Temporarily use this channel's startUtc/durationSec; final values
                // are recalculated after grouping in finalizeFrameTiming - which picks
                // canonical (front-priority) startUtc and max-end across channels.
                // The snapped value is NOT used as frame.startUtc: snap to 30s grid
                // caused a bug where the chart was shifted 0..15s from the scrubber
                // because trip.startUtc (snapped) diverged from real GPS timestamps.
                startUtc: video.startUtc,
                durationSec: video.durationSec,
                wallDurationSec: video.wallDurationSec ?? video.durationSec,
                channels: {},
            };
            framesByKey.set(key, existing);
        }
        existing.channels[channel] = video;
    }
    // Recalculate canonical startUtc and durationSec from real channel values.
    for (const f of framesByKey.values()) {
        finalizeFrameTiming(f);
    }

    // Step 2: frames → trips. Partition by fingerprint FIRST, then split each
    // partition by gap/overlap. A trip is one physical camera's continuous run:
    // two cameras dropped together (different recorders, or different dumps of
    // one recorder) get different fingerprints and never share a trip, even when
    // their footage overlaps in wall-clock time. The bug this fixes was a single
    // global gap-walk that sorted ALL frames by time and glued frames of two
    // overlapping recorders into one interleaved trip. Channels of one camera
    // share a fingerprint (camera-key strips the channel marker), so F+R+I stay
    // together. Folder is deliberately NOT a grouping signal: channel and
    // recording mode live in the path (Normal/Front, RecentClips/...), so a
    // folder split would tear one trip apart along its own mode/channel subdirs.
    const framesByFingerprint = new Map<string, TripFrame[]>();
    for (const frame of framesByKey.values()) {
        // All candidates in a frame share a fingerprint (it is part of the frame
        // key), so any present channel answers for the whole frame.
        const canonical = frameCanonicalCandidate(frame);
        const fingerprint = canonical ? (collisionOwners.get(canonical) ?? candidateGroupingKey(canonical)) : "";
        let group = framesByFingerprint.get(fingerprint);
        if (!group) {
            group = [];
            framesByFingerprint.set(fingerprint, group);
        }
        group.push(frame);
    }

    const trips: Trip[] = [];
    for (const group of framesByFingerprint.values()) {
        group.sort((a, b) => a.startUtc - b.startUtc);
        // Session-drift pass BEFORE the trip split: a recording session may span
        // trip boundaries (driving<->parking class split), and the tail-pair
        // measurement needs the whole per-camera chain. See channel-drift.ts.
        applyChannelDriftLead(group);
        let current: TripFrame[] = [group[0]!];
        const lastNormalByChannel = new Map<Channel, VideoCandidate>();
        rememberNormalChannels(group[0]!, lastNormalByChannel);
        // Gap is measured from the furthest end reached by ANY frame in the
        // current trip, not just the last-appended frame. Frames are sorted by
        // startUtc, but a frame that starts later can END earlier: a short
        // event/parking copy (protected mid-loop) sorts after the 60s normal clip
        // it overlaps yet finishes before it. Measuring the gap from that shorter
        // frame's end would see a phantom pause and split a continuous trip.
        // Wall spans, not content durations: a time-lapse frame's video is a
        // few seconds but its recording covers minutes - gap math on the video
        // length would see a phantom pause right after every time-lapse clip.
        let maxEndUtc = group[0]!.startUtc + group[0]!.wallDurationSec;
        // Mode class of the trip being built - set by its first class-defining
        // frame (sticky event/manual/unknown frames leave it null until one
        // arrives).
        let currentClass = frameTripClass(group[0]!);
        for (let i = 1; i < group.length; i++) {
            const next = group[i]!;
            const gap = next.startUtc - maxEndUtc;
            // Three reasons to start a new trip within one camera:
            //  - a real pause (engine off): a positive gap over the threshold;
            //  - a wall-clock OVERLAP one camera cannot physically produce on a
            //    channel - overlapping clips mean two sessions with colliding
            //    timestamps (clock reset, or two identical cameras hashing to one
            //    fingerprint). Gated to normal↔normal (or unknown-mode) clips: an
            //    event/parking clip is often a protected COPY of a moment also in
            //    the normal loop, so it overlaps by design and must stay put;
            //  - a driving<->parking class transition: the parking time-lapse
            //    wall span covers the engine-off pause, so the gap test alone
            //    would glue every drive and parking session of the day into one
            //    endless trip. Only class-DEFINING frames split (frameTripClass
            //    != null on both sides): an event fired while parked stays in
            //    the parking session, one fired on the road stays in the drive.
            //
            // Channels may cut files independently. Only two files on the SAME
            // channel can establish a collision; another channel's long clip
            // must not split the short clips recorded alongside it.
            const overlapSplit = hasNormalChannelOverlap(next, lastNormalByChannel);
            const nextClass = frameTripClass(next);
            const classSplit = currentClass !== null && nextClass !== null && nextClass !== currentClass;
            if (gap > gapSec || overlapSplit || classSplit) {
                trips.push(finalizeTrip(normalizeChannelIntervals(current)));
                current = [next];
                lastNormalByChannel.clear();
                maxEndUtc = next.startUtc + next.wallDurationSec;
                currentClass = nextClass;
            } else {
                current.push(next);
                const nextEnd = next.startUtc + next.wallDurationSec;
                if (nextEnd > maxEndUtc) maxEndUtc = nextEnd;
                if (currentClass === null) currentClass = nextClass;
            }
            rememberNormalChannels(next, lastNormalByChannel);
        }
        trips.push(finalizeTrip(normalizeChannelIntervals(current)));
    }

    // Per-fingerprint walking emits trips grouped by camera; the sidebar and
    // player expect chronological order, so restore the global startUtc sort.
    trips.sort((a, b) => a.startUtc - b.startUtc);
    return trips;
}

// Channel priority for canonical startUtc. Front first - it is the master
// camera on dashcams, GPS typically comes from it, and users orient by front video.
// Side last - only present on 4-channel truck/fleet models, never the primary.
const CANONICAL_CHANNEL_PRIORITY: readonly Channel[] = ["front", "rear", "interior", "side"];

/**
 * Canonical candidate of a frame - the front-priority channel (front > rear >
 * interior > side), falling back to the first present channel. All channels of a
 * frame are the same camera at the same moment, so this one answers for the
 * whole frame: it drives frame.startUtc (finalizeFrameTiming), the frame
 * fingerprint and the frame recording mode (trip-grouping in groupTrips).
 * Returns null only for an empty frame (guard - should not happen).
 */
function frameCanonicalCandidate(frame: TripFrame): VideoCandidate | null {
    for (const ch of CANONICAL_CHANNEL_PRIORITY) {
        const c = frame.channels[ch];
        if (c) return c;
    }
    // Fallback - first declared channel (in case Channel union gains a value
    // not in the priority list).
    for (const c of Object.values(frame.channels)) {
        if (c) return c;
    }
    return null;
}

/**
 * Recording mode of a frame = its canonical (front-priority) candidate's mode.
 * The single notion of "the frame's mode" shared by the sidebar mode chip and
 * the chart's recording-mode bands, so the two never disagree on what a frame
 * is. null when the format does not distinguish mode or the frame is empty.
 */
export function frameRecordingMode(frame: TripFrame): RecordingMode | null {
    return frameCanonicalCandidate(frame)?.recordingMode ?? null;
}

/** Loop clips own a session's channel timeline. Protected copies and a drive
 *  time-lapse overlap the loop by design without creating a new session. */
function isLoopCandidate(candidate: VideoCandidate): boolean {
    const mode = candidate.recordingMode;
    return (mode === null || mode === "normal") && !isDriveTimelapse(candidate);
}

/**
 * A time-lapse its format files as the normal recording (Garmin Travelapse)
 * compresses a drive while the loop keeps recording it in real time. Parking
 * time-lapse families report the parking mode, or no mode at all.
 */
function isDriveTimelapse(candidate: VideoCandidate): boolean {
    return candidate.isTimelapse && candidate.recordingMode === "normal";
}

/**
 * Identity of one camera within the session: its fingerprint scoped by the
 * source it was loaded from. Two cards with the same layout share a
 * fingerprint, so every per-camera estimate (clock zone, run offsets,
 * time-lapse cadence, provisional spacing) must key by this, exactly like the
 * trip partition, or one card's clips calibrate the other's.
 */
export function candidateGroupingKey(candidate: Pick<VideoCandidate, "sourceKey" | "fingerprint">): string {
    return JSON.stringify([candidate.sourceKey ?? null, candidate.fingerprint]);
}

/** Colliding channel clocks need independent recording identity. Isolating
 *  their trip owner also prevents interval normalization from re-pairing them. */
function collisionFrameOwners(candidates: readonly VideoCandidate[]): Map<VideoCandidate, string> {
    const buckets = new Map<string, VideoCandidate[]>();
    const bucketKey = (candidate: VideoCandidate, delta = 0): string =>
        `${candidateGroupingKey(candidate)}|t${Math.round(candidate.startUtc / FRAME_TIMESTAMP_SNAP_SEC) + delta}`;
    for (const candidate of candidates) {
        const key = bucketKey(candidate);
        const bucket = buckets.get(key) ?? [];
        bucket.push(candidate);
        buckets.set(key, bucket);
    }
    const ambiguous = new Set<string>();
    const nameTimes = new Map<VideoCandidate, number>();
    for (const [key, bucket] of buckets) {
        const byChannel = new Map<Channel, VideoCandidate>();
        let firstNameTime = Number.POSITIVE_INFINITY;
        let lastNameTime = Number.NEGATIVE_INFINITY;
        for (const candidate of bucket) {
            if (!isLoopCandidate(candidate) || candidate.isTimelapse) continue;
            const recording = classifyFilenameRecordingKey(candidate);
            if (recording !== null) {
                const nameTime = classifyFilenameTime(candidate)?.getTime();
                if (nameTime !== undefined) {
                    nameTimes.set(candidate, nameTime);
                    firstNameTime = Math.min(firstNameTime, nameTime);
                    lastNameTime = Math.max(lastNameTime, nameTime);
                    if (lastNameTime - firstNameTime > FRAME_TIMESTAMP_SNAP_SEC * 1000) ambiguous.add(key);
                }
            }
            const channel = candidate.channel ?? DEFAULT_CHANNEL;
            const previous = byChannel.get(channel);
            if (
                previous &&
                Math.min(previous.startUtc + previous.durationSec, candidate.startUtc + candidate.durationSec) -
                    candidate.startUtc >
                    OVERLAP_SPLIT_TOLERANCE_SEC
            )
                ambiguous.add(key);
            byChannel.set(channel, candidate);
        }
    }
    // Boundary rescue can join adjacent buckets only within half a snap.
    // Walk backwards so the eligible suffix of the earlier bucket only grows.
    for (const [key, bucket] of buckets) {
        const previousKey = bucketKey(bucket[0]!, -1);
        const previous = buckets.get(previousKey);
        if (!previous || (ambiguous.has(key) && ambiguous.has(previousKey))) continue;
        let previousIndex = previous.length - 1;
        let firstNameTime = Number.POSITIVE_INFINITY;
        let lastNameTime = Number.NEGATIVE_INFINITY;
        for (let i = bucket.length - 1; i >= 0; i--) {
            const candidate = bucket[i]!;
            const nameTime = nameTimes.get(candidate);
            if (nameTime === undefined) continue;
            while (
                previousIndex >= 0 &&
                candidate.startUtc - previous[previousIndex]!.startUtc <= FRAME_TIMESTAMP_SNAP_SEC / 2
            ) {
                const previousNameTime = nameTimes.get(previous[previousIndex--]!);
                if (previousNameTime === undefined) continue;
                firstNameTime = Math.min(firstNameTime, previousNameTime);
                lastNameTime = Math.max(lastNameTime, previousNameTime);
            }
            if (
                nameTime - firstNameTime > FRAME_TIMESTAMP_SNAP_SEC * 1000 ||
                lastNameTime - nameTime > FRAME_TIMESTAMP_SNAP_SEC * 1000
            ) {
                ambiguous.add(key);
                ambiguous.add(previousKey);
                break;
            }
        }
    }
    const duplicates = new Set<string>();
    const occupied = new Set<string>();
    for (const candidate of candidates) {
        const recording = classifyFilenameRecordingKey(candidate);
        if (recording === null) continue;
        const key = JSON.stringify([candidateGroupingKey(candidate), recording]);
        const slot = JSON.stringify([key, candidate.channel]);
        if (occupied.has(slot)) duplicates.add(key);
        occupied.add(slot);
    }
    const owners = new Map<VideoCandidate, string>();
    for (const candidate of candidates) {
        // Include neighbouring buckets so boundary rescue cannot bypass the guard.
        if (![0, -1, 1].some((delta) => ambiguous.has(bucketKey(candidate, delta)))) continue;
        const recording = classifyFilenameRecordingKey(candidate);
        const isDuplicate = duplicates.has(JSON.stringify([candidateGroupingKey(candidate), recording]));
        const identity = recording === null || isDuplicate ? ["unpaired", owners.size] : ["recording", recording];
        owners.set(candidate, JSON.stringify([candidateGroupingKey(candidate), identity]));
    }
    return owners;
}

function rememberNormalChannels(frame: TripFrame, latest: Map<Channel, VideoCandidate>): void {
    for (const channel of frameChannels(frame)) {
        const candidate = frame.channels[channel]!;
        if (isLoopCandidate(candidate)) latest.set(channel, candidate);
    }
}

function hasNormalChannelOverlap(frame: TripFrame, latest: ReadonlyMap<Channel, VideoCandidate>): boolean {
    return frameChannels(frame).some((channel) => {
        const candidate = frame.channels[channel]!;
        const previous = latest.get(channel);
        if (!previous || !isLoopCandidate(candidate)) return false;
        const end = candidate.startUtc + (candidate.wallDurationSec ?? candidate.durationSec);
        const previousEnd = previous.startUtc + (previous.wallDurationSec ?? previous.durationSec);
        return (
            Math.min(end, previousEnd) - Math.max(candidate.startUtc, previous.startUtc) > OVERLAP_SPLIT_TOLERANCE_SEC
        );
    });
}

/** Realtime channels share playable intervals while files retain ownership of
 *  their bytes and GPS. Paired channels play from the same media origin despite
 *  clock-anchor jitter; independent cuts retain their measured wall offsets.
 *  Only loop clips own the channel timeline: event, manual and parking frames
 *  overlap it by design (protected copies) or replace a loop segment, so they
 *  keep their own frames and the loop frames around them are normalized alone. */
function normalizeChannelIntervals(frames: TripFrame[]): TripFrame[] {
    const isLoopFrame = (frame: TripFrame): boolean =>
        frameChannels(frame).every((channel) => isLoopCandidate(frame.channels[channel]!));
    if (frames.every(isLoopFrame)) return normalizeLoopIntervals(frames);
    const others = frames.filter((frame) => !isLoopFrame(frame));
    // Stable: at an equal start the loop interval stays ahead of the event,
    // as the trip walk ordered them.
    return [...normalizeLoopIntervals(frames.filter(isLoopFrame)), ...others].sort((a, b) => a.startUtc - b.startUtc);
}

function normalizeLoopIntervals(frames: TripFrame[]): TripFrame[] {
    let furthestEnd = Number.NEGATIVE_INFINITY;
    let hasOverlappingCuts = false;
    let hasPairedTimingSkew = false;
    for (const frame of frames) {
        if (furthestEnd - frame.startUtc > OVERLAP_SPLIT_TOLERANCE_SEC) hasOverlappingCuts = true;
        furthestEnd = Math.max(furthestEnd, frame.startUtc + frame.wallDurationSec);
        const ends = Object.values(frame.channels).map((candidate) => candidate.startUtc + candidate.durationSec);
        if (Math.max(...ends) - Math.min(...ends) > OVERLAP_SPLIT_TOLERANCE_SEC) hasOverlappingCuts = true;
        const canonical = frameCanonicalCandidate(frame);
        if (
            canonical &&
            Object.values(frame.channels).some(
                (candidate) =>
                    Math.abs(candidate.startUtc - canonical.startUtc) > 1e-6 ||
                    Math.abs(candidate.durationSec - canonical.durationSec) > 1e-6,
            )
        )
            hasPairedTimingSkew = true;
    }
    if (!hasOverlappingCuts && !hasPairedTimingSkew) return frames;
    const candidates = uniqueFrameCandidates(frames);
    if (
        candidates.some(
            (candidate) =>
                candidate.isTimelapse ||
                (candidate.driftLeadSec ?? 0) !== 0 ||
                candidate.metadataReady === false ||
                !Number.isFinite(candidate.startUtc) ||
                !Number.isFinite(candidate.durationSec) ||
                candidate.durationSec <= 0 ||
                (candidate.wallDurationSec !== null && candidate.wallDurationSec !== candidate.durationSec),
        )
    )
        return frames;

    // A channel its filename family declares independently cut starts at its
    // own real moment: an offset below the jitter tolerance is still footage.
    const independentCuts = new Set(candidates.filter((candidate) => classifyFilenameIndependentCut(candidate)));
    const hasIndependentCut = independentCuts.size > 0;
    // Small overlaps between sequential pairs are clock noise, not evidence
    // that their footage is duplicated. Split each pair independently so the
    // next pair cannot hide the preceding files' playable tails.
    if (!hasOverlappingCuts && !hasIndependentCut) return markPairedTails(frames.flatMap(splitPairedFrameIntervals));

    const durationsByChannel = new Map<Channel, { min: number; max: number }>();
    for (const candidate of candidates) {
        const channel = candidate.channel ?? DEFAULT_CHANNEL;
        const range = durationsByChannel.get(channel);
        durationsByChannel.set(channel, {
            min: Math.min(range?.min ?? candidate.durationSec, candidate.durationSec),
            max: Math.max(range?.max ?? candidate.durationSec, candidate.durationSec),
        });
    }
    const durationRanges = [...durationsByChannel.values()];
    const hasUnequalCuts = durationRanges.some((range, i) =>
        durationRanges
            .slice(i + 1)
            .some((other) => Math.max(range.max - other.min, other.max - range.min) > OVERLAP_SPLIT_TOLERANCE_SEC),
    );
    // Equal-length channels with no aligned pair may have conflicting clocks.
    // Do not turn that recognition failure into apparently synchronized video.
    // A declared independent cut explains the missing pair instead.
    if (!hasIndependentCut && !hasUnequalCuts && !frames.some((frame) => frameChannels(frame).length > 1))
        return frames;

    // A declaration names the independent channels, so the rest of a frame was
    // cut together and keeps one media origin, as in splitPairedFrameIntervals;
    // otherwise adding an interior camera would turn the pair's clock jitter
    // into a playback offset. Without a declaration jitter cannot be told from
    // a real offset, so every file keeps its measured start.
    const pairOriginUtc = new Map<VideoCandidate, number>();
    if (hasIndependentCut) {
        for (const frame of frames) {
            const paired = frameChannels(frame)
                .map((channel) => frame.channels[channel]!)
                .filter((candidate) => !independentCuts.has(candidate));
            for (const candidate of paired) pairOriginUtc.set(candidate, paired[0]!.startUtc);
        }
    }
    const mediaOriginUtc = (candidate: VideoCandidate): number => pairOriginUtc.get(candidate) ?? candidate.startUtc;

    interface Boundary {
        starts: VideoCandidate[];
        ends: VideoCandidate[];
    }
    const boundaries = new Map<number, Boundary>();
    const channels = new Set<Channel>();
    for (const candidate of candidates) {
        channels.add(candidate.channel ?? DEFAULT_CHANNEL);
        const originUtc = mediaOriginUtc(candidate);
        for (const [time, kind] of [
            [originUtc, "starts"],
            [originUtc + candidate.durationSec, "ends"],
        ] as const) {
            let boundary = boundaries.get(time);
            if (!boundary) {
                boundary = { starts: [], ends: [] };
                boundaries.set(time, boundary);
            }
            boundary[kind].push(candidate);
        }
    }
    if (channels.size < 2) return frames;
    const times = [...boundaries.keys()].sort((a, b) => a - b);
    const active = new Map<Channel, Set<VideoCandidate>>();
    const used = new Set<VideoCandidate>();
    const intervals: TripFrame[] = [];
    for (let i = 0; i < times.length - 1; i++) {
        const startUtc = times[i]!;
        const boundary = boundaries.get(startUtc)!;
        for (const candidate of boundary.ends) active.get(candidate.channel ?? DEFAULT_CHANNEL)?.delete(candidate);
        for (const candidate of boundary.starts) {
            const channel = candidate.channel ?? DEFAULT_CHANNEL;
            let running = active.get(channel);
            if (!running) {
                running = new Set();
                active.set(channel, running);
            }
            running.add(candidate);
        }
        const durationSec = times[i + 1]! - startUtc;
        const interval: TripFrame = {
            startUtc,
            durationSec,
            wallDurationSec: durationSec,
            channels: {},
            mediaOffsetSec: {},
        };
        for (const [channel, running] of active) {
            // A small same-channel clock overlap uses the newer file until it
            // ends; keeping the older file active preserves its remaining tail.
            let candidate: VideoCandidate | undefined;
            for (const current of running) candidate = current;
            if (!candidate) continue;
            used.add(candidate);
            interval.channels[channel] = candidate;
            interval.mediaOffsetSec![channel] = startUtc - mediaOriginUtc(candidate);
        }
        if (Object.keys(interval.channels).length === 0) continue;
        const previous = intervals.at(-1);
        if (
            previous &&
            previous.startUtc + previous.durationSec === startUtc &&
            [...channels].every((channel) => previous.channels[channel] === interval.channels[channel])
        ) {
            previous.durationSec += durationSec;
            previous.wallDurationSec += durationSec;
        } else intervals.push(interval);
    }
    // A fully hidden duplicate still needs its own playback surface.
    return used.size === candidates.length ? markPairedTails(intervals) : frames;
}

// Paired files share a media origin, and the splitters cut intervals at file
// ends with the same arithmetic, so only float noise separates a file's end
// from the start of the interval after it.
const PAIRED_TAIL_JOIN_TOLERANCE_SEC = 0.001;

/**
 * Records on each interval the paired channels that already ended before it
 * (TripFrame.pairedTail) and returns the same array. A channel ended into the
 * interval when its file ends exactly where the interval starts while a
 * sibling from the same media origin plays on into it; later intervals carry
 * it as long as that pair keeps playing. Runs over the finished intervals of
 * either splitter, so a paired tail reads the same whether or not the trip
 * also has independently cut cameras. A recording gap or an independent cut
 * records nothing.
 */
function markPairedTails(intervals: TripFrame[]): TripFrame[] {
    const isSameTime = (a: number, b: number): boolean => Math.abs(a - b) <= PAIRED_TAIL_JOIN_TOLERANCE_SEC;
    const originUtc = (frame: TripFrame, channel: Channel): number => frame.startUtc - frameMediaOffset(frame, channel);
    for (let i = 1; i < intervals.length; i++) {
        const previous = intervals[i - 1]!;
        const current = intervals[i]!;
        if (!isSameTime(previous.startUtc + previous.durationSec, current.startUtc)) continue;
        // Whether a file from the pair at `pairOriginUtc` plays on from the
        // previous interval into this one.
        const playsOn = (pairOriginUtc: number): boolean =>
            frameChannels(current).some(
                (sibling) =>
                    previous.channels[sibling] === current.channels[sibling] &&
                    isSameTime(originUtc(previous, sibling), pairOriginUtc),
            );
        const endedChannels: Partial<Record<Channel, VideoCandidate>> = {};
        let pairOriginUtc: number | null = null;
        for (const channel of frameChannels(previous)) {
            if (current.channels[channel]) continue;
            const candidate = previous.channels[channel]!;
            const origin = originUtc(previous, channel);
            if (!isSameTime(origin + candidate.durationSec, current.startUtc) || !playsOn(origin)) continue;
            endedChannels[channel] = candidate;
            pairOriginUtc = origin;
        }
        const earlier = previous.pairedTail;
        if (earlier) {
            const earlierOriginUtc = previous.startUtc - earlier.pairOffsetSec;
            const isSamePair = pairOriginUtc === null || isSameTime(pairOriginUtc, earlierOriginUtc);
            if (isSamePair && playsOn(earlierOriginUtc)) {
                for (const [channel, candidate] of Object.entries(earlier.endedChannels) as [
                    Channel,
                    VideoCandidate,
                ][]) {
                    if (!current.channels[channel]) endedChannels[channel] ??= candidate;
                }
                pairOriginUtc = earlierOriginUtc;
            }
        }
        if (pairOriginUtc !== null) {
            current.pairedTail = { pairOffsetSec: current.startUtc - pairOriginUtc, endedChannels };
        }
    }
    return intervals;
}

/** Paired channels share media time zero; each file end changes which channels
 *  remain playable without shifting the next pair on the footage axis. */
function splitPairedFrameIntervals(frame: TripFrame): TripFrame[] {
    const channels = frameChannels(frame);
    if (channels.length < 2) return [frame];
    const ends = [...new Set(channels.map((channel) => frame.channels[channel]!.durationSec))].sort((a, b) => a - b);
    const intervals: TripFrame[] = [];
    let offsetSec = 0;
    for (const endSec of ends) {
        const durationSec = endSec - offsetSec;
        const interval: TripFrame = {
            startUtc: frame.startUtc + offsetSec,
            durationSec,
            wallDurationSec: durationSec,
            channels: {},
            mediaOffsetSec: {},
        };
        for (const channel of channels) {
            const candidate = frame.channels[channel]!;
            if (candidate.durationSec <= offsetSec) continue;
            interval.channels[channel] = candidate;
            interval.mediaOffsetSec![channel] = offsetSec;
        }
        intervals.push(interval);
        offsetSec = endSec;
    }
    return intervals;
}

/**
 * Mode class of a frame for the driving<->parking trip split in groupTrips.
 * "parking" = the background parked loop (parking mode, or a time-lapse whose
 * format reports no driving mode), or an incident the filename names as
 * recorded while parked (classifyFilenameParkedIncident: BlackVue I, 70mai PA).
 * Such an incident opens the parking session even when no parked loop clip
 * comes before it, or none was recorded at all. "driving" = the normal loop.
 * null = the frame does not DEFINE a class and sticks to the surrounding trip:
 * other event/manual clips mark an incident, not a loop. A drive time-lapse
 * runs alongside the loop that defines the class. A camera that reports no
 * mode at all yields null everywhere, so its grouping is untouched.
 */
function frameTripClass(frame: TripFrame): "driving" | "parking" | null {
    const c = frameCanonicalCandidate(frame);
    if (!c) return null;
    if (isDriveTimelapse(c)) return null;
    if (c.recordingMode === "parking" || c.isTimelapse || classifyFilenameParkedIncident(c)) return "parking";
    if (c.recordingMode === "normal") return "driving";
    return null;
}

/**
 * Recalculates frame.startUtc, frame.durationSec and frame.wallDurationSec
 * from real channel values.
 * frame.startUtc = startUtc of the first present channel by priority.
 * frame.durationSec = max(channel.startUtc + channel.durationSec) - frame.startUtc.
 * frame.wallDurationSec = same max over the channels' WALL spans
 * (candidate.wallDurationSec ?? durationSec) - differs only on time-lapse frames.
 * Playback intervals are rebuilt by groupTrips; their bounds must not expand
 * back to the complete reused files during an incremental metadata refresh.
 */
export function finalizeFrameTiming(frame: TripFrame): void {
    if (frame.mediaOffsetSec) return;
    const canonical = frameCanonicalCandidate(frame);
    if (!canonical) return; // empty frame - should not happen, guard

    let endUtc = canonical.startUtc + canonical.durationSec;
    let wallEndUtc = canonical.startUtc + (canonical.wallDurationSec ?? canonical.durationSec);
    for (const c of Object.values(frame.channels)) {
        if (!c) continue;
        const e = c.startUtc + c.durationSec;
        if (e > endUtc) endUtc = e;
        const w = c.startUtc + (c.wallDurationSec ?? c.durationSec);
        if (w > wallEndUtc) wallEndUtc = w;
    }
    frame.startUtc = canonical.startUtc;
    frame.durationSec = endUtc - canonical.startUtc;
    frame.wallDurationSec = wallEndUtc - canonical.startUtc;
}

/**
 * Minimum inter-frame gap (seconds) that becomes a visible pause divider.
 * Below this the gap is not a recording the driver paused but measurement noise
 * in the per-file start: adjacent files can derive startUtc from different
 * sources (mvhd on one, GPS-first-record on the next) and durationSec is rounded,
 * so a contiguous run routinely shows a few seconds of drift at each join. A real
 * stop/park pause is on the order of a minute or more, so we coalesce anything
 * below this silently - the content axis stays the concatenated footage with no
 * spurious dividers. (The collapsed-but-undrawn seconds are still removed from
 * the axis; only the divider marker is suppressed.)
 */
const GAP_DIVIDER_MIN_SEC = 60;

/**
 * Builds the footage-time projection for a frame sequence (already sorted by
 * startUtc). Segments are laid back-to-back on the content axis; inter-frame
 * pauses >= GAP_DIVIDER_MIN_SEC become dividers. Pure - no Trip dependency, so
 * it can be unit-tested on raw frames.
 *
 * See wallToContentSec and wallToContentSecIfCovered for projection contracts.
 */
export function buildTripTimeline(frames: readonly TripFrame[]): TripTimeline {
    const segments: ContentSegment[] = [];
    const gaps: TripGap[] = [];
    let cursor = 0;
    for (let i = 0; i < frames.length; i++) {
        const frame = frames[i]!;
        const dur = Math.max(0, frame.durationSec);
        // Wall span is never below the content length (deriveWallDurationSec
        // only ever stretches); clamp defensively so a corrupt frame cannot
        // produce a time-reversing projection.
        const wallDur = Math.max(dur, frame.wallDurationSec);
        const contentStart = cursor;
        const contentEnd = contentStart + dur;
        segments.push({
            contentStart,
            contentEnd,
            wallStart: frame.startUtc,
            durationSec: dur,
            wallDurationSec: wallDur,
            frameIndex: i,
        });
        if (i > 0) {
            const prev = segments[i - 1]!;
            const prevWallEnd = prev.wallStart + prev.wallDurationSec;
            const gapDur = frame.startUtc - prevWallEnd;
            if (gapDur >= GAP_DIVIDER_MIN_SEC) {
                gaps.push({
                    contentPos: contentStart, // == previous segment contentEnd
                    wallStart: prevWallEnd,
                    durationSec: gapDur,
                });
            }
        }
        cursor = contentEnd;
    }
    return { contentDurationSec: cursor, segments, gaps };
}

/** Segment whose footage window contains contentSec (clamped to [0, end]). */
function segmentForContent(timeline: TripTimeline, contentSec: number): ContentSegment | null {
    const { segments, contentDurationSec } = timeline;
    if (segments.length === 0) return null;
    const clamped = Math.max(0, Math.min(contentDurationSec, contentSec));
    for (const seg of segments) {
        if (clamped < seg.contentEnd) return seg;
    }
    return segments[segments.length - 1]!; // clamped === contentDurationSec
}

/**
 * Projects a wall-clock instant onto the footage axis. A record inside a pause
 * clamps to the preceding divider; before the first / after the last frame
 * clamps to 0 / contentDurationSec. Monotonic non-decreasing in unixSeconds.
 */
export function wallToContentSec(timeline: TripTimeline, unixSeconds: number): number {
    const { segments, contentDurationSec } = timeline;
    if (segments.length === 0) return 0;
    if (unixSeconds <= segments[0]!.wallStart) return 0;
    for (const seg of segments) {
        const wallEnd = seg.wallStart + seg.wallDurationSec;
        if (unixSeconds < wallEnd) {
            // inside this segment, or in the pause before it (clamp to divider)
            if (unixSeconds >= seg.wallStart) {
                return projectWallWithinSegment(seg, unixSeconds);
            }
            return seg.contentStart;
        }
    }
    return contentDurationSec;
}

/** Projects only instants covered by footage. Segment starts are inclusive
 *  and ends exclusive; overlaps use the earliest containing segment,
 *  as in wallToContentSec. */
export function wallToContentSecIfCovered(timeline: TripTimeline, unixSeconds: number): number | null {
    for (const seg of timeline.segments) {
        if (unixSeconds < seg.wallStart) return null;
        if (seg.durationSec > 0 && unixSeconds < seg.wallStart + seg.wallDurationSec) {
            return projectWallWithinSegment(seg, unixSeconds);
        }
    }
    return null;
}

function projectWallWithinSegment(seg: ContentSegment, unixSeconds: number): number {
    // A time-lapse content second covers several wall seconds.
    const scale = seg.wallDurationSec > 0 ? seg.durationSec / seg.wallDurationSec : 0;
    return seg.contentStart + (unixSeconds - seg.wallStart) * scale;
}

/** Footage second -> absolute UTC of that moment (skips paused time; runs at
 *  the frame's time-lapse rate through a sped-up clip). */
export function contentToWallUtc(timeline: TripTimeline, contentSec: number): number {
    const seg = segmentForContent(timeline, contentSec);
    if (!seg) return 0;
    const clamped = Math.max(0, Math.min(timeline.contentDurationSec, contentSec));
    const scale = seg.durationSec > 0 ? seg.wallDurationSec / seg.durationSec : 1;
    return seg.wallStart + (clamped - seg.contentStart) * scale;
}

/**
 * Footage second -> frame index + offset within that frame's video. The caller
 * resolves the TripFrame via trip.frames[index] (the timeline is plain data and
 * does not carry frame references, so it can cross a worker boundary).
 * Clamps a past-the-end value to the last frame's end.
 */
export function contentToFrame(timeline: TripTimeline, contentSec: number): { index: number; offsetInFrame: number } {
    const seg = segmentForContent(timeline, contentSec);
    if (!seg) return { index: 0, offsetInFrame: 0 };
    const clamped = Math.max(0, Math.min(timeline.contentDurationSec, contentSec));
    return { index: seg.frameIndex, offsetInFrame: Math.max(0, clamped - seg.contentStart) };
}

/**
 * Turns a frame array into a Trip with aggregates. Exported for incremental
 * refreshes where records, timing or events changed but membership did not.
 */
export { finalizeTrip as finalizeTripFromFrames };

function finalizeTrip(frames: TripFrame[]): Trip {
    const first = frames[0]!;
    const last = frames[frames.length - 1]!;

    const { records, mergedCount } = collectRawTripRecords(frames);
    if (records.length !== mergedCount) {
        log.debug("teleport outliers dropped from trip", {
            dropped: mergedCount - records.length,
            kept: records.length,
        });
    }

    const totalBytes = uniqueFrameCandidates(frames).reduce((sum, candidate) => sum + candidate.file.size, 0);
    const distanceKm = totalDistanceKm(records);

    const startUtc = first.startUtc;
    // Wall spans (not content durations), and a max over ALL frames: a
    // time-lapse frame covers far more real time than its video length, and
    // an earlier long frame can end after the last-starting one.
    let endUtc = last.startUtc + last.wallDurationSec;
    for (const frame of frames) {
        const frameEnd = frame.startUtc + frame.wallDurationSec;
        if (frameEnd > endUtc) endUtc = frameEnd;
    }
    const timeline = buildTripTimeline(frames);

    // A channel is trusted only if every file on it was confidently classified.
    // One guessed file demotes the whole channel to a positional label, so the
    // UI never mixes "Rear camera" and "Camera 2" for the same mount.
    const confidentChannels = new Set<Channel>();
    const guessedChannels = new Set<Channel>();
    for (const frame of frames) {
        for (const [ch, c] of Object.entries(frame.channels) as Array<[Channel, VideoCandidate]>) {
            if (c.channelConfident) confidentChannels.add(ch);
            else guessedChannels.add(ch);
        }
    }
    for (const ch of guessedChannels) confidentChannels.delete(ch);

    // The mode-class split keeps parking-class and driving-class frames in
    // separate trips, so one parking-class frame marks the whole trip.
    const isParking = frames.some((f) => frameTripClass(f) === "parking");

    // One fingerprint per trip (the grouping key), so the first non-null
    // estimate is the camera's - no cross-camera disagreement to arbitrate.
    let cameraTzSec: number | null = null;
    let hasCameraClockOnly = true;
    outer: for (const frame of frames) {
        for (const ch of frameChannels(frame)) {
            const c = frame.channels[ch];
            if (!c) continue;
            if (c.cameraTzSec !== null) {
                cameraTzSec = c.cameraTzSec;
                break outer;
            }
            hasCameraClockOnly &&= c.hasCameraClockOnly === true;
        }
    }
    // No zone estimate, and every file reads the camera's clock alone: the trip
    // shows that clock as read in the viewer's zone. Pinning the zone makes it
    // a camera clock for displayTzSec, so the user's correction moves it. One
    // offset per trip: a trip across the viewer's own clock change keeps the
    // offset of its start.
    if (cameraTzSec === null && hasCameraClockOnly) cameraTzSec = viewerTzSec(startUtc);

    return {
        isParking,
        frames,
        startUtc,
        endUtc,
        durationSec: endUtc - startUtc,
        timeline,
        totalBytes,
        distanceKm,
        records,
        // Event/inferred positions are chart x-coordinates, so they must live on
        // the footage axis like everything else the chart draws. Detection runs
        // on wall-clock (its duration thresholds need real seconds), then the
        // emitted positions are projected onto the content axis.
        events: projectEventsOntoTimeline(detectEvents(records, startUtc), timeline),
        inferredSegments: projectInferredOntoTimeline(detectInferredSegments(records, startUtc), startUtc, timeline),
        confidentChannels,
        cameraTzSec,
    };
}

/** Builds the parser-timestamp view of a trip from unchanged candidate data.
 *  Every GPS calibration starts here, so repeated edits never accumulate
 *  floating-point drift or lose points trimmed by the previous value. */
function collectRawTripRecords(frames: readonly TripFrame[]): { records: GpsRecord[]; mergedCount: number } {
    // Records from all channels in all frames. Proven unsynced copies share
    // the canonical channel's clock (frameGpsSource); other sources keep their
    // own. Dedup collapses copies by (unixSeconds, lat, lon, trackSegment).
    // frameChannels iterates in CHANNEL_PRIORITY order (front first), so front's
    // record wins its identity on a collision - but a camera with per-channel IMU
    // can carry the impact spike on the lower-priority channel, so transplant the
    // stronger accel triple onto the survivor (max-|G| wins) instead of dropping
    // it before detectEvents. Clone, never mutate: candidate.records are reused
    // across regroups. slotsByTime holds the survivors' slots in the pre-sort
    // array per timestamp. A number-keyed Map compares with SameValueZero, the
    // same equality the identity needs for every field (NaN matches NaN, -0
    // matches 0), so no per-record key string is built.
    const slotsByTime = new Map<number, number | number[]>();
    const merged: GpsRecord[] = [];
    const sources: TripGpsSource[] = [];
    const seen = new Set<VideoCandidate>();
    for (const frame of frames) {
        for (const channel of frameChannels(frame)) {
            const candidate = frame.channels[channel];
            if (!candidate || seen.has(candidate)) continue;
            seen.add(candidate);
            sources.push(frameGpsSource(frame, candidate));
        }
    }
    for (const records of normalizeTripTrackSegments(sources)) {
        for (const r of records) {
            const slots = slotsByTime.get(r.unixSeconds);
            const existingIdx = findSameGpsIdentity(merged, slots, r);
            if (existingIdx === -1) {
                const slot = merged.length;
                merged.push(r);
                if (slots === undefined) slotsByTime.set(r.unixSeconds, slot);
                else if (typeof slots === "number") slotsByTime.set(r.unixSeconds, [slots, slot]);
                else slots.push(slot);
                continue;
            }
            const kept = merged[existingIdx]!;
            if (
                accelMagnitude(r.accelXg, r.accelYg, r.accelZg) >
                accelMagnitude(kept.accelXg, kept.accelYg, kept.accelZg)
            ) {
                merged[existingIdx] = { ...kept, accelXg: r.accelXg, accelYg: r.accelYg, accelZg: r.accelZg };
            }
        }
    }
    merged.sort((a, b) => a.unixSeconds - b.unixSeconds);

    // Teleport/spike filter MUST run right here: after the sort (it walks an
    // anchor chain over time-ordered records) and before totalDistanceKm /
    // detectEvents (event.recordIndex points into trip.records, so filtering
    // later would shift indices under the events). finalizeTrip is the single
    // funnel for everything user-visible (map track, marker interpolation,
    // chart, distance, events, export), and it recomputes on every regroup -
    // candidate records and state.gpsLog keep the raw parser output.
    return { records: dropTeleportOutliers(merged), mergedCount: merged.length };
}

function sameValueZero(a: number, b: number): boolean {
    return a === b || (Number.isNaN(a) && Number.isNaN(b));
}

/** Same dedup identity apart from the timestamp the caller already matched. */
function isSameGpsPosition(kept: GpsRecord, record: GpsRecord): boolean {
    return (
        sameValueZero(kept.lat, record.lat) &&
        sameValueZero(kept.lon, record.lon) &&
        (kept.trackSegment === undefined || record.trackSegment === undefined
            ? kept.trackSegment === record.trackSegment
            : sameValueZero(kept.trackSegment, record.trackSegment))
    );
}

/** Slot of the merged record sharing `record`'s dedup identity, or -1.
 *  `slots` are the survivors already merged at `record`'s timestamp. */
function findSameGpsIdentity(
    merged: readonly GpsRecord[],
    slots: number | readonly number[] | undefined,
    record: GpsRecord,
): number {
    if (slots === undefined) return -1;
    if (typeof slots === "number") return isSameGpsPosition(merged[slots]!, record) ? slots : -1;
    for (const slot of slots) {
        if (isSameGpsPosition(merged[slot]!, record)) return slot;
    }
    return -1;
}

/** Unsynced clocks alone do not prove duplication: independently cut channels
 * can carry trustworthy media offsets. Require the complete relative GPS
 * sequence and at least two distinct valid positions to agree. Stationary or
 * partial tracks cannot establish a shared origin. IMU is channel-local and
 * deliberately excluded so the stronger impulse still survives the dedup. */
function matchesUnsyncedGpsCopy(
    records: readonly GpsRecord[],
    reference: readonly GpsRecord[],
    shiftSec: number,
): boolean {
    if (records.length < 2 || records.length !== reference.length) return false;
    let firstFix: GpsRecord | undefined;
    let hasMovement = false;
    for (const [i, record] of records.entries()) {
        const other = reference[i]!;
        if (
            !record.timeUnsynced ||
            !other.timeUnsynced ||
            record.externalTrack ||
            other.externalTrack ||
            // Allow only floating-point rounding, not a different sample phase.
            !(Math.abs(record.unixSeconds + shiftSec - other.unixSeconds) <= 0.000001) ||
            record.active !== other.active ||
            record.lat !== other.lat ||
            record.lon !== other.lon ||
            record.speedMs !== other.speedMs ||
            record.speedSource !== other.speedSource ||
            record.bearingDeg !== other.bearingDeg ||
            record.trackSegment !== other.trackSegment
        )
            return false;
        if (isValidGpsFix(record)) {
            firstFix ??= record;
            hasMovement ||= record.lat !== firstFix.lat || record.lon !== firstFix.lon;
        }
    }
    return hasMovement;
}

/** Identical unsynced streams (e.g. Novatek TS) may be anchored a filename tick
 * apart. Align only a proven copy to the canonical channel in this frame.
 * Missing GPS on that channel supplies no evidence, even if another frame had
 * a copy. Interval offsets distinguish a shared media origin from genuinely
 * independent file placement. */
function frameGpsSource(frame: TripFrame, candidate: VideoCandidate): TripGpsSource {
    const records = usableCandidateRecords(candidate);
    const wallDurationSec = candidate.wallDurationSec ?? candidate.durationSec;
    const shiftSec =
        frame.startUtc - frameMediaOffset(frame, candidate.channel ?? DEFAULT_CHANNEL) - candidate.startUtc;
    const canonical = frameCanonicalCandidate(frame);
    const reference = canonical ? usableCandidateRecords(canonical) : [];
    if (!Number.isFinite(shiftSec) || shiftSec === 0 || !matchesUnsyncedGpsCopy(records, reference, shiftSec)) {
        return {
            records,
            startUtc: candidate.startUtc,
            endUtc: candidate.startUtc + wallDurationSec,
            channel: candidate.channel,
        };
    }
    return {
        // Reuse the reference times exactly so rounding cannot defeat dedup.
        // The copy's time is the reference's, so is the way it was placed.
        records: records.map((record, i) => ({
            ...record,
            unixSeconds: reference[i]!.unixSeconds,
            unsyncedTimePlacement: reference[i]!.unsyncedTimePlacement,
        })),
        startUtc: frame.startUtc,
        endUtc: frame.startUtc + wallDurationSec,
        channel: candidate.channel,
    };
}

/** Original, unshifted GPS records for a derived trip. Returns a fresh array;
 *  record objects themselves remain parser-owned and are never mutated. */
export function rawTripGpsRecords(trip: Trip): GpsRecord[] {
    return collectRawTripRecords(trip.frames).records;
}

interface WallInterval {
    start: number;
    end: number;
}

/** Merges overlapping footage wall spans so trimming is O(records + clips),
 *  including cameras whose protected/event clips overlap the normal loop. */
function footageWallIntervals(timeline: TripTimeline): WallInterval[] {
    const intervals: WallInterval[] = [];
    for (const seg of timeline.segments) {
        const start = seg.wallStart;
        const end = start + seg.wallDurationSec;
        const last = intervals[intervals.length - 1];
        if (last && start <= last.end) {
            if (end > last.end) last.end = end;
        } else {
            intervals.push({ start, end });
        }
    }
    return intervals;
}

function trimGpsRecordsToFootage(records: GpsRecord[], timeline: TripTimeline): GpsRecord[] {
    const intervals = footageWallIntervals(timeline);
    if (intervals.length === 0 || records.length === 0) return [];
    const out: GpsRecord[] = [];
    let intervalIndex = 0;
    for (const record of records) {
        while (intervalIndex < intervals.length && record.unixSeconds > intervals[intervalIndex]!.end) {
            intervalIndex++;
        }
        const interval = intervals[intervalIndex];
        if (!interval) break;
        if (record.unixSeconds >= interval.start && record.unixSeconds <= interval.end) out.push(record);
    }
    return out;
}

/** Rebuilds every GPS-derived Trip aggregate from the original candidate
 *  records, with one presentation-time offset. Positive values move the track
 *  later in the video. This mutates only the derived Trip object. */
export function applyGpsSyncToTrip(trip: Trip, offsetSec: number, trimToVideo: boolean): void {
    const normalized = normalizeAppliedGpsOffset(offsetSec);
    const raw = rawTripGpsRecords(trip);
    const shifted =
        normalized === 0 ? raw : raw.map((record) => ({ ...record, unixSeconds: record.unixSeconds + normalized }));
    const records = trimToVideo ? trimGpsRecordsToFootage(shifted, trip.timeline) : shifted;
    trip.records = records;
    trip.gpsOffsetSec = normalized;
    trip.gpsTrimToVideo = trimToVideo;
    trip.distanceKm = totalDistanceKm(records);
    trip.events = projectEventsOntoTimeline(detectEvents(records, trip.startUtc), trip.timeline);
    trip.inferredSegments = projectInferredOntoTimeline(
        detectInferredSegments(records, trip.startUtc),
        trip.startUtc,
        trip.timeline,
    );
}

function normalizeAppliedGpsOffset(offsetSec: number): number {
    return Number.isFinite(offsetSec) ? Math.round(offsetSec * 1000) / 1000 : 0;
}

/**
 * applyGpsSyncToTrip for a trip just built by finalizeTrip. Its aggregates
 * already are the raw-clock, untrimmed result, so the default calibration only
 * records itself instead of repeating the whole GPS pipeline (dedup, sort,
 * outlier filter, distance, events) - a regroup would otherwise run it twice
 * per trip. A trip that may carry an earlier calibration needs
 * applyGpsSyncToTrip, which always rebuilds from the raw records.
 */
export function applyGpsSyncToFreshTrip(trip: Trip, offsetSec: number, trimToVideo: boolean): void {
    if (normalizeAppliedGpsOffset(offsetSec) === 0 && !trimToVideo) {
        trip.gpsOffsetSec = 0;
        trip.gpsTrimToVideo = false;
        return;
    }
    applyGpsSyncToTrip(trip, offsetSec, trimToVideo);
}

/**
 * Re-projects detected brake events onto the footage (content) axis. Their
 * `relSec` is the chart x-position; detection produced it as wall-clock-relative,
 * so it is recomputed from the absolute `unixSeconds` via the trip timeline.
 * An event inside a recording pause clamps to the divider (wallToContentSec).
 */
export function projectEventsOntoTimeline(events: TripEvent[], timeline: TripTimeline): TripEvent[] {
    return events.map((e) => ({ ...e, relSec: wallToContentSec(timeline, e.unixSeconds) }));
}

/**
 * Re-projects inferred segments onto the footage axis. detectInferredSegments
 * emits start/end as wall-clock-relative seconds (= unixSeconds - tripStartUtc),
 * so we reconstruct the absolute UTC and project it. Duration thresholds were
 * already applied in wall-clock during detection - this only moves the bars.
 */
function projectInferredOntoTimeline(
    segments: InferredSegment[],
    tripStartUtc: number,
    timeline: TripTimeline,
): InferredSegment[] {
    return segments.map((s) => ({
        ...s,
        startRelSec: wallToContentSec(timeline, tripStartUtc + s.startRelSec),
        endRelSec: wallToContentSec(timeline, tripStartUtc + s.endRelSec),
    }));
}

// Parameters for estimateTzByFingerprint. A sample may carry pseudoUtc from the
// filename (mvhdNaiveUnix=null), mvhd.creation_time read as unix seconds
// (interpreted as UTC), or both - both provide pairs for estimation.
// At least one of the two must be non-null.
export interface TzSample {
    file: VendorFile;
    fingerprint: string;
    firstGpsUnix: number;
    // mvhd.creation_time read as unix seconds WITHOUT interpretation
    // (treating QuickTime spec as UTC). Dashcams typically store local-as-UTC,
    // so this gives the same delta as filename-time.
    mvhdNaiveUnix: number | null;
    // Clip duration when already known (indexed candidates), null before the
    // moov is read. Chains samples into recording runs for the precise clock
    // offset (estimatePreciseClockOffsetByFingerprint) and, with lastGpsUnix,
    // lets an mvhd sample tell which end of the clip mvhd names.
    durationSec: number | null;
    // Last synced fix, or null when the caller has not read the clip's track.
    lastGpsUnix: number | null;
    // True when the clip is explicitly marked time-lapse: its video durationSec
    // is time-compressed and must not bound wall-clock GPS windows in
    // estimatePreciseClockOffsetByFingerprint.
    isTimelapse?: boolean;
}

/**
 * Per-fingerprint TZ estimate, split by pseudo-time source. The split exists
 * because the two sources can carry DIFFERENT offsets on one camera: firmware
 * that writes mvhd.creation_time in true UTC while naming files in local time
 * is a real combination, and a mixed median over [0,0,…,TZ,TZ,…] lands on
 * TZ/2 - garbage for both consumers. deriveStartUtc picks the matching field
 * for the branch it is in (mvhd correction vs filename correction).
 */
export interface FingerprintTzEstimate {
    /** Snapped median of (filename local time - first GPS fix), or null when
     *  no file of this camera yielded a parseable filename time. */
    filenameTzSec: number | null;
    /** Snapped median of (mvhd.creation_time read as naive UTC - first GPS
     *  fix), with each clip's duration removed first when mvhd names the end
     *  of the clip. Null when no file of this camera carried mvhd. */
    mvhdTzSec: number | null;
    /** Which end of the clip mvhd names on this camera, measured on its GPS
     *  clips (see estimateMvhdClock). Null without that evidence. */
    mvhdStamp: MvhdStamp | null;
}

/** The moment mvhd.creation_time names: recording start (70mai) or file
 *  finalization (Vantrue, GoPro, BlackVue). */
export type MvhdStamp = "start" | "finalize";

/** Snap grid for TZ estimates: 15 minutes. Quarter-hour zones are real
 *  (Nepal +5:45, Chatham +12:45, Eucla +8:45) - a 30-minute grid misses
 *  them by 15 minutes. */
const TZ_SNAP_SEC = 900;

/** The viewer's zone offset at `unixSec`, in seconds east of UTC. */
function viewerTzSec(unixSec: number): number {
    return -new Date(unixSec * 1000).getTimezoneOffset() * 60;
}

/**
 * Seconds to ADD to a stored UTC timestamp so that rendering the sum via UTC
 * accessors (Intl with timeZone:"UTC", getUTC*) shows the wall clock the UI
 * should display: the camera's own clock when the per-fingerprint estimate is
 * known, the browser zone otherwise.
 *
 * WHY the camera clock needs no firmware detection: an honest-UTC camera's
 * estimate is its real zone; local-as-UTC firmware (zone baked into the GPS
 * timestamps) yields estimate 0 with startUtc already carrying the zone -
 * either way unix+offset reproduces the clock the camera showed on its OSD.
 * With no estimate the per-instant browser offset preserves the previous
 * behavior exactly, including DST transitions in the viewer's zone.
 *
 * Known limit: the estimate is one median per fingerprint, so a dump spanning
 * the camera's own clock change (DST re-sync) displays the minority cluster
 * shifted by that hour - same exposure the no-GPS anchors already have.
 *
 * The user's clock correction (clock-correction-pref.ts) shifts only the
 * camera clock. A trip without a zone holds GPS time, which the browser-zone
 * fallback already shows as real local time; a trip that reads its camera's
 * clock alone carries a zone for this reason (see Trip.cameraTzSec).
 *
 * Main thread only: the correction lives in localStorage, which a worker
 * lacks, so a worker would silently get no correction. Hand workers a resolved
 * offset instead (OverlayPipelineArgs.tzOffsetMin).
 */
export function displayTzSec(unixSec: number, cameraTzSec: number | null): number {
    // Nullish, not just null: hand-built trips may omit the field.
    if (cameraTzSec == null) return viewerTzSec(unixSec);
    return cameraTzSec + getClockCorrectionMin() * 60;
}

/**
 * A Date whose UTC fields carry the display wall clock for `unixSec` (see
 * displayTzSec). Read it ONLY via getUTC* or Intl with timeZone:"UTC" -
 * local accessors would apply the browser zone a second time.
 */
export function displayClockDate(unixSec: number, cameraTzSec: number | null): Date {
    return new Date((unixSec + displayTzSec(unixSec, cameraTzSec)) * 1000);
}

/** Median of `deltas` snapped to the TZ grid; null for an empty list.
 *  Mutates (sorts) the input - callers pass throwaway buckets.
 *
 *  Never averages the two middle values on an even count: on a bimodal bucket
 *  (a camera clock change mid-dump - DST on local-as-UTC firmware shifts deltas
 *  by exactly 3600s) the average lands halfway between the two clusters (e.g.
 *  tz+1800), a value belonging to NEITHER, which survives the 15-min snap and
 *  throws every no-GPS sibling channel 30 min off its GPS-bearing front. Mirrors
 *  the guard in estimatePreciseClockOffsetByFingerprint: take an OBSERVED lower
 *  median as a provisional center, drop deltas more than an hour from it, then
 *  take the lower median of the survivors. */
function snappedMedianTz(deltas: number[]): number | null {
    if (deltas.length === 0) return null;
    deltas.sort((a, b) => a - b);
    // Lower median (an observed element), not the midpoint average - see above.
    const center = deltas[(deltas.length - 1) >> 1]!;
    // The center itself always survives (distance 0), so this is never empty.
    const survivors = deltas.filter((d) => Math.abs(d - center) <= CLOCK_OFFSET_OUTLIER_BOUND_SEC);
    const median = survivors[(survivors.length - 1) >> 1]!;
    return Math.round(median / TZ_SNAP_SEC) * TZ_SNAP_SEC;
}

/**
 * Estimates the camera TZ offset SEPARATELY FOR EACH fingerprint. Returns
 * `Map<fingerprint, FingerprintTzEstimate>`.
 *
 * Per-fingerprint rather than a single global median: in mixed ingests
 * (70mai from one TZ + NMEA sidecar from another) a global median would
 * lock onto the larger group's TZ and yield a large error for the other.
 * Grouping by fingerprint isolates each camera.
 *
 * Estimation within a group: median of `(pseudoUtc - firstGpsUnix)` deltas
 * across all file pairs for this fingerprint, kept per source (filename vs
 * mvhd - see FingerprintTzEstimate for why they must not be mixed).
 *
 * parseFilenameLocalTime - callback that walks the global FILENAME_TIME
 * classifiers and returns the first non-null match. Independent of
 * fingerprint - it only takes the file itself.
 */
export function estimateTzByFingerprint(
    samples: TzSample[],
    parseFilenameLocalTime: (file: VendorFile) => Date | null,
): Map<string, FingerprintTzEstimate> {
    const filenameDeltas = new Map<string, number[]>();
    const mvhdSamples = new Map<string, MvhdTzSample[]>();
    for (const sample of samples) {
        const localDate = parseFilenameLocalTime(sample.file);
        if (localDate !== null) {
            pushToBucket(filenameDeltas, sample.fingerprint, localDate.getTime() / 1000 - sample.firstGpsUnix);
        }
        if (sample.mvhdNaiveUnix !== null) {
            pushToBucket(mvhdSamples, sample.fingerprint, { ...sample, mvhdNaiveUnix: sample.mvhdNaiveUnix });
        }
    }
    const out = new Map<string, FingerprintTzEstimate>();
    const fingerprints = new Set([...filenameDeltas.keys(), ...mvhdSamples.keys()]);
    for (const fingerprint of fingerprints) {
        const filenameTzSec = snappedMedianTz(filenameDeltas.get(fingerprint) ?? []);
        const mvhd = estimateMvhdClock(mvhdSamples.get(fingerprint) ?? []);
        if (filenameTzSec === null && mvhd.tzSec === null) continue;
        out.set(fingerprint, { filenameTzSec, mvhdTzSec: mvhd.tzSec, mvhdStamp: mvhd.stamp });
    }
    return out;
}

interface MvhdTzSample extends TzSample {
    mvhdNaiveUnix: number;
}

function pushToBucket<T>(map: Map<string, T[]>, key: string, value: T): void {
    let bucket = map.get(key);
    if (!bucket) {
        bucket = [];
        map.set(key, bucket);
    }
    bucket.push(value);
}

/**
 * Fleet mvhd zone and stamp for one camera. A GPS-less clip has no window of
 * its own to resolve the start/finalize ambiguity (see mvhdStartCandidates), so
 * it inherits the stamp its GPS siblings prove: a fix cannot precede the
 * video or outlive it, so only the matching reading, each with its own
 * residual-free zone, puts a clip's track inside the clip. Clips fitting both
 * readings or neither (a time-lapse wall span, a track of a few seconds) do
 * not vote. A tie keeps the start reading, the behavior without evidence.
 */
function estimateMvhdClock(samples: readonly MvhdTzSample[]): { tzSec: number | null; stamp: MvhdStamp | null } {
    const startTzSec = snappedMedianTz(samples.map((sample) => sample.mvhdNaiveUnix - sample.firstGpsUnix));
    const timed = samples.filter((sample) => sample.durationSec !== null && sample.lastGpsUnix !== null);
    const finalizeTzSec = snappedMedianTz(
        timed.map((sample) => sample.mvhdNaiveUnix - sample.durationSec! - sample.firstGpsUnix),
    );
    if (startTzSec === null || finalizeTzSec === null) return { tzSec: startTzSec, stamp: null };
    let votes = 0;
    for (const sample of timed) {
        const durationSec = sample.durationSec!;
        const lastGpsUnix = sample.lastGpsUnix!;
        const fitsStart = gpsFitsVideoWindow(
            sample.firstGpsUnix,
            lastGpsUnix,
            sample.mvhdNaiveUnix - startTzSec,
            durationSec,
        );
        const fitsFinalize = gpsFitsVideoWindow(
            sample.firstGpsUnix,
            lastGpsUnix,
            sample.mvhdNaiveUnix - finalizeTzSec - durationSec,
            durationSec,
        );
        if (fitsStart !== fitsFinalize) votes += fitsFinalize ? 1 : -1;
    }
    if (votes > 0) return { tzSec: finalizeTzSec, stamp: "finalize" };
    return { tzSec: startTzSec, stamp: votes < 0 ? "start" : null };
}

/** Min files of one RUN needed to trust its precise clock offset. A lone
 *  clip's (filename - firstGps) cannot separate the clock offset from that clip's
 *  GPS cold-start lag; a second chained clip (warm GPS, near-zero lag) reveals
 *  the offset. Runs below this are not emitted - their files inherit a
 *  neighboring run's offset (resolvePreciseClockOffsetForFile) or fall to
 *  deriveStartUtc's per-file path. */
const PRECISE_OFFSET_MIN_FILES = 2;

/** Extra gap (seconds) allowed between a clip's name-time-plus-duration and the
 *  next clip's name time before the chain breaks into a new run. Covers clip
 *  boundary jitter and bridges a single sample hole mid-run (a clip whose GPS
 *  rows are missing contributes no sample, doubling the apparent gap for the
 *  common 60s loop length). Kept below real parked gaps (minutes+), where the
 *  RTC may have drifted or resynced. */
const RUN_CHAIN_SLACK_SEC = 90;

/** Chain ceiling when a sample's duration is not yet known (pre-index pass,
 *  moov unread). Generous enough to cover the longest common loop lengths
 *  (10-min chapters); the post-index sweep (rederiveStartUtcForCandidates)
 *  re-chains with real durations, so this only shapes the provisional runs. */
const RUN_CHAIN_FALLBACK_GAP_SEC = 900;

/** Max name-time distance (seconds) at which a file without a trusted run of
 *  its own may inherit a neighboring run's offset. Dashcam RTC drifts on the
 *  order of ~1-2s/day, so 48h keeps the inherited error near the
 *  GPS_WINDOW_TOLERANCE_SEC scale; a staler offset is worse than the per-file
 *  self-calibration fallback in deriveStartUtc. */
const OFFSET_INHERIT_MAX_GAP_SEC = 48 * 3600;

/**
 * One contiguous recording run of a camera: samples whose name times chain
 * (next within prev + duration + RUN_CHAIN_SLACK_SEC). The unit over which the
 * camera's RTC-vs-GPS offset is expected to stay constant enough to share.
 * Name-time proximity cannot rule out a clock resync, so deriveStartUtc
 * validates the shared offset against each clip's own GPS window.
 */
export interface ClockOffsetRun {
    /** Name-clock time of the run's first GPS-bearing sample (naive unix sec). */
    startNameUnix: number;
    /** Name-clock time of the run's last GPS-bearing sample (naive unix sec). */
    endNameUnix: number;
    /** The run's RTC offset: guarded MAX of (filenameNaive - firstGps) over the
     *  run's samples - see estimatePreciseClockOffsetByFingerprint. */
    offsetSec: number;
}

/** Max distance (seconds) a per-file (filename - firstGps) delta may sit from the
 *  fingerprint median before it is treated as a corrupt outlier and excluded from
 *  the precise-offset MAX. A real RTC drift + cold-start lag is seconds-to-minutes;
 *  one hour is far above that yet far below the gross corruptions (wrong-decoded
 *  GPS time, misparsed filename, 1970/2040 stamps) that would otherwise drag the
 *  whole camera's anchor. */
const CLOCK_OFFSET_OUTLIER_BOUND_SEC = 3600;

/** Boundary rounding grace (seconds) when scoring how tightly a candidate run
 *  offset fits each clip's [firstGps, lastGps] window. Inclusive endpoint logs
 *  ([0..60] on a 60s clip) and sub-second duration rounding routinely sit up to
 *  1s outside [start, start + dur], whereas stale-GPS carryovers push healthy
 *  clips several seconds past their ends. */
const CLOCK_OFFSET_EDGE_ROUNDING_SEC = 1;

/**
 * Estimates each camera's PRECISE filename-clock offset from GPS, in seconds,
 * PER RECORDING RUN, keyed by fingerprint (runs sorted by start). Unlike
 * estimateTzByFingerprint (15-min-snapped, for the no-GPS branch), this keeps
 * full precision: it is the camera RTC's exact offset from GPS, used to place
 * t=0 without that file's GPS cold-start lag - so the filename can be the
 * primary anchor (see deriveStartUtc).
 *
 * Per RUN, not per camera-for-the-whole-card: the RTC offset is only constant
 * while the camera stays powered and un-resynced. On a card spanning days the
 * offset drifts by seconds-to-tens-of-seconds between sessions; a single MAX
 * over all files picks the largest historical offset and mis-anchors every
 * other session by the spread (chart/map data visibly lagging the camera's
 * burnt-in overlay). Runs are chained by name time: the next sample continues
 * the run when its name time is within prev + duration + RUN_CHAIN_SLACK_SEC
 * (RUN_CHAIN_FALLBACK_GAP_SEC when the duration is not yet known).
 *
 * Within a run, cold-start lag only pushes (filenameNaive - firstGps) DOWN:
 *   (filenameNaive - firstGps) = clockOffset - coldStartLag,   coldStartLag >= 0
 * so taking the MAX removes cold-start lag where a median would bake it in.
 * However, a frozen/stale GPS fix carried from an earlier clip violates that
 * assumption in the opposite direction (firstGps < trueStart) and inflates
 * delta ABOVE the true offset. Four guards keep a single early-GPS clip from
 * poisoning the run (see docs/gps-clock-calibration.md):
 *   1. Drop gross outliers (> CLOCK_OFFSET_OUTLIER_BOUND_SEC from median).
 *   2. Exclude non-advancing clips (lastGps <= firstGps) that show no GPS
 *      progression; a run without any progression emits no offset.
 *   3. Exclude clips whose GPS span exceeds their own duration when another
 *      realtime clip in the run fits its video.
 *   4. When >= PRECISE_OFFSET_MIN_FILES timed realtime clips are present, pick
 *      the candidate delta that fits the most clips' [firstGps, lastGps]
 *      windows on BOTH edges (firstGps >= start and lastGps <= start + dur),
 *      breaking ties by smallest multi-second overshoot and finally largest
 *      delta (preserving MAX for cold-start lag).
 *
 * A run needs PRECISE_OFFSET_MIN_FILES samples (corroboration); smaller runs
 * are not emitted - their files inherit a neighbor via
 * resolvePreciseClockOffsetForFile. At USE, deriveStartUtc still validates the
 * offset against each GPS file's own window.
 */
export function estimatePreciseClockOffsetByFingerprint(
    samples: TzSample[],
    parseFilenameLocalTime: (file: VendorFile) => Date | null,
): Map<string, ClockOffsetRun[]> {
    interface OffsetSample {
        nameUnix: number;
        delta: number;
        firstGpsUnix: number;
        lastGpsUnix: number | null;
        durationSec: number | null;
        isTimelapse: boolean;
    }
    // A realtime clip cannot carry more GPS time than its own video. A longer
    // span is an unstripped stale prefix or an unmarked time-lapse, and its
    // first fix says nothing about the clock. Time-lapse and unknown spans pass.
    const hasPlausibleGpsSpan = (s: OffsetSample): boolean =>
        s.isTimelapse ||
        s.durationSec === null ||
        !(s.durationSec > 0) ||
        s.lastGpsUnix === null ||
        s.lastGpsUnix - s.firstGpsUnix <= s.durationSec + GPS_WINDOW_TOLERANCE_SEC;
    const samplesByFp = new Map<string, OffsetSample[]>();
    for (const { file, fingerprint, firstGpsUnix, lastGpsUnix, durationSec, isTimelapse } of samples) {
        const localDate = parseFilenameLocalTime(file);
        if (localDate === null) continue;
        const nameUnix = localDate.getTime() / 1000;
        let bucket = samplesByFp.get(fingerprint);
        if (!bucket) {
            bucket = [];
            samplesByFp.set(fingerprint, bucket);
        }
        bucket.push({
            nameUnix,
            delta: nameUnix - firstGpsUnix,
            firstGpsUnix,
            lastGpsUnix,
            durationSec,
            isTimelapse: isTimelapse === true,
        });
    }

    const out = new Map<string, ClockOffsetRun[]>();
    for (const [fingerprint, fpSamples] of samplesByFp) {
        fpSamples.sort((a, b) => a.nameUnix - b.nameUnix);
        const runs: ClockOffsetRun[] = [];
        let runStart = 0;
        const flushRun = (endExclusive: number): void => {
            const run = fpSamples.slice(runStart, endExclusive);
            runStart = endExclusive;
            if (run.length < PRECISE_OFFSET_MIN_FILES) return;
            // Drop gross outliers (corrupt GPS time / misparsed filename)
            // before scoring candidates. The median is robust to a single
            // outlier even at n=2..3.
            const sorted = run.map((s) => s.delta).sort((a, b) => a - b);
            const median = sorted[sorted.length >> 1]!;
            const inRange = run.filter((s) => Math.abs(s.delta - median) <= CLOCK_OFFSET_OUTLIER_BOUND_SEC);
            if (inRange.length < PRECISE_OFFSET_MIN_FILES) return;

            // Keep clips that show GPS progression: either advancing within the
            // clip (last > first), unknown end (last === null), a fresh
            // single-point clip whose timestamp strictly advances past every
            // earlier moment in the run, or a single-point opening clip whose
            // fix advances into the next moment and sits inside its own window
            // under a later advancing clip's clock (preserving 2-clip cold-start
            // calibration while rejecting frozen openers from an earlier drive).
            // Re-check PRECISE_OFFSET_MIN_FILES AFTER filtering so one cold-start
            // clip cannot set the run offset alone.
            const firstMomentName = inRange[0]!.nameUnix;
            let nextMomentName = Number.POSITIVE_INFINITY;
            let nextMomentMinFirstGps = Number.POSITIVE_INFINITY;
            const laterAdvancing: OffsetSample[] = [];
            for (const s of inRange) {
                if (s.nameUnix <= firstMomentName) continue;
                if (!Number.isFinite(nextMomentName)) {
                    nextMomentName = s.nameUnix;
                    nextMomentMinFirstGps = s.firstGpsUnix;
                } else if (s.nameUnix === nextMomentName && s.firstGpsUnix < nextMomentMinFirstGps) {
                    nextMomentMinFirstGps = s.firstGpsUnix;
                }
                const isAdvancing = s.lastGpsUnix === null || s.lastGpsUnix > s.firstGpsUnix;
                if (isAdvancing && hasPlausibleGpsSpan(s)) laterAdvancing.push(s);
            }
            const progressed: OffsetSample[] = [];
            let prevMomentMaxLastGps = Number.NEGATIVE_INFINITY;
            let currentMomentName = Number.NEGATIVE_INFINITY;
            let currentMomentMaxLastGps = Number.NEGATIVE_INFINITY;
            for (const s of inRange) {
                if (s.nameUnix > currentMomentName) {
                    if (currentMomentMaxLastGps > prevMomentMaxLastGps) prevMomentMaxLastGps = currentMomentMaxLastGps;
                    currentMomentName = s.nameUnix;
                }
                const isCorroboratedOpener =
                    s.nameUnix === firstMomentName &&
                    Number.isFinite(nextMomentMinFirstGps) &&
                    s.firstGpsUnix < nextMomentMinFirstGps &&
                    laterAdvancing.some(
                        (later) =>
                            s.delta <= later.delta + CLOCK_OFFSET_EDGE_ROUNDING_SEC &&
                            (s.isTimelapse ||
                                s.durationSec === null ||
                                s.durationSec <= 0 ||
                                s.firstGpsUnix <= s.nameUnix - later.delta + s.durationSec + GPS_WINDOW_TOLERANCE_SEC),
                    );
                const isFresh =
                    s.lastGpsUnix === null ||
                    s.lastGpsUnix > s.firstGpsUnix ||
                    (Number.isFinite(prevMomentMaxLastGps) && s.firstGpsUnix > prevMomentMaxLastGps) ||
                    isCorroboratedOpener;
                if (isFresh) progressed.push(s);
                if (s.lastGpsUnix !== null && s.lastGpsUnix > currentMomentMaxLastGps) {
                    currentMomentMaxLastGps = s.lastGpsUnix;
                }
            }
            // A run whose GPS time never advances (a frozen buffer, or one
            // recording's simultaneous channels) holds no clock evidence.
            // Emitting nothing lets its files inherit a neighboring run.
            if (progressed.length < PRECISE_OFFSET_MIN_FILES) return;

            // Timed realtime clips constrain the offset on both edges; an
            // explicitly marked time-lapse clip's durationSec is video length,
            // not wall span.
            const isTimed = (s: OffsetSample): boolean =>
                !s.isTimelapse && s.durationSec !== null && s.durationSec > 0 && s.lastGpsUnix !== null;
            // Beside a realtime clip that fits its own video, an over-long clip
            // is an unstripped stale prefix and is dropped before the MAX
            // fallback too, or a clip rejected from window scoring would still
            // pick the offset. When no clip fits, the run is an unmarked
            // time-lapse and every span is wall time.
            const hasFittingRealtimeClip = progressed.some((s) => isTimed(s) && hasPlausibleGpsSpan(s));
            const candidates = hasFittingRealtimeClip ? progressed.filter(hasPlausibleGpsSpan) : progressed;
            if (candidates.length < PRECISE_OFFSET_MIN_FILES) return;
            const timed = candidates.filter((s) => isTimed(s) && hasPlausibleGpsSpan(s));

            let chosen = Number.NEGATIVE_INFINITY;
            if (timed.length < PRECISE_OFFSET_MIN_FILES) {
                for (const s of candidates) {
                    if (s.delta > chosen) chosen = s.delta;
                }
            } else {
                // Draw candidate offsets only from timed realtime clips: a clip
                // without a checkable window must not win a tie against them.
                const distinctDeltas = [...new Set(timed.map((s) => s.delta))];
                let bestFits = -1;
                let bestExcess = Number.POSITIVE_INFINITY;
                for (const offset of distinctDeltas) {
                    let fits = 0;
                    let excess = 0;
                    for (const s of timed) {
                        const start = s.nameUnix - offset;
                        if (gpsFitsVideoWindow(s.firstGpsUnix, s.lastGpsUnix!, start, s.durationSec!)) fits++;
                        if (s.firstGpsUnix < start - CLOCK_OFFSET_EDGE_ROUNDING_SEC) {
                            excess += start - CLOCK_OFFSET_EDGE_ROUNDING_SEC - s.firstGpsUnix;
                        }
                        const end = start + s.durationSec!;
                        if (s.lastGpsUnix! > end + CLOCK_OFFSET_EDGE_ROUNDING_SEC) {
                            excess += s.lastGpsUnix! - (end + CLOCK_OFFSET_EDGE_ROUNDING_SEC);
                        }
                    }
                    const betterFits = fits > bestFits;
                    const sameFits = fits === bestFits;
                    const betterExcess = sameFits && excess < bestExcess - 1e-3;
                    const sameExcess = sameFits && Math.abs(excess - bestExcess) <= 1e-3;
                    if (betterFits || betterExcess || (sameExcess && offset > chosen)) {
                        bestFits = fits;
                        bestExcess = excess;
                        chosen = offset;
                    }
                }
            }
            if (!Number.isFinite(chosen)) return;
            runs.push({
                startNameUnix: run[0]!.nameUnix,
                endNameUnix: run[run.length - 1]!.nameUnix,
                offsetSec: chosen,
            });
        };
        for (let i = 1; i < fpSamples.length; i++) {
            const prev = fpSamples[i - 1]!;
            const ceiling =
                prev.durationSec !== null ? prev.durationSec + RUN_CHAIN_SLACK_SEC : RUN_CHAIN_FALLBACK_GAP_SEC;
            if (fpSamples[i]!.nameUnix - prev.nameUnix > ceiling) flushRun(i);
        }
        flushRun(fpSamples.length);
        if (runs.length > 0) out.set(fingerprint, runs);
    }
    return out;
}

/**
 * Resolves the precise clock offset for one file from its camera's runs: the
 * run nearest to the file's name time (distance 0 when the name falls inside a
 * run), or null when the file has no parseable name time, the camera has no
 * trusted runs, or the nearest run is further than OFFSET_INHERIT_MAX_GAP_SEC
 * (a staler offset would be worse than deriveStartUtc's per-file fallbacks).
 * Nearest-by-name-time is also what keeps no-GPS sibling channels (rear/
 * interior) on the SAME anchor as their GPS-bearing front twin: the siblings
 * share name times, so they resolve to the same run.
 */
export function resolvePreciseClockOffsetForFile(
    runsByFingerprint: Map<string, ClockOffsetRun[]>,
    fingerprint: string,
    file: VendorFile,
    parseFilenameLocalTime: (file: VendorFile) => Date | null,
): number | null {
    const runs = runsByFingerprint.get(fingerprint);
    if (!runs || runs.length === 0) return null;
    const localDate = parseFilenameLocalTime(file);
    if (localDate === null) return null;
    const nameUnix = localDate.getTime() / 1000;
    let best: ClockOffsetRun | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const run of runs) {
        const distance = Math.max(0, run.startNameUnix - nameUnix, nameUnix - run.endNameUnix);
        if (distance < bestDistance) {
            best = run;
            bestDistance = distance;
        }
    }
    if (best === null || bestDistance > OFFSET_INHERIT_MAX_GAP_SEC) return null;
    return best.offsetSec;
}

/**
 * Tolerance for the "GPS window fits inside video window" check. Covers:
 *   - GPS fix delay: first record arrives 0..5s after recording starts
 *     (cold antenna, satellite search). Symmetrically, some GoPro modes
 *     have the first record arriving BEFORE the start (pre-record buffer).
 *   - Clock drift: camera RTC may diverge slightly from GPS clock.
 *   - Duration rounding: mediabunny returns fractional seconds.
 *
 * Previously 10s - too lenient: on HERO MAX max-heromode.mp4
 * (gpmd-track 12.3s for 10.5s video), tolerance=10 swallowed GPS 7.5s
 * outside the video window and mvhd-as-finalize passed sanity-check,
 * discarding half the track. 5s is a physically reasonable ceiling for
 * GPS<->video desync within one camera.
 */
const GPS_WINDOW_TOLERANCE_SEC = 5;

/**
 * Checks whether GPS window [firstGps, lastGps] fits inside video window
 * [startUtc, startUtc+durationSec] with GPS_WINDOW_TOLERANCE_SEC on both edges.
 * Used in deriveStartUtc to validate container and filename clock anchors.
 */
function gpsFitsVideoWindow(firstGpsUnix: number, lastGpsUnix: number, startUtc: number, durationSec: number): boolean {
    return (
        firstGpsUnix >= startUtc - GPS_WINDOW_TOLERANCE_SEC &&
        lastGpsUnix <= startUtc + durationSec + GPS_WINDOW_TOLERANCE_SEC
    );
}

// mvhd finalize-semantics corroboration: (mvhdNaive - filenameNaive) within
// this of durationSec proves the container stamp was written at file CLOSE.
// Real finalize cameras land 0..2 s over (duration rounding + close latency).
const MVHD_FINALIZE_TOLERANCE_SEC = 3;
// A clip must cover at least this many times its video duration before any
// wall-span evidence is believed - below it the "evidence" is ordinary clock
// noise between two stamps, not time compression.
const TIMELAPSE_MIN_FACTOR = 1.5;
// Upper sanity bound for an inferred wall span: a single clip spanning more
// than a day is corrupt evidence (garbage mvhd), not a time-lapse.
const TIMELAPSE_WALL_SPAN_CAP_SEC = 86_400;

/**
 * Real-world (wall-clock) span of a clip, when it provably differs from the
 * video duration. Only a clip with an explicit time-lapse marker or a
 * format-specific clock-evidence gate is considered. The caller expresses
 * either eligibility through isTimelapse; per-file evidence then decides IF
 * the clip is compressed and HOW MUCH wall time it covers:
 *  - the synced-GPS span of the clip's own records (a 1 Hz track covering the
 *    real seconds), and/or
 *  - mvhd minus the filename time: on finalize-semantics cameras (mvhd
 *    written at file close - 70mai A510) that difference IS the recording's
 *    wall span, and both stamps are the same naive camera clock so the
 *    unknown TZ cancels out.
 * The larger plausible evidence wins (both undershoot or hit exactly, never
 * overshoot). Returns null when the clip is not a time-lapse or no evidence
 * clears the plausibility gates - the caller then treats wall span ==
 * durationSec, i.e. exactly the pre-existing realtime behavior.
 */
export function deriveWallDurationSec(args: {
    isTimelapse: boolean;
    durationSec: number;
    createdUtc: Date | null;
    records: GpsRecord[];
    filenameNaiveSec: number | null;
}): number | null {
    const { isTimelapse, durationSec, createdUtc, records, filenameNaiveSec } = args;
    if (!isTimelapse || !(durationSec > 0)) return null;
    const minSpan = durationSec * TIMELAPSE_MIN_FACTOR;

    let best: number | null = null;
    const firstSynced = firstSyncedRecord(records);
    if (firstSynced) {
        const lastSynced = lastSyncedRecord(records) ?? firstSynced;
        const gpsSpan = lastSynced.unixSeconds - firstSynced.unixSeconds;
        if (gpsSpan >= minSpan && gpsSpan <= TIMELAPSE_WALL_SPAN_CAP_SEC) best = gpsSpan;
    }
    if (createdUtc !== null && filenameNaiveSec !== null) {
        const mvhdSpan = createdUtc.getTime() / 1000 - filenameNaiveSec;
        if (mvhdSpan >= minSpan && mvhdSpan <= TIMELAPSE_WALL_SPAN_CAP_SEC && (best === null || mvhdSpan > best)) {
            best = mvhdSpan;
        }
    }
    return best;
}

// Upper sanity bound for the cadence-derived speed factor. Vendor time-lapse
// modes top out around 1 fps capture played at 30-60 fps (30-60x); 120 leaves
// headroom without accepting a "factor" that is really an overnight recording
// pause between two lapse sessions.
const TIMELAPSE_MAX_CADENCE_FACTOR = 120;

/**
 * Cadence fallback for wall spans: per-fingerprint speed factor of time-lapse
 * clips, derived from the filename-time gaps between consecutive clips.
 *
 * A parking time-lapse clip often carries NO per-file wall-span evidence: no
 * GPS rows are written while parked, and some cameras (70mai A810) write no
 * mvhd creation time - deriveWallDurationSec then returns null, every 60s
 * clip recorded 15 minutes apart looks like a 14-minute pause, and one parked
 * night fragments into dozens of single-clip trips. The one signal such a
 * clip always has is its neighbors: lapse clips are wall-continuous (each
 * starts where the previous ends), so gap-to-next / video duration = the
 * capture speed factor (e.g. 900s / 60s = 15x).
 *
 * Returns camera key (candidateGroupingKey) -> median factor. Median over all consecutive pairs,
 * not per-clip gaps: a real recording pause between two lapse sessions is an
 * outlier gap, and the factor range filter plus the median keep it from
 * inflating the estimate. Only filename-timed time-lapse clips participate;
 * a camera with fewer than two distinct clip times yields nothing.
 * Deltas of naive filename times are TZ-independent, so no startUtc needed.
 */
export function estimateTimelapseCadenceFactors(
    candidates: readonly VideoCandidate[],
    parseFilenameLocalTime: (file: VendorFile) => Date | null,
): Map<string, number> {
    // camera key -> sorted-later map of distinct clip times. Channels of one
    // frame (F+R) share a filename time; keep one entry per distinct time with
    // the largest video duration among its channels as the gap denominator.
    const byCamera = new Map<string, Map<number, number>>();
    for (const c of candidates) {
        if (!c.isTimelapse || !(c.durationSec > 0)) continue;
        const nameLocal = parseFilenameLocalTime({ file: c.file, relativePath: c.relativePath });
        if (nameLocal === null) continue;
        const nameSec = nameLocal.getTime() / 1000;
        const cameraKey = candidateGroupingKey(c);
        let times = byCamera.get(cameraKey);
        if (!times) {
            times = new Map();
            byCamera.set(cameraKey, times);
        }
        const prev = times.get(nameSec);
        if (prev === undefined || c.durationSec > prev) times.set(nameSec, c.durationSec);
    }

    const factors = new Map<string, number>();
    for (const [cameraKey, times] of byCamera) {
        const sorted = [...times.entries()].sort((a, b) => a[0] - b[0]);
        const ratios: number[] = [];
        for (let i = 0; i + 1 < sorted.length; i++) {
            const [timeSec, durationSec] = sorted[i]!;
            const ratio = (sorted[i + 1]![0] - timeSec) / durationSec;
            if (ratio >= TIMELAPSE_MIN_FACTOR && ratio <= TIMELAPSE_MAX_CADENCE_FACTOR) ratios.push(ratio);
        }
        if (ratios.length === 0) continue;
        ratios.sort((a, b) => a - b);
        // Lower median (an observed element) - same convention as the TZ
        // estimator; on the regular cadence of a real lapse run all ratios are
        // near-identical anyway.
        factors.set(cameraKey, ratios[(ratios.length - 1) >> 1]!);
    }
    return factors;
}

/**
 * Fills wallDurationSec from the cadence factor for every time-lapse candidate
 * that still has none - per-file evidence (deriveWallDurationSec) always wins,
 * so run this AFTER it. Mutates candidates in place. Shared by the rederive
 * sweep and the provisional build, so the initial list and the
 * final regroup bundle lapse runs identically.
 */
export function applyTimelapseCadenceWallSpans(
    candidates: readonly VideoCandidate[],
    parseFilenameLocalTime: (file: VendorFile) => Date | null,
): void {
    const cadenceFactors = estimateTimelapseCadenceFactors(candidates, parseFilenameLocalTime);
    if (cadenceFactors.size === 0) return;
    for (const c of candidates) {
        if (c.wallDurationSec !== null || !c.isTimelapse || !(c.durationSec > 0)) continue;
        const factor = cadenceFactors.get(candidateGroupingKey(c));
        if (factor !== undefined) {
            c.wallDurationSec = Math.min(c.durationSec * factor, TIMELAPSE_WALL_SPAN_CAP_SEC);
        }
    }
}

// Arguments for deriveStartUtc.
interface DeriveStartUtcArgs {
    file: VendorFile;
    fingerprint: string;
    // mvhd.creation_time (from indexer.ts), may be null
    createdUtc: Date | null;
    durationSec: number;
    // GPS records for this MP4
    records: GpsRecord[];
    // TZ estimate for this fingerprint (from estimateTzByFingerprint.get(fingerprint)).
    // null when no files for this camera carry GPS - the per-fingerprint
    // branches are then skipped and we fall through to the fallbacks below.
    fingerprintTz: FingerprintTzEstimate | null;
    // Filename time parser (walks global FILENAME_TIME classifiers).
    parseFilenameLocalTime: (file: VendorFile) => Date | null;
    // Precise (NOT 15-min-snapped) offset of this camera's filename clock from
    // GPS, in seconds, measured over THIS FILE's recording run (resolved via
    // resolvePreciseClockOffsetForFile from estimatePreciseClockOffsetByFingerprint
    // runs). The filename minus this offset anchors the clip when its own GPS
    // window fits. null when no run can supply an offset; the per-file
    // self-calibration is then used instead. See deriveStartUtc.
    preciseFilenameOffsetSec: number | null;
    // Wall-clock of video frame 0 reported by the GPS extractor itself, if it
    // can tie it (RVMI tReV). Highest-priority automatic signal: trusted whenever
    // set, because it skips inference from mvhd/firstGps/filename. null when
    // unknown. An explicit filename-clock timezone takes precedence.
    embeddedStartUtcHint: number | null;
    // Filename-flagged time-lapse clip (VideoCandidate.isTimelapse). Gates the
    // mvhd-minus-filename wall-span reading in the no-GPS branch.
    isTimelapse: boolean;
    // Real wall span when it differs from durationSec (deriveWallDurationSec,
    // time-lapse only). The GPS-window validations use it instead of
    // durationSec - a time-lapse clip's GPS covers its WALL span, and checking
    // it against the video duration would reject every correct anchor.
    wallDurationSec: number | null;
    // Explicit interpretation of the filename's camera-local clock. Without a
    // filename claim it cannot establish whether an arbitrary mvhd is local.
    cameraTimezoneOverrideSec?: number | null;
}

/**
 * Determines a file's startUtc by priority (see StartSource).
 *
 * An explicit timezone first anchors a recognized filename clock, preserving
 * corroborating container start/finalize precision. Without a filename clock,
 * the selected zone cannot reinterpret an unknown container timestamp.
 *
 * Automatic inference has two regimes, split by whether the file has its own
 * GPS fix:
 *
 * WITH GPS - anchor on the camera's own clock, do not guess. mvhd.creation_time
 * and the filename each NAME the clip's t=0 in the camera's local clock; the
 * first GPS record names t=0 PLUS the fix delay (5-10s warm, tens of seconds on
 * a cold start). So the named claims are the accurate anchors and firstGps is
 * only a fallback - using firstGps as the start desyncs video vs chart and,
 * worse, can push a clip past the trip-gap threshold so it fails to glue to its
 * predecessor. Priority:
 *   1. mvhd candidates (start + finalize) window-validated (gpsFitsVideoWindow),
 *      to resolve their ISOBMFF ambiguity - see mvhdStartCandidates.
 *   2. FILENAME via the run-measured precise clock offset
 *      (preciseFilenameOffsetSec, max over the file's recording run of filename
 *      minus firstGps - see estimatePreciseClockOffsetByFingerprint). This is the
 *      primary anchor for no-mvhd cameras (70mai). The clip's own GPS window
 *      must fit after correction: a nearby recording can have a different
 *      filename-clock offset. A valid shared offset removes this file's
 *      cold-start lag without moving its GPS tail beyond the video.
 *   3. Lone clip (no trustworthy run offset): self-calibrate the filename TZ
 *      from this file's own delta to firstGps (snapped to the 15-min grid) and
 *      accept only if the window contains the GPS - rejects a clock drifted by
 *      more than a clip length.
 *   4. firstGps, accepted with its fix-delay error, when nothing named fits.
 *
 * mvhd semantics: start vs finalize. ISOBMFF spec says mvhd.creation_time is
 * "when the moov atom was created". Some cameras write it at the START of
 * recording (70mai), others at FINALIZATION (Vantrue, GoPro) - a durationSec
 * difference. Both are emitted as candidates (start first), so the validator
 * picks the right semantics instead of us guessing the vendor.
 *
 * WITHOUT GPS - no own calibrator, so reuse the camera's estimates,
 * most-trusted first: mvhd + vendor TZ, then mvhd corroborated by the filename
 * and interpreted as the user's local clock, then mvhd as-is, then filename +
 * the run PRECISE offset (so a no-GPS sibling channel lands on the SAME t=0 as
 * its GPS-bearing front sibling - 70mai-mc carries GPS only on the front), then
 * filename + 15-min-snapped vendor TZ, then filename as the user's local clock,
 * then mtime. Per-fingerprint (not global) - a global median locks onto the
 * larger group's TZ in a mixed ingest (70mai + NMEA from another zone) and is
 * wrong for the rest.
 */
/** Snap a (claim - firstGps) delta to the 15-min TZ grid. */
function snapTz(deltaSec: number): number {
    return Math.round(deltaSec / TZ_SNAP_SEC) * TZ_SNAP_SEC;
}

/** Interprets UTC fields as a wall clock in the browser's local zone. */
export function localUnixFromNaiveClock(naiveUnixSec: number): number {
    const clock = new Date(naiveUnixSec * 1000);
    return (
        new Date(
            clock.getUTCFullYear(),
            clock.getUTCMonth(),
            clock.getUTCDate(),
            clock.getUTCHours(),
            clock.getUTCMinutes(),
            clock.getUTCSeconds(),
            clock.getUTCMilliseconds(),
        ).getTime() / 1000
    );
}

/** Only a corroborating filename establishes whether the container's clock
 * names the start or end of a recording in the same local time scale. */
function corroboratedCameraClockStart(
    createdNaiveSec: number,
    filenameNaiveSec: number,
    durationSec: number,
    isTimelapse: boolean,
    wallDurationSec: number | null,
): { naiveStartSec: number; source: StartSource } | null {
    const delta = createdNaiveSec - filenameNaiveSec;
    // Keep the container's sub-second precision. The dur/2 floor prevents
    // short start-stamped clips from looking like finalize-stamped recordings.
    if (delta >= durationSec / 2 && Math.abs(delta - durationSec) <= MVHD_FINALIZE_TOLERANCE_SEC) {
        return { naiveStartSec: createdNaiveSec - durationSec, source: "mp4" };
    }
    // A time-lapse with a derived wall span retains the filename start.
    if (isTimelapse && wallDurationSec !== null) {
        return { naiveStartSec: filenameNaiveSec, source: "name" };
    }
    if (Math.abs(delta) <= MVHD_FINALIZE_TOLERANCE_SEC) {
        return { naiveStartSec: createdNaiveSec, source: "mp4" };
    }
    return null;
}

function explicitCameraTimezone(offset: number | null | undefined): number | null {
    return offset != null && Number.isFinite(offset) ? offset : null;
}

/**
 * Lazily yields mvhd t=0 candidates for a clip that HAS a GPS fix, for
 * deriveStartUtc to validate against the GPS window. The container creation_time
 * carries a start-vs-finalize ambiguity (some cameras stamp it at recording
 * start - 70mai - others at finalization - Vantrue/GoPro), so BOTH readings are
 * emitted (start first) and the window check picks the one whose window actually
 * contains the GPS. Each self-calibrates its TZ from its own mvhd-minus-firstGps
 * delta, so only the GPS fix delay stays in the residual.
 *
 * The filename is handled separately in deriveStartUtc because it uses the
 * run-measured clock offset and has no start/finalize ambiguity.
 *
 * Ordering: the fleet TZ (per-fingerprint median, when measured) comes FIRST,
 * then the per-file self-calibration. The self-calibrated snap folds THIS clip's
 * GPS residual into snapTz(mvhd - firstGps): the fix delay on a cold start, or a
 * GPS track that ends early (tunnel/garage at the clip end). On a clip longer
 * than half the 15-min grid (>7.5 min - 10-min loop options, GoPro chapters) that
 * residual can cross the 450s snap midpoint and mis-round by a full 900s, tearing
 * the clip ~5 min out of its trip. The fleet median carries no per-file residual,
 * so trying it first pre-empts the mis-snap whenever sibling files measured it;
 * a lone clip (fleetTzSec null) falls straight through to self-calibration.
 *
 * Why still snap each self-calibrated candidate separately instead of one shared
 * TZ: under finalize semantics the raw (mvhd - firstGps) delta folds in
 * durationSec, so deriving start- and finalize-TZ independently keeps the clip
 * length out of the rounding for the semantics each candidate represents.
 *
 * All candidates go through the SAME gpsFitsVideoWindow check in the caller: a
 * wrong fleet TZ is off by a full 900s grid step, far past the 5s window
 * tolerance, so it simply fails and control falls through - never anchors blindly.
 */
function* mvhdStartCandidates(
    createdUtc: Date,
    firstGpsUnix: number,
    durationSec: number,
    fleetTzSec: number | null,
): Generator<{ startUtc: number; source: StartSource }> {
    const mvhdNaive = createdUtc.getTime() / 1000;
    // Fleet TZ first (see above): residual-free, resolves the >7.5min mis-snap.
    if (fleetTzSec !== null) {
        // mvhd as recording start (70mai semantics).
        yield { startUtc: mvhdNaive - fleetTzSec, source: "mp4" };
        // mvhd as file finalization (Vantrue/GoPro): start = mvhd - tz - duration.
        yield { startUtc: mvhdNaive - fleetTzSec - durationSec, source: "mp4" };
    }
    // Per-file self-calibration (lone clip, or the fleet candidates missed the
    // GPS window). mvhd as recording start (70mai semantics).
    yield { startUtc: mvhdNaive - snapTz(mvhdNaive - firstGpsUnix), source: "mp4" };
    // mvhd as file finalization (Vantrue/GoPro semantics): start = mvhd - tz - duration.
    const tzFinalize = snapTz(mvhdNaive - durationSec - firstGpsUnix);
    yield { startUtc: mvhdNaive - tzFinalize - durationSec, source: "mp4" };
}

/** Where a recording starts on the UTC axis, and what the estimate rests on. */
export interface StartAnchor {
    startUtc: number;
    source: StartSource;
    /** Every reading of the container stamp missed the file's GPS window. */
    mvhdRejected?: boolean;
    /**
     * The anchor is the camera's own clock with nothing to calibrate it: a
     * file name, container stamp or file time read in the viewer's zone (the
     * container stamp as UTC), with no GPS in the file or its siblings. The
     * time on screen is then exactly what that clock showed.
     */
    isCameraClockOnly?: boolean;
}

export function deriveStartUtc({
    file,
    fingerprint: _fingerprint,
    createdUtc,
    durationSec,
    records,
    fingerprintTz,
    parseFilenameLocalTime,
    preciseFilenameOffsetSec,
    embeddedStartUtcHint,
    isTimelapse,
    wallDurationSec,
    cameraTimezoneOverrideSec,
}: DeriveStartUtcArgs): StartAnchor {
    // Window span the clip's GPS may legitimately cover: the wall span for a
    // time-lapse clip, the video duration otherwise.
    const windowSpanSec = wallDurationSec ?? durationSec;
    // Cold-start records (timeUnsynced) carry a placeholder clock - using them
    // here threw the file onto 1970. Take the first/last record with a real
    // GPS time; if a file is entirely inside the cold-start window, firstGps is
    // null and we fall through to mvhd / filename below.
    const firstSynced = firstSyncedRecord(records);
    const firstGpsUnix = firstSynced ? firstSynced.unixSeconds : null;

    // An explicit zone makes the filename a deliberate clock claim, rather
    // than another inference to calibrate from GPS. Use matching container
    // precision when its start/finalize semantics are corroborated. Without a
    // filename, retain the independent UTC/metadata priority below: a user zone
    // alone cannot prove that an unknown container stores local wall time.
    const timezoneOverride = explicitCameraTimezone(cameraTimezoneOverrideSec);
    if (timezoneOverride !== null) {
        const name = parseFilenameLocalTime(file);
        if (name !== null) {
            const filenameNaiveSec = name.getTime() / 1000;
            const clock =
                createdUtc !== null
                    ? corroboratedCameraClockStart(
                          createdUtc.getTime() / 1000,
                          filenameNaiveSec,
                          durationSec,
                          isTimelapse,
                          wallDurationSec,
                      )
                    : null;
            return {
                startUtc: (clock?.naiveStartSec ?? filenameNaiveSec) - timezoneOverride,
                source: clock?.source ?? "name",
            };
        }
    }

    // 0. Embedded hint - GPS extractor ties wall-clock to media-time 0
    //    directly (RVMI tReV). Skips mvhd inference, which is wrong for
    //    derivative files like RegistratorViewer fragments (they carry the
    //    parent's mvhd.creation_time, so gpsFitsVideoWindow fails and the
    //    code below would fall back to firstGps + GPS-fix delay).
    if (embeddedStartUtcHint !== null) {
        return { startUtc: embeddedStartUtcHint, source: "embedded" };
    }

    // Validate inferred anchors against this file's GPS window; neighboring
    // recordings may carry a different filename-clock offset.
    if (firstGpsUnix !== null) {
        // lastSyncedRecord (not records[last]) so a synced run that ends with a
        // few trailing unsynced rows still uses a real time for the window end.
        const lastGpsUnix = (lastSyncedRecord(records) ?? firstSynced!).unixSeconds;

        // mvhd first (when present): a precise container creation_time, validated
        // against the GPS window to resolve its start/finalize ambiguity. Does not
        // apply to cameras that write no usable mvhd (70mai) - those fall straight
        // to the filename below.
        if (createdUtc !== null) {
            // Fleet mvhd TZ (per-fingerprint median) disambiguates a long clip
            // whose GPS residual would mis-snap the per-file self-calibration; the
            // window check below still guards a wrong fleet value. See
            // mvhdStartCandidates.
            const fleetTzSec = fingerprintTz?.mvhdTzSec ?? null;
            for (const candidate of mvhdStartCandidates(createdUtc, firstGpsUnix, windowSpanSec, fleetTzSec)) {
                if (gpsFitsVideoWindow(firstGpsUnix, lastGpsUnix, candidate.startUtc, windowSpanSec)) {
                    return candidate;
                }
            }
        }

        // Every mvhd reading missed the GPS window - reported to the caller, which
        // aggregates it per fingerprint (see the tripwire in
        // rederiveStartUtcForCandidates). A container stamp that cannot be
        // reconciled with the track it ships with means one of the two clocks
        // lies about its zone, and the anchors below then silently disagree
        // between GPS-bearing and GPS-less clips of the same drive.
        const mvhdRejected = createdUtc !== null;

        // A shared offset can recover the start before this file's first fix,
        // provided its own GPS window supports that offset.
        const localDate = parseFilenameLocalTime(file);
        if (localDate !== null) {
            const nameNaive = localDate.getTime() / 1000;
            if (preciseFilenameOffsetSec !== null) {
                const anchored = nameNaive - preciseFilenameOffsetSec;
                // A first-fix-only check accepts an early anchor when a nearby
                // clip's clock differs. Check the tail too; the window tolerance
                // still allows ordinary sidecar overshoot and rounding.
                if (
                    gpsFitsVideoWindow(firstGpsUnix, lastGpsUnix, anchored, windowSpanSec) &&
                    firstGpsUnix <= anchored + windowSpanSec + GPS_WINDOW_TOLERANCE_SEC
                ) {
                    return { startUtc: anchored, source: "name", mvhdRejected };
                }
            }
            // No (trustworthy) fleet offset - a lone clip cannot separate a large
            // clock offset from a long GPS lock. Self-calibrate the TZ from this
            // file's own delta and accept only if the window actually contains the
            // GPS - so a filename clock drifted by more than a clip length is
            // rejected.
            const selfCalibrated = nameNaive - snapTz(nameNaive - firstGpsUnix);
            if (gpsFitsVideoWindow(firstGpsUnix, lastGpsUnix, selfCalibrated, windowSpanSec)) {
                return { startUtc: selfCalibrated, source: "name", mvhdRejected };
            }
        }

        // No camera-clock anchor placed the GPS window (no mvhd/filename, or both
        // lied by more than a clip length). firstGps is the only ground truth
        // left; accept its fix-delay error.
        return { startUtc: firstGpsUnix, source: "gps", mvhdRejected };
    }

    // WITHOUT GPS: no calibrator, fall back to per-fingerprint TZ estimates
    // (median over sibling files that had GPS), most-trusted first.
    const filenameLocalDate = parseFilenameLocalTime(file);
    if (createdUtc !== null) {
        const createdNaiveSec = createdUtc.getTime() / 1000;
        // The container and filename clocks may use different zones on
        // honest-UTC-mvhd firmware, so only the mvhd estimate applies here.
        // A finalize stamp names the clip's end; anchoring there would put the
        // clip on top of the next one on its channel.
        if (fingerprintTz?.mvhdTzSec != null) {
            const stampedSpanSec = fingerprintTz.mvhdStamp === "finalize" ? windowSpanSec : 0;
            return { startUtc: createdNaiveSec - fingerprintTz.mvhdTzSec - stampedSpanSec, source: "mp4" };
        }
        if (filenameLocalDate !== null) {
            const filenameNaiveSec = filenameLocalDate.getTime() / 1000;
            // A same-clock filename proves that mvhd carries camera-local fields
            // despite the UTC-shaped container value. With no explicit zone,
            // interpret those fields in the browser's zone like filename-only
            // fallback. Honest-UTC mvhd with a local filename does not match.
            const clock = corroboratedCameraClockStart(
                createdNaiveSec,
                filenameNaiveSec,
                durationSec,
                isTimelapse,
                wallDurationSec,
            );
            if (clock) {
                return {
                    startUtc: localUnixFromNaiveClock(clock.naiveStartSec),
                    source: clock.source,
                    isCameraClockOnly: true,
                };
            }
        }
        // Without corroboration, the container stamp still outranks filename
        // guesses, even though local-as-UTC firmware may be off by hours.
        return { startUtc: createdNaiveSec, source: "mp4", isCameraClockOnly: true };
    }
    if (filenameLocalDate !== null) {
        const filenameNaiveSec = filenameLocalDate.getTime() / 1000;
        // A GPS-less channel must use its GPS sibling's precise run offset;
        // rounding it to the camera zone would separate synchronized frames.
        const offsetSec = preciseFilenameOffsetSec ?? fingerprintTz?.filenameTzSec;
        if (offsetSec != null) return { startUtc: filenameNaiveSec - offsetSec, source: "name" };
        return { startUtc: localUnixFromNaiveClock(filenameNaiveSec), source: "name", isCameraClockOnly: true };
    }
    // Last resort - mtime minus duration. On 70mai x800 mtime can be off by hours;
    //    the UI marks this source as unreliable.
    const mtimeMs = knownFileMtime(file.file);
    // A recording with no time at all starts, rather than ends, at the epoch:
    // stable across rebuilds, and its note anchors and markers stay within the
    // non-negative times that persisted annotations accept.
    if (mtimeMs === null) return { startUtc: 0, source: "mtime" };
    // A card's file times are the camera's clock, read in the viewer's zone.
    return { startUtc: mtimeMs / 1000 - durationSec, source: "mtime", isCameraClockOnly: true };
}

/**
 * Re-anchors GPS records whose clock was not synced (`timeUnsynced`) onto the
 * owning video's window. The position is real; only the time is a placeholder
 * written before the chip decoded satellite time. Cold start always precedes
 * the first real fix (the clock syncs once and stays), so unsynced rows map to
 * [startUtc, windowEnd): windowEnd is the first synced record's time on a mixed
 * file, or startUtc+durationSec on a file fully inside the cold-start window.
 * Points are spread evenly and stay strictly before the first synced row, so
 * the bucket remains sorted, the map track renders, and the player can bind a
 * record to playback time (frame.startUtc + offset). When every unsynced record
 * carries a trustworthy per-record relative offset (`relStartSeconds`), they are
 * placed at startUtc+offset instead of evenly - accurate across cold-start /
 * mid-file GPS gaps that even spacing would smear. Each record's
 * `unsyncedTimePlacement` states which of these placed it, so consumers that
 * read speed from the times do not re-derive the rule.
 *
 * Mutates `unixSeconds` in place; the `timeUnsynced` flag stays set (the time
 * is now an approximation tied to the video clock, still not a GPS time
 * source), so a later deriveStartUtc / TZ pass keeps ignoring it and a re-run
 * with the same startUtc reproduces the same times. No-op when nothing is
 * unsynced.
 */
export function reanchorUnsyncedTimes(records: GpsRecord[], startUtc: number, durationSec: number): void {
    const idx: number[] = [];
    for (let i = 0; i < records.length; i++) {
        if (records[i]!.timeUnsynced) idx.push(i);
    }
    if (idx.length === 0) return;

    const dur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
    const firstSynced = firstSyncedRecord(records);
    let windowEnd = firstSynced ? firstSynced.unixSeconds : startUtc + dur;
    // Guard against an empty/inverted window (zero-duration index, or a synced
    // record earlier than the derived start due to clock skew): fall back to the
    // duration window, then a 1s sentinel, so the spacing stays monotonic.
    if (windowEnd <= startUtc) windowEnd = startUtc + (dur > 0 ? dur : 1);

    const span = windowEnd - startUtc;
    const n = idx.length;

    // Offset path: if EVERY unsynced record carries a trustworthy per-record
    // relative offset (relStartSeconds, e.g. the 70mai Pro `GPS ` box `seconds`
    // field), place each at startUtc+offset instead of spreading evenly. This is
    // accurate on clips with a cold-start or mid-file GPS gap, where even spacing
    // would smear the surviving fixes across the whole window. Offsets are
    // monotonic non-decreasing, so clamping into [startUtc, windowEnd) keeps the
    // bucket sorted and strictly before any synced row. Deterministic in startUtc
    // -> still idempotent. Falls through to even spacing if any offset is missing
    // (mixed sources, or formats without per-record time).
    const allHaveOffsets = idx.every((i) => Number.isFinite(records[i]!.relStartSeconds));
    if (allHaveOffsets) {
        // Keep the last point a hair below windowEnd so a synced row (if any)
        // stays strictly last; tiny relative to the window, never below 0.
        const epsilon = Math.min(0.5, span / 1000);
        for (const i of idx) {
            const record = records[i]!;
            const t = startUtc + (record.relStartSeconds as number);
            const isInsideWindow = t >= startUtc && t < windowEnd;
            record.unixSeconds = isInsideWindow ? t : t < startUtc ? startUtc : windowEnd - epsilon;
            // A pinned record shares its time with its neighbours, so its
            // spacing no longer measures elapsed time.
            record.unsyncedTimePlacement = isInsideWindow ? "offset" : "clamped";
        }
        return;
    }

    for (let k = 0; k < n; k++) {
        // Center each point in its 1/n slice - strictly inside (startUtc, windowEnd).
        const record = records[idx[k]!]!;
        record.unixSeconds = startUtc + ((k + 0.5) * span) / n;
        record.unsyncedTimePlacement = "spread";
    }
}

/**
 * Subtracts the fleet-measured local-as-UTC clock offset from the record axis
 * so records carry true UTC. Evidence is per-file
 * (VideoCandidate.localClockOffsetHintSec - the cold-start clock jump, see
 * primitives/freegps.ts) but the correction is per FINGERPRINT: most clips
 * never catch a GPS fix mid-file, so they inherit the lower median of their
 * siblings' measurements.
 *
 * Idempotent by construction: each record carries how much has already been
 * subtracted (GpsRecord.localClockOffsetAppliedSec), so re-running the sweep
 * - or visiting a record twice through candidates and gpsLog buckets that
 * share the objects - applies only the delta. Late evidence (a cold-start
 * clip becoming ready after its siblings shifts everything by the difference on
 * the next sweep.
 *
 * A fingerprint with no evidence in this call is left untouched. Progressive
 * per-trip refinement may not include the sibling that measured the offset;
 * resetting to zero would temporarily corrupt an already-correct record axis.
 * A shift can therefore only be replaced by new evidence, never withdrawn.
 *
 * Scoped to candidates whose GPS came from the extractor family that
 * produces the hints ("freegps"): the offset describes THAT firmware's clock,
 * and records from an unrelated source on the same fingerprint (a GPX
 * sidecar with honest UTC) must not inherit it. The scope is per CANDIDATE,
 * so a sidecar merged onto a file that already parsed as freegps rides along
 * - records carry no source tag to filter on.
 *
 * One offset per fingerprint for the whole dump: a set spanning the camera's
 * own DST re-sync gets the majority cluster's value on both sides, same
 * exposure as the TZ estimate (see displayTzSec).
 */
function applyLocalClockCorrections(candidates: readonly VideoCandidate[]): void {
    const hintsByFingerprint = new Map<string, number[]>();
    for (const c of candidates) {
        if (c.localClockOffsetHintSec === null) continue;
        let bucket = hintsByFingerprint.get(c.fingerprint);
        if (!bucket) {
            bucket = [];
            hintsByFingerprint.set(c.fingerprint, bucket);
        }
        bucket.push(c.localClockOffsetHintSec);
    }
    if (hintsByFingerprint.size === 0) return;

    const offsetByFingerprint = new Map<string, number>();
    for (const [fingerprint, hints] of hintsByFingerprint) {
        hints.sort((a, b) => a - b);
        // Lower median (an observed element) - same reasoning as
        // snappedMedianTz: an even-count average could land between two
        // real measurements on a value belonging to neither.
        offsetByFingerprint.set(fingerprint, hints[(hints.length - 1) >> 1]!);
    }

    let movedRecords = 0;
    for (const c of candidates) {
        if (!c.appliedExtractors.includes("freegps")) continue;
        const desired = offsetByFingerprint.get(c.fingerprint);
        if (desired === undefined) continue;
        for (const record of c.records) {
            if (record.externalTrack || record.timeAssociation) continue;
            const applied = record.localClockOffsetAppliedSec ?? 0;
            if (applied === desired) continue;
            record.unixSeconds += applied - desired;
            if (desired === 0) delete record.localClockOffsetAppliedSec;
            else record.localClockOffsetAppliedSec = desired;
            movedRecords++;
        }
    }
    // The whole record axis just moved by hours, and a wrong offset surfaces
    // as wrong dates everywhere at once - this line is what tells a bug report
    // apart from a camera that really sits in that zone. Only on an actual
    // shift: the sweep re-runs per indexing batch and is a no-op after the
    // first one.
    if (movedRecords > 0) {
        log.info("local-as-UTC clock correction", {
            offsetsSec: [...offsetByFingerprint.values()],
            records: movedRecords,
        });
    }
}

const DAY_SEC = 86_400;

/** GPS records of one clip between two date slips, with the camera-clock
 *  offset their own date implies. */
interface DateSlipSegment {
    records: GpsRecord[];
    offsetSec: number;
}

/** The record time as its source wrote it, before any date slip correction. */
function dateSlipRawUnix(record: GpsRecord): number {
    return record.unixSeconds + (record.gpsDateSlipAppliedSec ?? 0);
}

/**
 * Splits one clip's synced records, in raw time order, where consecutive raw
 * times jump by a day.
 * A clip recorded across the firmware's midnight carries both dates, so each
 * side needs its own correction. The first segment keeps the clip offset; a
 * later one shifts by the days its records lost or gained.
 */
function splitAtDateSlips(records: readonly GpsRecord[], clipOffsetSec: number): DateSlipSegment[] {
    const segments: DateSlipSegment[] = [{ records: [records[0]!], offsetSec: clipOffsetSec }];
    for (let i = 1; i < records.length; i++) {
        const stepSec = dateSlipRawUnix(records[i]!) - dateSlipRawUnix(records[i - 1]!);
        const stepDays = Math.round(stepSec / DAY_SEC);
        const current = segments[segments.length - 1]!;
        if (Math.abs(stepDays) === 1 && Math.abs(stepSec - stepDays * DAY_SEC) <= CLOCK_OFFSET_OUTLIER_BOUND_SEC) {
            segments.push({ records: [records[i]!], offsetSec: current.offsetSec - stepDays * DAY_SEC });
        } else {
            current.records.push(records[i]!);
        }
    }
    return segments;
}

/**
 * Moves GPS records by one day when their date disagrees with the camera clock
 * by exactly that much. A camera's zone cannot change by a day between clips
 * minutes apart, but firmware that converts the receiver's UTC into a fixed
 * zone without carrying the date (a Mangoal card: UTC+8 time of day on the UTC
 * date) jumps by one where that zone passes midnight. Left alone, such clips
 * self-calibrate a zone a day away and their trips list under the wrong date.
 * A clip recorded across that moment holds both dates, so the shift is chosen
 * per segment between jumps, not per clip.
 *
 * The majority side wins: each clip votes with the date of its earliest raw
 * record time (lower median, as in snappedMedianTz). Not its first record: the
 * GPS log sorts records by raw time, so a clip recorded across a backward jump
 * lists its end first, and after a correction or a log rebuild the order
 * changes again. Its absolute UTC is unknowable from these clocks, but every
 * clip then agrees with the filename and OSD clock. Only a clean one-day
 * remainder within CLOCK_OFFSET_OUTLIER_BOUND_SEC is a date slip; other gaps
 * are other faults. Sidecar logs, external tracks and unsynced placeholders
 * keep their own clocks, and so does a clip whose container ties its first
 * frame to UTC: deriveStartUtc starts it there, and moving its GPS toward the
 * filename date would pull the track off its own footage.
 *
 * The vote reads the raw record times and the shift is set, not added,
 * through GpsRecord.gpsDateSlipAppliedSec. A sweep over a subset may pick
 * another majority, but the next sweep over the full set restores the result
 * of a single pass, whatever order the clips or their records arrived in.
 * A moved clip's records are sorted again, since every reader expects them in
 * time order.
 */
function applyGpsDateSlipCorrections(
    candidates: readonly VideoCandidate[],
    parseFilenameLocalTime: (file: VendorFile) => Date | null,
): void {
    // Separate voting from applying without consulting prior-pass hasStaleGps:
    // progressive batches that flip the majority date must still shift frozen
    // tail clips alongside their advancing predecessors. Exclude only
    // non-advancing clips whose raw timestamp repeats across distinct recording
    // moments (frozen buffers) so independent 1-point clips still vote.
    const evidenceByCamera = new Map<
        string,
        {
            nameMs: number;
            firstRaw: number;
            lastRaw: number;
            offsetSec: number;
            advancing: boolean;
            segments: DateSlipSegment[];
        }[]
    >();
    for (const candidate of candidates) {
        if (realEmbeddedStartUtcHint(candidate) !== null) continue;
        const records = withoutSpoofedRecords(candidate)
            .filter((record) => !record.externalTrack && !record.timeAssociation && !record.timeUnsynced)
            .sort((a, b) => dateSlipRawUnix(a) - dateSlipRawUnix(b));
        const nameTime = parseFilenameLocalTime(candidate);
        if (records.length === 0 || nameTime === null) continue;
        const firstRaw = dateSlipRawUnix(records[0]!);
        const lastRaw = dateSlipRawUnix(records[records.length - 1]!);
        const offsetSec = nameTime.getTime() / 1000 - firstRaw;
        pushToBucket(evidenceByCamera, candidateGroupingKey(candidate), {
            nameMs: nameTime.getTime(),
            firstRaw,
            lastRaw,
            offsetSec,
            advancing: lastRaw > firstRaw,
            segments: splitAtDateSlips(records, offsetSec),
        });
    }
    // Channels may share record objects; the first clip to claim a record
    // decides its shift for this sweep.
    const desiredByRecord = new Map<GpsRecord, number>();
    for (const evidence of evidenceByCamera.values()) {
        const momentsByRaw = new Map<number, Set<number>>();
        const noteRawMoment = (rawUnix: number, nameMs: number): void => {
            let moments = momentsByRaw.get(rawUnix);
            if (!moments) {
                moments = new Set();
                momentsByRaw.set(rawUnix, moments);
            }
            moments.add(nameMs);
        };
        for (const entry of evidence) {
            noteRawMoment(entry.firstRaw, entry.nameMs);
            if (entry.lastRaw !== entry.firstRaw) noteRawMoment(entry.lastRaw, entry.nameMs);
        }
        const voters = evidence.filter(
            (entry) => entry.advancing || (momentsByRaw.get(entry.firstRaw)?.size ?? 0) <= 1,
        );
        const votePool = voters.length > 0 ? voters : evidence;
        const offsets = votePool.map((entry) => entry.offsetSec).sort((a, b) => a - b);
        const centerSec = offsets[(offsets.length - 1) >> 1]!;
        for (const { segments } of evidence) {
            for (const segment of segments) {
                const slipDays = Math.round((segment.offsetSec - centerSec) / DAY_SEC);
                const isSlip =
                    Math.abs(slipDays) === 1 &&
                    Math.abs(segment.offsetSec - centerSec - slipDays * DAY_SEC) <= CLOCK_OFFSET_OUTLIER_BOUND_SEC;
                // The offset is camera clock minus GPS: an offset a day below
                // the center means a GPS date a day ahead, which loses that day.
                const desiredSec = isSlip ? -slipDays * DAY_SEC : 0;
                for (const record of segment.records) {
                    if (!desiredByRecord.has(record)) desiredByRecord.set(record, desiredSec);
                }
            }
        }
    }
    let movedRecords = 0;
    for (const [record, desiredSec] of desiredByRecord) {
        const appliedSec = record.gpsDateSlipAppliedSec ?? 0;
        if (appliedSec === desiredSec) continue;
        record.unixSeconds += appliedSec - desiredSec;
        if (desiredSec === 0) delete record.gpsDateSlipAppliedSec;
        else record.gpsDateSlipAppliedSec = desiredSec;
        movedRecords++;
    }
    // Checked on every sweep, not only after a move: a rebind hands a clip a
    // fresh copy of its records in the log's raw-time order.
    for (const candidate of candidates) {
        if (candidate.records.some((record) => record.gpsDateSlipAppliedSec !== undefined)) {
            candidate.records.sort((a, b) => a.unixSeconds - b.unixSeconds);
        }
    }
    if (movedRecords > 0) log.info("gps date slip correction", { records: movedRecords });
}

/**
 * Re-derives startUtc/startSource for every candidate from its CURRENT
 * createdUtc + records: estimates per-fingerprint TZ and the precise clock
 * offset from this same set first, then runs deriveStartUtc per file and
 * re-anchors its cold-start records onto the now-known video window. Mutates the
 * candidates in place; does NOT regroup - the caller decides whether to rebuild
 * trips.
 *
 * Single source of truth for both per-trip refinement and the closing global
 * sweep. Calling it after metadata or GPS arrives replaces provisional clock
 * evidence before trip boundaries are reconciled. The optional clock-inference
 * classifier only admits ambiguous filename families to the evidence gate; a
 * plausible wall span is still required before their mode changes.
 */
export function rederiveStartUtcForCandidates(
    candidates: readonly VideoCandidate[],
    parseFilenameLocalTime: (file: VendorFile) => Date | null,
    canInferTimelapseFromClock: (file: VendorFile) => boolean = () => false,
    spoofAnchorPool?: readonly VideoCandidate[],
): void {
    // Restore true UTC on the record axis FIRST: every estimate below
    // (TZ medians, precise clock offsets, GPS windows) reads record times,
    // and local-as-UTC records would bake the camera zone into all of them.
    applyLocalClockCorrections(candidates);

    // The filename registry is pure but regex/date-heavy and this sweep asks it
    // several times through independent estimators. Cache by both immutable File
    // identity and relativePath because path-based techniques can distinguish two
    // VendorFile views of the same File. Map.has keeps null misses cached too.
    const filenameTimeCache = new WeakMap<File, Map<string, Date | null>>();
    const memoizedNameTime = (file: VendorFile): Date | null => {
        let byPath = filenameTimeCache.get(file.file);
        if (!byPath) {
            byPath = new Map();
            filenameTimeCache.set(file.file, byPath);
        }
        if (byPath.has(file.relativePath)) return byPath.get(file.relativePath)!;
        const parsed = parseFilenameLocalTime(file);
        byPath.set(file.relativePath, parsed);
        return parsed;
    };
    // Before any clock estimate: a clip whose GPS date slipped would otherwise
    // calibrate a zone a day away from its siblings. Spoofed fixes and clocks
    // must not feed date-slip, stale-GPS, timezone, or cadence estimators.
    markGpsSpoofCandidates(candidates, memoizedNameTime);
    const spoofedNamePaths = new WeakMap<File, Set<string>>();
    for (const candidate of candidates) {
        if (candidate.gpsSpoof?.spoofedNameNaiveSec !== null && candidate.gpsSpoof?.spoofedNameNaiveSec !== undefined) {
            let paths = spoofedNamePaths.get(candidate.file);
            if (!paths) {
                paths = new Set();
                spoofedNamePaths.set(candidate.file, paths);
            }
            paths.add(candidate.relativePath);
        }
    }
    const hasSpoofedNamePath = (file: VendorFile): boolean =>
        spoofedNamePaths.get(file.file)?.has(file.relativePath) === true;
    const realNameTime = (file: VendorFile): Date | null => (hasSpoofedNamePath(file) ? null : memoizedNameTime(file));
    applyGpsDateSlipCorrections(candidates, realNameTime);
    // Every estimate below reads the filename time as the clip's first frame.
    // A trigger-named clip with trustworthy card mtimes gets its measured start
    // instead, so GPS offsets, zone estimates and GPS-less fallbacks agree.
    const triggerStartOffsets = estimateTriggerNamedStartOffsets(candidates, realNameTime);
    const memoizedFilenameTime = (file: VendorFile): Date | null => {
        const nameTime = memoizedNameTime(file);
        const offsetSec = triggerStartOffsets.get(file.file);
        return nameTime !== null && offsetSec !== undefined
            ? new Date(nameTime.getTime() + offsetSec * 1000)
            : nameTime;
    };
    const realFilenameTime = (file: VendorFile): Date | null =>
        hasSpoofedNamePath(file) ? null : memoizedFilenameTime(file);

    const staleAnalysis = analyzeStaleGpsCandidates(candidates, realFilenameTime);
    for (const candidate of candidates) {
        candidate.hasStaleGps = staleAnalysis.stale.has(candidate);
        candidate.staleLeadingFix = staleAnalysis.staleLeadingFix.get(candidate);
    }

    const tzSamples: TzSample[] = [];
    // Dedup by File IDENTITY, not basename: two DISTINCT files can share a
    // basename (a Viofo RO/ protected copy vs its Movie/ sibling, or the same
    // folder layout on two SD cards) and keying by name would collapse them into
    // one sample, dropping a real (filename - firstGps) delta - and, below the
    // 2-file floor, suppressing the precise clock offset entirely. File-object
    // identity distinguishes physical files and survives regroups.
    const seen = new Set<File>();
    for (const c of candidates) {
        if (seen.has(c.file)) continue;
        // firstSyncedRecord, not records[0]: cold-start (timeUnsynced) rows carry
        // a placeholder clock and must not feed the TZ estimate.
        const firstSynced = firstSyncedRecord(usableCandidateRecords(c));
        if (!firstSynced) continue;
        seen.add(c.file);
        const created = realCreatedUtc(c);
        tzSamples.push({
            file: { file: c.file, relativePath: c.relativePath },
            fingerprint: candidateGroupingKey(c),
            firstGpsUnix: firstSynced.unixSeconds,
            mvhdNaiveUnix: created !== null ? created.getTime() / 1000 : null,
            durationSec: c.durationSec,
            lastGpsUnix: lastSyncedRecord(usableCandidateRecords(c))!.unixSeconds,
            isTimelapse: c.isTimelapse,
        });
    }
    const tzByFingerprint = estimateTzByFingerprint(tzSamples, realFilenameTime);
    const preciseOffsetRuns = estimatePreciseClockOffsetByFingerprint(tzSamples, realFilenameTime);

    // Wall spans first, over the WHOLE set: deriveStartUtc validates GPS
    // windows against them (a time-lapse clip's GPS covers the wall span, not
    // the video duration), and the cadence fallback needs every clip's
    // neighbors before any single clip can be judged.
    for (const c of candidates) {
        const vendorFile = { file: c.file, relativePath: c.relativePath };
        const filenameLocal = realFilenameTime(vendorFile);
        const canInferTimelapse = canInferTimelapseFromClock(vendorFile);
        c.wallDurationSec = deriveWallDurationSec({
            // Explicit markers stay authoritative. Ambiguous filename families
            // enter the same evidence gate, but become time-lapse only when a
            // real wall span survives its plausibility checks.
            isTimelapse: c.isTimelapse || canInferTimelapse,
            durationSec: c.durationSec,
            createdUtc: realCreatedUtc(c),
            records: usableCandidateRecords(c),
            filenameNaiveSec: filenameLocal !== null ? filenameLocal.getTime() / 1000 : null,
        });
        if (!c.isTimelapse && canInferTimelapse && c.wallDurationSec !== null) {
            c.isTimelapse = true;
            // Every clock-inferred time-lapse family is the background parking
            // loop. Without the mode, a "normal" filename would read as a
            // drive time-lapse in frameTripClass and the sidebar would agree.
            // Keep a more specific protected/manual classification: that says
            // why this clip was retained, while isTimelapse still supplies its
            // parking trip class and wall-clock scale.
            if (c.recordingMode === null || c.recordingMode === "normal") c.recordingMode = "parking";
        }
    }
    applyTimelapseCadenceWallSpans(candidates, realFilenameTime);

    // Per-fingerprint tally of clips whose mvhd could not be reconciled with
    // their own GPS window (see the tripwire log after the loop).
    const mvhdRejects = new Map<string, number[]>();
    const anchors = new Map<VideoCandidate, StartAnchor>();
    const recoverySamples = new Map<string, TzSample>();
    for (const c of candidates) {
        const vendorFile = { file: c.file, relativePath: c.relativePath };
        const timezoneOverride = explicitCameraTimezone(c.cameraTimezoneOverrideSec);
        const hasExplicitClock = timezoneOverride !== null && memoizedFilenameTime(vendorFile) !== null;
        if (c.hasStaleGps && !hasExplicitClock) continue;
        const scope = candidateGroupingKey(c);
        const usable = usableCandidateRecords(c);
        const first = firstSyncedRecord(usable);
        const realCreated = realCreatedUtc(c);
        const realName = realFilenameTime(vendorFile);
        const realEmbeddedHint = realEmbeddedStartUtcHint(c);
        // Keep spoofed clocks only when the clip has no real clock at all, so
        // it retains its fake startUtc for the planner; any real GPS, filename,
        // container or embedded hint hides spoofed stamps so snapTz cannot mis-anchor.
        const keepSpoofedClock =
            c.gpsSpoof !== undefined &&
            first === null &&
            realName === null &&
            realCreated === null &&
            realEmbeddedHint === null;
        const anchorFilenameTime = keepSpoofedClock ? memoizedFilenameTime : realFilenameTime;
        const derived = deriveStartUtc({
            file: vendorFile,
            fingerprint: c.fingerprint,
            createdUtc: keepSpoofedClock ? c.createdUtc : realCreated,
            durationSec: c.durationSec,
            records: keepSpoofedClock ? c.records : usable,
            fingerprintTz: tzByFingerprint.get(scope) ?? null,
            parseFilenameLocalTime: anchorFilenameTime,
            preciseFilenameOffsetSec: resolvePreciseClockOffsetForFile(
                preciseOffsetRuns,
                scope,
                vendorFile,
                anchorFilenameTime,
            ),
            embeddedStartUtcHint: keepSpoofedClock ? c.embeddedStartUtcHint : realEmbeddedHint,
            isTimelapse: c.isTimelapse,
            wallDurationSec: c.wallDurationSec,
            cameraTimezoneOverrideSec: timezoneOverride,
        });
        anchors.set(c, derived);
        const last = lastSyncedRecord(usable);
        if (
            // User preferences are not independent UTC evidence for automatic
            // recovery of another recording's clock.
            timezoneOverride === null &&
            !c.hasStaleGps &&
            realName &&
            first &&
            last &&
            last.unixSeconds > first.unixSeconds &&
            (derived.source === "mp4" || derived.source === "name")
        ) {
            const key = JSON.stringify([scope, realName.getTime()]);
            // Simultaneous channels corroborate one recording, not several.
            if (!recoverySamples.has(key) || c.channel === "front")
                recoverySamples.set(key, {
                    file: vendorFile,
                    fingerprint: scope,
                    firstGpsUnix: derived.startUtc,
                    mvhdNaiveUnix: null,
                    durationSec: c.durationSec,
                    lastGpsUnix: null,
                });
        }
    }
    const recoveryRuns = estimatePreciseClockOffsetByFingerprint([...recoverySamples.values()], realFilenameTime);
    for (const [scope, runs] of recoveryRuns) {
        recoveryRuns.set(
            scope,
            runs.filter((run) => {
                const offsets = [...recoverySamples.values()]
                    .filter((sample) => sample.fingerprint === scope)
                    .flatMap((sample) => {
                        const name = memoizedFilenameTime(sample.file)!.getTime() / 1000;
                        return name >= run.startNameUnix && name <= run.endNameUnix ? [name - sample.firstGpsUnix] : [];
                    });
                return Math.max(...offsets) - Math.min(...offsets) <= GPS_WINDOW_TOLERANCE_SEC;
            }),
        );
    }
    for (const c of candidates) {
        const scope = candidateGroupingKey(c);
        let derived = anchors.get(c);
        const timezoneOverride = explicitCameraTimezone(c.cameraTimezoneOverrideSec);
        let hasRecoveryOffset = timezoneOverride !== null && memoizedFilenameTime(c) !== null;
        if (c.hasStaleGps && !hasRecoveryOffset) {
            const name = memoizedFilenameTime(c);
            if (name !== null) {
                let offset = resolvePreciseClockOffsetForFile(recoveryRuns, scope, c, memoizedFilenameTime);
                const naive = name.getTime() / 1000;
                if (offset === null) {
                    // A loaded carryover predecessor is a direct witness whose
                    // tail ended on the stale fix. When fewer than
                    // PRECISE_OFFSET_MIN_FILES healthy clips were loaded (e.g. a
                    // few files around an incident), anchor the stale successor
                    // on its witness's calibrated clock rather than jumping to
                    // the browser's timezone. Without a witness a stale clip
                    // still requires a full recovery run.
                    const witness = staleAnalysis.carryoverWitness.get(c);
                    if (witness && explicitCameraTimezone(witness.cameraTimezoneOverrideSec) === null) {
                        const witnessAnchor = anchors.get(witness);
                        const witnessName = memoizedFilenameTime(witness);
                        if (
                            witnessAnchor &&
                            !witnessAnchor.isCameraClockOnly &&
                            witnessName !== null &&
                            Math.abs(naive - witnessName.getTime() / 1000) <= OFFSET_INHERIT_MAX_GAP_SEC
                        ) {
                            offset = witnessName.getTime() / 1000 - witnessAnchor.startUtc;
                        }
                    }
                }
                hasRecoveryOffset = offset !== null;
                derived =
                    offset !== null
                        ? { startUtc: naive - offset, source: "name" }
                        : { startUtc: localUnixFromNaiveClock(naive), source: "name", isCameraClockOnly: true };
            }
        }
        if (!derived) throw new Error("recording has no clock anchor");
        const { startUtc, source, mvhdRejected } = derived;
        c.startUtc = startUtc;
        c.startSource = source;
        c.hasUncalibratedClock = c.hasStaleGps === true && !hasRecoveryOffset;
        c.hasCameraClockOnly = derived.isCameraClockOnly === true;
        // Display-layer snapshot, not an anchor input: the UI renders
        // startUtc + this (see displayTzSec). An explicit zone wins; automatic
        // inference uses filenameTzSec because mvhd may have a different zone.
        c.cameraTzSec =
            timezoneOverride ??
            (c.hasStaleGps && !hasRecoveryOffset ? null : (tzByFingerprint.get(scope)?.filenameTzSec ?? null));
        if (mvhdRejected && c.createdUtc !== null) {
            const firstSynced = firstSyncedRecord(usableCandidateRecords(c));
            if (firstSynced) {
                let deltas = mvhdRejects.get(c.fingerprint);
                if (!deltas) {
                    deltas = [];
                    mvhdRejects.set(c.fingerprint, deltas);
                }
                deltas.push(firstSynced.unixSeconds - c.createdUtc.getTime() / 1000);
            }
        }
    }
    // Every own start is known: recover spoofed-name starts and let spoofed
    // recordings follow their anchors before placing unsynced cold-start records.
    placeGpsSpoofCandidates(candidates, spoofAnchorPool ?? candidates);
    for (const c of candidates) {
        // Now that the file's start is known, pull cold-start records (valid
        // position, unsynced clock) onto the video window - the WALL window
        // for a time-lapse clip (its records cover real seconds, not video
        // seconds). No-op when none.
        reanchorUnsyncedTimes(usableCandidateRecords(c), c.startUtc, c.wallDurationSec ?? c.durationSec);
    }

    // Tripwire for the class of bug where a camera stamps one of its two clocks
    // in local time: no mvhd reading (start, finalize, fleet-TZ) lands the
    // clip's own GPS window, so the clips carrying GPS and their GPS-less
    // siblings end up anchored by different rules and a continuous drive splits
    // into pieces. Nothing here changes an anchor - it names the camera and the
    // size of the disagreement so a diagnostics report says which clock lies.
    for (const [fingerprint, deltas] of mvhdRejects) {
        log.warn("mvhd cannot be reconciled with its own gps window", {
            fingerprint,
            files: deltas.length,
            gpsMinusMvhdSec: Math.round(snappedMedianTz(deltas) ?? 0),
        });
    }
}
