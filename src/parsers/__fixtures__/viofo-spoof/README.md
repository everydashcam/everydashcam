# VIOFO drive through GPS spoofing - real-anonymized fixture

Front-camera recordings from a real VIOFO card. The receiver loses its signal,
reports a spoofed position with a clock in 2028, loses the signal again and
recovers. Each file is about 16 KB.

| File | GPS, second by second |
| --- | --- |
| `2026_1020_100000_F.MP4` | real |
| `2026_1020_100100_F.MP4` | real for 34 s, then lost |
| `2026_1020_100200_F.MP4` | lost, 33 spoofed fixes, lost |
| `2026_1020_100300_F.MP4` | lost for 16 s, then real with a one-second dropout |
| `2026_1020_100400_F.MP4` | real with short dropouts |
| `2026_0915_100000_F.MP4` | another day: lost, then spoofed; the container time is spoofed too, only the name is right |

**This is a condensed case.** The original stretch lasts about half an hour, and
nearly all of it has no signal at all. Those recordings are left out and the
rest moved together.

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
