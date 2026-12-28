#!/usr/bin/env bash
# Builds the test clip (MP4) and its HLS copy. Needs ffmpeg with libx264 and drawtext,
# and the DejaVu Sans Mono font (free licence).
set -euo pipefail
cd "$(dirname "$0")"
FONT="${FONT:-/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf}"
mkdir -p clip hls

TEXT="fontfile=$FONT:fontcolor=white:fontsize=56:box=1:boxcolor=black@0.8:boxborderw=12:x=(w-tw)/2"
VF="drawtext=$TEXT:y=h-200:text='clock %{pts\:hms}'"
VF="$VF,drawtext=$TEXT:y=h-112:text='frame %{frame_num}':start_number=0"
VF="$VF,format=yuv420p"

# Sound never stops: a quiet 440 Hz tone, plus a 0.1 s beep at 1000 Hz every second.
TONE="0.05*sin(2*PI*440*t)+0.2*sin(2*PI*1000*t)*lt(mod(t\,1)\,0.1)"

ffmpeg -hide_banner -y \
  -f lavfi -i "testsrc2=size=1280x720:rate=25:duration=120" \
  -f lavfi -i "aevalsrc=exprs=$TONE|$TONE:channel_layout=stereo:sample_rate=48000:duration=120" \
  -vf "$VF" \
  -c:v libx264 -preset slow -profile:v high -level:v 3.1 -pix_fmt yuv420p \
  -b:v 1500k -maxrate 2000k -bufsize 4000k \
  -g 50 -keyint_min 50 -sc_threshold 0 \
  -c:a aac -b:a 128k -ar 48000 -ac 2 \
  -movflags +faststart clip/test-720p.mp4

# HLS: the same encode, copied without re-encoding into fMP4 segments of 6 s.
rm -f hls/*
ffmpeg -hide_banner -y -i clip/test-720p.mp4 -map 0 -c copy \
  -f hls -hls_time 6 -hls_playlist_type vod -hls_segment_type fmp4 \
  -hls_flags independent_segments \
  -hls_fmp4_init_filename init.mp4 -hls_segment_filename 'hls/seg%03d.m4s' \
  hls/index.m3u8
