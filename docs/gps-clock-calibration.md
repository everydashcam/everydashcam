# GPS clock calibration and stale-fix handling

How everydashcam aligns camera-local recording clocks (filenames and container
timestamps) to UTC GPS tracks without letting frozen or carried-over GPS fixes
poison trip boundaries.

## Why clock calibration exists

Dashcam filenames and many MP4 `mvhd` timestamps record the camera's local wall
clock without a timezone, and some firmwares omit `mvhd.creation_time` entirely
(writing `0`). GPS fixes carry UTC, so everydashcam calibrates the camera's
exact clock offset per contiguous recording run (`filenameNaive - firstGps`) in
[src/trips.ts](../src/trips.ts) (`rederiveStartUtcForCandidates`).

For a healthy clip, GPS fixes cannot arrive before recording starts:

```text
filenameNaive - firstGps = clockOffset - coldStartLag   (coldStartLag >= 0)
```

Cold-start lag only pulls `filenameNaive - firstGps` *down*, so taking the upper
envelope (`MAX`) across a run recovers the true `clockOffset` from the warmest
clips without baking cold-start lag into the whole drive.

## The stale/frozen GPS failure mode

Some dashcam firmwares keep writing embedded GPS blocks marked active (`'A'`)
after losing satellite signal (for example, when driving into an enclosed garage
or tunnel), repeating the last cached `(unixSeconds, lat, lon)` byte-for-byte
into the remainder of the current clip and across into subsequent clips.

A stale fix carried into a later clip violates `coldStartLag >= 0` in the
opposite direction (`firstGps < trueStart`) and causes two distinct failures:

1. **Run-offset poisoning:** A clip starting `k` seconds after GPS froze yields
   `delta = clockOffset + k`. Under a one-sided `MAX`, that single clip inflates
   the whole run's offset by `+k` seconds:
   - When `k` is within the per-file window tolerance, every clip in the run
     accepts the shifted anchor and the entire drive's GPS track drifts `k`
     seconds out of sync with the video.
   - When `k` exceeds the tolerance, full-GPS clips reject the poisoned offset
     and fall back to their true anchor, while the preceding clip (whose live
     GPS ended early at the freeze point) and the frozen tail clip both fit the
     `-k` shifted window. Pulling them `-k` seconds backward creates a
     wall-clock overlap with the preceding healthy clip; once the overlap
     exceeds the overlap-split tolerance, `groupTrips` splits one continuous
     drive into two trips.
2. **Per-clip anchor fallback:** Even when the run offset is uncorrupted, a clip
   whose embedded GPS is stuck earlier than its own filename window fails the
   window check in `deriveStartUtc` and falls back to `startSource = "gps"`,
   anchoring the clip on top of its predecessor instead of at its own start.

## Layered architecture

Each failure mode is handled at its own layer inside
`rederiveStartUtcForCandidates` ([src/trips.ts](../src/trips.ts)), keeping raw
parser records immutable in memory and cache:

```mermaid
flowchart TD
    raw["Raw candidate records (parser-owned, cached)"] --> local["applyLocalClockCorrections & applyGpsDateSlipCorrections"]
    local --> stale["analyzeStaleGpsCandidates (src/stale-gps.ts)"]
    stale -->|"full-clip stale"| flagFull["hasStaleGps = true"]
    stale -->|"tunnel-exit leading carryover"| flagLead["staleLeadingFix = {unixSeconds, lat, lon}"]
    flagFull --> usable["usableCandidateRecords (session view)"]
    flagLead --> usable
    stale -->|"healthy"| usable
    usable --> runEst["estimatePreciseClockOffsetByFingerprint (two-sided window consensus)"]
    runEst --> derive["deriveStartUtc (healthy & partial-prefix clips)"]
    derive --> rec["recoveryRuns -> recover hasStaleGps clips from corroborated siblings"]
```

