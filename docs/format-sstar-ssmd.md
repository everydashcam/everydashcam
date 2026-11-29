# SStar ssmd GPS formats

GPS embedded as a dedicated `ssmd` meta track of constant samples at ~1 Hz,
written by the SigmaStar ("SStar") firmware family. Supported dialects and
their byte layouts: `src/parsers/internal/sstar-ssmd-extract.ts`.

Neoline files use handler names `SStar Video` / `SStar Audio` / `SStarMeta`
and filenames `INF<YYYYMMDD>-<hhmmss>-<seq>-<F|R>.mp4`. iZEEKER files use
`REC<YYYYMMDD>-<hhmmss>-<seq>.mp4` in per-channel `A` / `B` folders. HP f491x
files use the same handler names and
`<HPIM|EMER><YYMMDD>-<hhmmss>-<seq><F|R>.mp4` in `Video|Emergency/<F|R>/`.

The 40-byte layout was reverse-engineered and validated against 3 real
mirror-cam clips (528 GPS samples) plus one 4K-cam day-drive clip (301
samples). The KTRX transform was independently recovered from one 180-row
real clip and checked against 18 burned-in OSD coordinate/speed observations.
That clip covers all 60 latitude-factor indices and four longitude-factor
indices; using the same table for the remaining longitude minute values is
an inference. Median haversine-vs-recorded speed error was 1.1 km/h (95th
percentile 3.9 km/h). Extractor:
`src/parsers/internal/sstar-ssmd-extract.ts` (constants live there, not here).

## Container shape

Each Neoline MP4 carries THREE `ssmd` meta tracks (all handler `meta`, sample
format `ssmd`):

1. **JPEG thumbnail** - a single sample, starts `ff d8 ff e0 ... JFIF`.
2. **GPS** - constant 40-byte samples, ~1 Hz (media timescale 90000, stts
   deltas jitter around 90000). This is the parsed track.
3. **Telemetry** - constant 12-byte samples at ~15 Hz: three little-endian
   u32-sized fields, ranges consistent with an accelerometer/G-sensor but
   the axis convention, scale and zero offset could not be verified against
   ground truth. **Unparsed** - do not decode without a calibration capture
   (a clip with known maneuvers).

HP f491x MP4s carry the same three tracks with 32-byte DDmm GPS samples and
12-byte telemetry at ~1 Hz. The thumbnail shows the burned-in OSD, including
coordinates, so fixtures must never keep it.

The `ssmd` sample-description name is multi-vendor (LigoGPS 64..1024-byte
chunks, Chigee JPEG previews, Rove 32-byte GPS + 12-byte accel). The
constant-size gate plus a first-sample dialect probe keep this extractor
disjoint from all of them. The iZEEKER file carries one constant-56 `ssmd`
meta track; its `KTRX` tag is required. See the marker in
`src/parsers/primitives/sstar-ssmd.ts`.

## GPS sample layout (40 bytes, little-endian)

