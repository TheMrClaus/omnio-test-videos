# omnio-test-videos

Test files for checking video playback in a browser.

| File | What it is |
|---|---|
| `clip/test-720p.mp4` | 120 s, 1280x720, 25 fps, H.264 High 8-bit, AAC-LC stereo 48 kHz, keyframe every 2 s, faststart |
| `hls/index.m3u8` | The same encode as HLS: 6 s fMP4 segments (`hls/init.mp4`, `hls/seg*.m4s`) |
| `make-clip.sh` | The ffmpeg recipe that builds both |

The picture is a generated test pattern with a running clock and frame number. The sound is a quiet
steady tone with a beep each second, so silence always means something is wrong.

## Licence of the clip

We made the clip ourselves with ffmpeg; it contains no third-party footage or audio. The clip
(`clip/` and `hls/`) is released under
[CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).
The on-screen text is drawn with DejaVu Sans Mono.

## Sound pair

`pair/`: made by us with ffmpeg and released under CC0 1.0: 30 s of a test picture (640x360, H.264) in MKV with
either a 440 Hz tone or silence, as AC-3 5.1 (`tone-ac3.mkv`, `silence-ac3.mkv`) or as AAC stereo (the `-aac` two).

## Twenty MKV files

In the release [`test-files-1`](https://github.com/TheMrClaus/omnio-test-videos/releases/tag/test-files-1),
not in the repository. They are cut from three Blender Foundation open movies and **have been changed**:

- a different scene in each file (one file is the whole of Big Buck Bunny);
- re-encoded: H.264 8-bit 1080p, or HEVC 10-bit 1080p or 2160p; some are converted from SDR to HDR10
  (BT.2020, PQ, with mastering metadata);
- scaled and, where the picture is wider than 16:9, padded;
- a label with a running clock and frame number is burned into the picture;
- the sound is re-encoded as AC-3, E-AC-3, DTS or TrueHD 5.1 (a stereo original is spread to 5.1), with a
  quiet steady tone and a beep each second mixed under it, so silence always means something is wrong.

`test-files/make-files.sh` is the recipe (`test-files/unzip-one.py` is its helper).

### Credits and licence

All three films are licensed under [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/), and so are the
changed files. The makers of the films do not endorse these changes.

| Film | Credit | Files |
|---|---|---|
| Big Buck Bunny | (c) copyright 2008, Blender Foundation / [www.bigbuckbunny.org](https://peach.blender.org/about/) | `g2-f1` |
| Sintel | (c) copyright Blender Foundation / [durian.blender.org](https://durian.blender.org/sharing/) | `g1-*`, `g3-*`, `g6-f1`, `g7-f1` |
| Tears of Steel | (CC) Blender Foundation / [mango.blender.org](https://mango.blender.org/sharing/) | `g2-f2`, `g2-e*`, `g4-e1`, `g5-f1` |

The label is drawn with DejaVu Sans Mono.
