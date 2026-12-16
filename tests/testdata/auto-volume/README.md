# Quiet and loud clip pair

Synthetic 8-second clips that join into one trip: a 1 kHz tone at about -32 dBFS,
then the same tone at full scale. They exercise automatic volume over a file
boundary. No camera footage, recorded sound or GPS.

Generated with ffmpeg, per clip (`COLOR`/`VOLUME`: `gray`/`0.16`, `navy`/`8`):

```sh
ffmpeg -f lavfi -i "color=c=COLOR:s=160x90:r=10:d=8" \
  -f lavfi -i "sine=f=1000:r=48000:d=8,volume=VOLUME" \
  -c:v libx264 -preset veryslow -g 10 -pix_fmt yuv420p -c:a aac -b:a 48k \
  -map_metadata -1 -fflags +bitexact -flags:v +bitexact -movflags +faststart \
  -shortest 20260101_1200SS.mp4
```
