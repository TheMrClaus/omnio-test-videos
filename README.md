# omnio-test-videos

A test clip for checking video playback in a browser.

| File | What it is |
|---|---|
| `clip/test-720p.mp4` | 120 s, 1280x720, 25 fps, H.264 High 8-bit, AAC-LC stereo 48 kHz, keyframe every 2 s, faststart |
| `hls/index.m3u8` | The same encode as HLS: 6 s fMP4 segments (`hls/init.mp4`, `hls/seg*.m4s`) |
| `make-clip.sh` | The ffmpeg recipe that builds both |

The picture is a generated test pattern with a running clock and frame number. The sound is a quiet
steady tone with a beep each second, so silence always means something is wrong.

## Licence

We made the clip ourselves with ffmpeg; it contains no third-party footage or audio. The clip
(`clip/` and `hls/`) is released under
[CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).
The on-screen text is drawn with DejaVu Sans Mono.