| Offset | Type | Meaning | Verification |
|---|---|---|---|
| 0 | f64 | latitude, decimal degrees (NOT NMEA DDmm) | high: matches the known recording region; consecutive-fix haversine agrees with the speed field |
| 8 | f64 | longitude, same convention | high (same checks) |
| 16 | i32 | altitude-like: smooth small values on good-signal rows, drifts wildly (even negative) on poor-signal rows; -1 on no-fix | low: meters is the best fit; ruled out course and speed. Not extracted (GpsRecord has no altitude) |
| 20 | u16 | speed, km/h integer; 0xFFFF on no-fix | high: mean error 4.4 km/h vs haversine over 179 adjacent-fix pairs on the good-signal clip (raw/10 and knots candidates were off by 80+ km/h) |
| 22 | u8 | year - 1900 | high: `0x7e` = 2026 on every real row of every dialect |
| 23 | u8 | month; counted from 1 on GPS-clock rows, from 0 (C `struct tm`) on camera-clock rows | high: fits every real clip of all four cameras, see [Which clock stamped a row](#which-clock-stamped-a-row) |
| 24 | u8 x4 | day-of-month, hour, minute, second, in the clock named by the month base | high: 1 s steps between adjacent fixes; see the clock section |
| 28 | u8 | course over ground / 2 (2-degree units, 0..179); 0 also appears on clearly-moving rows = "not updated" (the extractor forward-fills it from the previous record) | high: mean circular error 1.8 deg vs movement bearing over 142 clean moving pairs |
| 29 | u8 x3 | constant `01 01 00` on fix rows; on no-fix rows bytes 28..31 are `ff 00 ff ff` | observed constant, not decoded |
| 32 | u32 | 0 before the first fix after boot, 1 from the first-fix sample onward | verified exactly (flip index == first-fix index); not decoded |
| 36 | u32 | always 0 | observed constant |

No-fix rows write the LE double 4294967295.0 (`00 00 e0 ff ff ff ef 41`)
into BOTH coordinate slots - the same sentinel value the Rove 32-byte ssmd
dialect uses for latitude only. No-fix rows are skipped silently by the
extractor (routine satellite acquisition).

Hemisphere: no N/S/E/W field in the 40 bytes; signed doubles assumed (all
real samples are N/E) - same caveat as rove-ssmd/navitel-gps0.

## KTRX GPS sample layout (56 bytes, little-endian)

The iZEEKER layout reuses bytes 16..31 of the 40-byte family for the
altitude-like value, speed, year/month, day/time, course and `01 01 00` tail. Its
coordinate slots and appended 24 bytes differ:

| Offset | Type | Meaning | Verification |
|---|---|---|---|
| 0 | f64 | encoded latitude: `lat * factor[second] / 10 + 114.712` | high: 18 independent OSD checkpoints and movement/speed cross-check |
| 8 | f64 | encoded longitude: `lon * factor[minute] / 10 + 224.222` | high for the four minute indices in the real clip; remaining indices inferred from the shared table |
| 16 | i32 | altitude-like value | not extracted |
| 20 | u16 | speed in integer km/h | high: matches OSD and trajectory |
| 22 | u8 x2 | year - 1900, month counted from 0 on every observed row (camera clock) | high: `7e 08` = September 2026 on a September 2 clip; no no-fix row available |
| 24 | u8 x4 | day-of-month, hour, minute, second | high: 1 Hz camera clock; UTC but stale in the sample |
| 28 | u8 | course / 2 | high: movement-bearing check |
| 29 | u8 x3 | `01 01 00` | observed constant |
| 32 | ASCII[16] | uppercase-hex stable identifier, likely device or session scoped | observed; always scrubbed from public fixtures |
| 48 | ASCII[4] | literal `KTRX` | strong dialect marker |
| 52 | ASCII[4] | `HHMM`, exactly repeating bytes 25..26 | exact across all 180 rows; part of the marker |

The 60-entry factor table is `SSTAR_KTRX_FACTORS` in
`src/parsers/internal/sstar-ssmd-extract.ts`; keeping the values beside the
decoder avoids a second source of truth. Direct Big-Endian (`>dd`) decoding
does not produce plausible coordinates for this sample.

## DDmm coordinate dialect

The iBOX RoadScan 2K and the HP f491x carry DDmm coordinates with the SStar
year/month, day/time and course conventions. They cannot use the equally
sized Rove decoder: Rove counts the year from 2000 at +22 and reads the speed
as knots. Compare
[ExifTool's RoveGPS decoder](https://github.com/exiftool/exiftool/blob/master/lib/Image/ExifTool/QuickTimeStream.pl).
The year byte keeps the two disjoint: 126 is 2026 for SStar and 2126 for
Rove. The shared DDmm conversion lives beside `decodeSstarSsmdRow`.

The dual-camera RoadScan carries camera identity only in its `F`/`R`
folders. Preserve that hierarchy when importing; a flat file drop cannot
recover the camera from the name. Counters advance independently per camera,
so pair by recording time, not basename or counter equality. Event clips
replace normal loop segments within the same run. Filename/path
classification lives in `src/parsers/filename/`.

Validation against the real clip's 60 fixes gives a mean speed error of
0.72 km/h against successive positions; interpreting the speed as knots
raises it to 33.10 km/h. The doubled course byte agrees with movement
bearing to about 1.7 degrees on moving pairs. The GPS clock advances once
per second and agrees with the filename's local clock at UTC+3 within a
second. The shared REC date anchor therefore applies.

The samples establish active fixes in the northern/eastern hemispheres and
dual-coordinate no-fix sentinels. On loss of fix, the DDmm clock switches to
the local RTC; omit those rows from the UTC track. Signed DDmm for
southern/western positions remains defensive, without real sample validation.
The sibling `SS GSNR` track contains integer triples, but their units and
mounting axes are unverified. Do not decode it without a calibration capture.

### HP f491x

Ten real clips (five front/rear pairs, 570 rows, all with a fix) share the
RoadScan byte layout, but every row is stamped by the camera clock: the month
counts from 0 and the time is local (UTC+7, a daytime drive at 14:22, in
agreement with the burned-in OSD). Against the filename the row clock starts
0 s off on the first two pairs and drifts to 3 s behind on the fifth. Read as
UTC, these rows would pass the TZ-grid check as a UTC+0 camera, so the
extractor never takes absolute time from camera-clock rows; it emits them on
media time and the filename anchors the clip. Front and rear files carry
identical rows.

Speed is integer km/h: the per-clip mean error against successive positions
stays below 1.1 km/h, and the OSD's 19 km/h at 14:22:50 matches that second's
row. The doubled course byte agrees with movement bearing to 1.0 degree on
average over 154 moving pairs. No no-fix row was observed, so the HP no-fix
convention is assumed to match the RoadScan sentinel rows.

## Which clock stamped a row

Bytes 22..27 are a calendar date and time: year - 1900, month, day, hour,
minute, second. The month base tells which clock wrote them. Rows stamped by
the GPS receiver count months from 1; rows stamped by the camera's own clock
use the C `struct tm` base and count from 0. Every real clip fits:

| Camera | Local date | GPS-clock rows | Camera-clock rows |
|---|---|---|---|
| Neoline mirror | 2026-05-20 | `7e 05`, fix rows, UTC | `7e 04`, no-fix rows, local |
| Neoline 4K | 2026-07-25 | `7e 07`, fix rows, UTC | `7e 06`, no-fix rows, local |
| iBox RoadScan | 2026-09-13 | `7e 09`, fix rows, UTC | `7e 08`, no-fix rows, local |
| iZEEKER iD300 | 2026-09-02 | none | `7e 08`, fix rows, UTC 51 s ahead of the OSD |
| HP f491x | 2026-11-28 | none | `7e 0a`, fix rows, local |

Read as a 16-bit word, these bytes look like constant per-camera flags with a
fix bit, because one clip never spans two months; a decoder that matches the
word as a constant stops working when the month changes.

Only GPS-clock rows supply absolute time. Camera-clock rows carry whatever
the camera clock holds, which also named the file: the local time on no-fix
rows and on the HP, a stale UTC on the iZEEKER. The extractor keeps the
positions of camera-clock fixes on media time and lets the filename anchor
the clip; it drops no-fix rows entirely. Clock steps in a camera-clock track
(a DST change, a resync) are not receiver sync steps, so the cold-start
check below does not apply to it. That exemption needs a date anchor. A
renamed clip without a name anchor and without an mvhd date (the HP writes
creation_time = 0) cannot name its clock, so the check still runs there,
and a camera clock step inside such a clip drops the fixes before the step.
File modification time is not a substitute: after copying it often records
the copy, not the recording. A track mixing GPS-clock and camera-clock
fixes was never observed. The majority of its fixes decides its clock, so
one corrupt month byte cannot claim UTC for a camera-clock track; a tie
keeps the camera clock. A GPS-clock track skips its camera-clock rows.

## Date anchor

The month base can only be read against a known date, so the extractor anchors
each row to the calendar date of a camera filename shape (`INF<YYYYMMDD>-...`,
`REC<YYYYMMDD>-...` or `HPIM<YYMMDD>-...`, camera-local, matched at the end of
the name after dropping a browser's repeated-download suffix such as ` (1)`).
A bare date run elsewhere in a renamed file is not an anchor: a date one month
early would read a camera-clock month as a GPS-clock one and claim false UTC.
Such a file keeps its positions on media time. A clip is minutes long and
|TZ| <= 14 h, so the true UTC date is within one day of the anchor - that
invariant makes the day-of-month match unambiguous. The row's year and month
must then match that date with one of the two bases; the bases differ by one
month, so at most one of them fits. The matching itself lives in
`utcMsFromAnchoredDayTime` and `sstarRowTimeFromAnchor`,
`src/parsers/internal/sstar-ssmd-extract.ts`. An anchor that no fix row
matches is treated as untrusted (a file renamed after another clip) rather
than dropping the records. Fallback chain and the no-anchor path
(timeUnsynced, media-time pacing): `extractFromSstarSsmdTrack` in
`src/parsers/internal/sstar-ssmd-extract.ts`. The real firmware writes mvhd
creation_time = 0, so the mvhd fallback is untested in the wild.

## Cold-start caveat

The firmware can flag rows as "fix" while the GPS clock is not yet synced:
on the cold-start clip the first fixes ran ~90-105 s ahead, then jumped
backward once the clock locked, and the pre-sync positions were off by tens
of km. Another real clip carried fixes ~104 s BEHIND real time with correct
positions/speeds and no resync inside the clip at all. No in-record field
distinguishes such rows (the +32 flag flips at the first fix, i.e. before
the clock locks). Two defenses, both in `extractFromSstarSsmdTrack`
(`src/parsers/internal/sstar-ssmd-extract.ts`):

- A synced GPS clock advances WITH media time, so any clock step deviating
  from the elapsed media time beyond jitter is the sync moment (backward =
  clock ran ahead, forward excess = clock ran behind); fixes before the last
  such step are dropped into the skipped diagnostics.
- A whole-file stale clock (never resyncs) is invisible to the scan above, so
  the clip-start UTC implied by the last fix is cross-checked against the
  filename time: the difference must sit on the 15-min TZ grid within an RTC
  drift tolerance. Off-grid demotes every fix to timeUnsynced (positions and
  media offsets kept, absolute times and videoStartUtcHint dropped) - the
  time layer re-anchors the file via the filename/run-offset machinery.

## Phantom-track caveat

Under weak signal (urban canyon, night parking between high-rises) the
receiver emits fully-flagged fixes carrying a self-consistent FICTIONAL
trajectory: a parked car (verified frame-by-frame against the video) gets a
smooth 113-137 km/h track with a slowly rotating course, positions gliding
~35 m/s in agreement with the speed field, and a CORRECT GPS clock. The
firmware knows - its OSD hides the speed readout on such stretches while
still printing the (equally fictional) coordinates - but the ssmd rows are
bit-for-bit indistinguishable from good fixes, and the fabricated track is
internally consistent, so no per-row filter can catch it.

Defense is a whole-file quality gate in `extractFromSstarSsmdTrack`
(`PHANTOM_*` constants and the threshold rationale live there): a high
no-fix share plus a high share of adjacent-fix pairs whose haversine-implied
speed contradicts the recorded speed field condemns every fix in the file.
Positions and speeds are dropped; the frame-0 clock hint survives (the clock
is the one honest field - the stale-clock gate owns clock trust). The
registry treats "zero records + hint" as a positive claim, so the file does
not fall through to other extractors and the skip diagnostics survive.
Known cost: a weak-signal clip whose sparse fixes are genuine is condemned
with the same verdict. Known limitation: a phantom under a clean sky (no
no-fix rows) would pass.

## Fixtures

- Synthetic: `src/parsers/__fixtures__/sstar-ssmd/` (builder:
  `build-synthetic.mjs` next to them).
- Real-anonymized: `tests/testdata/sstar-ssmd-real-anonymized/` (40 and 56
  bytes), `src/parsers/__fixtures__/sstar-ssmd/ddmm-dual/` (RoadScan) and
  `src/parsers/__fixtures__/sstar-ssmd/ddmm-camera-clock/` (HP f491x), all
  built by `scripts/anonymize-sstar-ssmd-mp4.mjs`.