### 1. Session-level stale-GPS verdict ([src/stale-gps.ts](../src/stale-gps.ts))

`analyzeStaleGpsCandidates` computes a session-only verdict without mutating
`candidate.records` or invalidating parser caches. Every downstream consumer
reads through `usableCandidateRecords`, which always keeps external tracks
intact and preserves raw embedded records for diagnostics.

Two complementary evidence paths identify stale embedded fixes across
non-overlapping normal recordings of the same `(sourceKey, fingerprint,
channel)`:

- **Repeated-clip rule (`hasStaleGps`):** At least `MIN_RECORDINGS`
  non-overlapping clips sharing one constant `(unixSeconds, lat, lon)` and
  corroborated by advancing container timestamps (`mvhd`, either start- or
  finalize-stamped). Covers cameras that boot into a stuck GPS buffer with no
  healthy predecessor on the card.
- **Carryover rule (`hasStaleGps` / `staleLeadingFix`):** An earlier
  non-overlapping clip on the same channel (either an advancing clip
  (`maxUnix > minUnix`) ending on tail fix `F = (unixSeconds, lat, lon)`, or a
  clip already confirmed stale on `F` by the repeated-clip rule) precedes a
  later clip that repeats `F`:
  - If the later clip's entire embedded GPS is constant `F` (garage tail,
    multi-clip underground parking), it is marked `hasStaleGps = true`.
  - If the later clip opens with uniform `F` at its earliest synced timestamp
    and then jumps past `F` to live timestamps (`secondUnix - F.unixSeconds > 1s`,
    e.g. exiting a tunnel or underground garage mid-clip), it is marked with
    `staleLeadingFix = F` so `usableCandidateRecords` withholds only the
    carried-over prefix while keeping the live track.
  - For advancing predecessors, `F` must genuinely precede the later clip's
    start beyond 1 s boundary rounding (`entryDelta - refDelta > 1s` against
    the predecessor's run reference, using the predecessor's first usable live
    timestamp `secondUnix` if its own leading fix was already withheld) so a
    healthy inclusive `[0..60]` + `[60]` boundary fix is preserved.
  - A cold predecessor understates that reference by its first-fix lag. For a
    leading prefix, the gap between `F` and the next live fix must therefore
    also cover the claimed freeze: live GPS cannot resume before the clip
    starts, while a shorter gap is a dropout after a shared boundary fix.
  - A clip the repeated-clip rule already flagged still gets its carryover
    witness from this rule, so its clock recovery does not depend on how many
    frozen clips were loaded.
  - Works even when `mvhd.creation_time` is absent (`0`), after `dedupRecords`
    collapses per-file duplicates, and for a single tail clip; when both clips
    carry `createdUtc`, their container offsets must still agree.

Once one channel of a recording is confirmed stale on a fix `F`, its
simultaneous sibling channels (`front`/`rear`/`interior`) sharing that moment
inherit `F` and decide from their own records whether the entire clip is stale
(`hasStaleGps`) or only its leading prefix (`staleLeadingFix`). Rule 2 and
sibling propagation iterate to a fixed point so a newly confirmed twin channel
also protects subsequent clips present only on that channel.

### 2. Two-sided window-consistent run offset ([src/trips.ts](../src/trips.ts))

`estimatePreciseClockOffsetByFingerprint` defends the run offset even when a
predecessor clip is missing from the loaded folder or another firmware quirk
injects an early `firstGps`:

1. **Outlier drop:** Discards deltas further than
   `CLOCK_OFFSET_OUTLIER_BOUND_SEC` from the run median.
2. **Progression filter with post-filter corroboration:** Keeps clips that show
   GPS progression: advancing within the clip (`last > first`), unknown end
   (`last === null`), a fresh single-point clip whose timestamp strictly
   advances past every earlier moment in the run, or a single-point opening
   clip whose fix advances into the next moment and sits inside its own window
   under a later plausible advancing clip's clock (preserving 2-clip cold-start
   calibration while rejecting frozen openers from an earlier drive).
   Re-enforces `PRECISE_OFFSET_MIN_FILES` *after* filtering so one cold-start
   clip cannot set the run offset alone. A run whose GPS time never advances
   emits no offset, so its files inherit a neighboring run instead.
