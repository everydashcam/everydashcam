# VIOFO drives through GPS spoofing - real-anonymized fixtures

Front-camera recordings from a real VIOFO card. The receiver loses its signal,
reports a spoofed position with a clock in 2028, loses the signal again and
recovers. Each file is 16 KB or less.

## One drive, and a clip from another day

| File | GPS, second by second |
| --- | --- |
| `2026_1020_100000_F.MP4` | real |
| `2026_1020_100100_F.MP4` | real for 34 s, then lost |
| `2026_1020_100200_F.MP4` | lost, 33 spoofed fixes, lost |
| `2026_1020_100300_F.MP4` | lost for 16 s, then real with a one-second dropout |
| `2026_1020_100400_F.MP4` | real with short dropouts |
| `2026_0915_100000_F.MP4` | another day: lost, then spoofed; the container time is spoofed too, only the name is right |

## A parking stop between two drives

| File | GPS, second by second |
| --- | --- |
| `2026_1021_110000_F.MP4` | real for 33 s, then lost |
| `2026_1021_110100_F.MP4` | spoofed; the 33 s clip that ends the first drive |
| `2026_1021_110139_PF.MP4` | parking mode, spoofed |
| `2026_1021_110240_F.MP4` | the second drive starts: spoofed with dropouts |
| `2026_1021_110340_F.MP4` | lost for 36 s, then real |

The test places the parking file under `Movie/Parking`, as the camera does.

## What is real

**These are condensed cases.** The original stretches last about half an hour and
an hour and a half. Most recordings between the chosen ones are left out and the
rest moved together. The pause before the parking recording is original.

- **Real:** the order and length of the real, lost and spoofed stretches, the
  spoofed clock, the spacing of the real clock, how far each container time is
  from the file name, and the `gps ` table and block layout.
- **Made up:** positions, speed, course, and the real dates and times.
- **Left out:** video, audio, and every other box.

No file here switches between real and spoofed fixes without losing the signal
in between, and no drive file has a spoofed name. Synthetic cases in
`src/gps-spoof*.test.ts` cover those.

Rebuild with [`scripts/anonymize-viofo-spoof-mp4.mjs`](../../../../scripts/anonymize-viofo-spoof-mp4.mjs)
and the original recordings, which are not published.