3. **Plausible span:** Next to a realtime clip whose GPS fits its own video,
   a clip whose span exceeds `durationSec + GPS_WINDOW_TOLERANCE_SEC` is an
   unstripped stale prefix and is dropped from both the window consensus and
   the `MAX` fallback below. When no clip fits, the run is treated as an
   unmarked time-lapse and keeps every clip for `MAX`.
4. **Two-sided window consensus:** While cold-start lag constrains `offset` from
   below (`firstGps >= name - offset`), live track endpoints constrain it from
   above (`lastGps <= name - offset + durationSec`). Across timed realtime
   clips (excluding explicitly marked `isTimelapse` clips, whose `durationSec`
   is video length rather than wall span), candidate deltas are drawn
   **strictly from `timed`** and ranked by:
   - most clips fitting `gpsFitsVideoWindow`,
   - smallest total overshoot beyond `CLOCK_OFFSET_EDGE_ROUNDING_SEC` (catching
     small stale-GPS shifts that still sit inside `GPS_WINDOW_TOLERANCE_SEC`),
   - largest `offset` on ties (preserving `MAX` cold-start lag removal).

When fewer than `PRECISE_OFFSET_MIN_FILES` timed realtime samples are available
(pre-index provisional passes, all-timelapse runs, or tests without
`lastGpsUnix`), the estimator falls back to `MAX` over the remaining plausible
clips.

### 3. Per-clip anchoring and recovery ([src/trips.ts](../src/trips.ts))

- Healthy clips and `staleLeadingFix` clips anchor in `deriveStartUtc` using
  `usableCandidateRecords` and the run offset, so a tunnel-exit clip anchors at
  its true filename start and shows a clean GPS gap only during the tunnel.
- `hasStaleGps` clips skip `deriveStartUtc` and recover their start time from
  `recoveryRuns`, built exclusively from corroborated healthy clips in the same
  camera scope (`last > first` over usable records, tight offset spread across
  the run). When fewer than `PRECISE_OFFSET_MIN_FILES` healthy clips were
  loaded (for example, a few files around an incident), a stale clip with a
  loaded carryover predecessor falls back to the calibrated clock of that
  witness within `OFFSET_INHERIT_MAX_GAP_SEC` so it stays contiguous with its
  predecessor regardless of the browser timezone. Only a stale clip without
  such a predecessor falls back to the local filename clock marked
  `hasUncalibratedClock = true`.

## Key invariants and pitfalls

- **Raw records stay immutable:** Neither `analyzeStaleGpsCandidates` nor
  `usableCandidateRecords` mutates `candidate.records`. Re-running
  `rederiveStartUtcForCandidates` in any order or after progressive ingest
  batches produces identical verdicts and anchors.
- **Date-slip interaction:** `applyGpsDateSlipCorrections` does not depend on
  prior-pass `hasStaleGps`: advancing clips and independent 1-point clips vote
  for the reference date (only non-advancing clips whose raw timestamp repeats
  across distinct recording moments are excluded from voting), while the
  resulting shift applies to every clip, keeping frozen tail clips aligned with
  their predecessors across progressive batch loads.
- **Time-lapse safety:** Time-lapse clips are excluded from stale-GPS detection
  and from timed realtime window scoring (their GPS spans exceed their video
  durations), so parking time-lapse runs keep their existing calibration.
- **Multi-Hz safety:** Carryover checks require identical `(unixSeconds, lat,
  lon)` across the earliest timestamp of the successor; a moving multi-Hz clip
  whose coordinates change within the boundary second is not flagged.
