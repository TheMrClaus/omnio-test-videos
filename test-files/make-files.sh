#!/usr/bin/env bash
# Builds the 20 test files from three Blender Foundation open movies.
#
#   make-files.sh fetch  <work folder>
#   make-files.sh clocks <work folder>
#   make-files.sh encode <work folder> <output folder> <32 hex mark> [row ...]
#
# fetch needs curl and python3 (with unzip-one.py beside this script); clocks needs ffmpeg with drawtext and
# DejaVu Sans Mono; encode needs ffmpeg 9 with libx264 and libx265, and runs on bash 3.2 too.
# RUN may hold a command prefix for the encodes (default: nice -n 15).
# One file, g1-f1, was made with the label drawn straight onto the picture by drawtext, with the same
# text, size and place, before the label became a separate clip; everything else about it is as below.
set -euo pipefail

FONT=/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf
B=https://download.blender.org
HERE=$(cd "$(dirname "$0")" && pwd)
read -r -a RUN_PREFIX <<<"${RUN:-nice -n 15}"

fetch() {
  local work=$1
  mkdir -p "$work/bbb" "$work/tos" "$work/sintel"
  # Each archive holds one file; it is streamed to a name chosen here, so no archive is kept.
  [ -s "$work/bbb/bbb.mp4" ] || { curl -fsSL "$B/demo/movies/BBB/bbb_sunflower_1080p_30fps_normal.mp4.zip" | python3 -I "$HERE/unzip-one.py" >"$work/bbb/bbb.part" && mv "$work/bbb/bbb.part" "$work/bbb/bbb.mp4"; }
  [ -s "$work/tos/tos.mov" ] || { curl -fsSL "$B/demo/movies/ToS/tears_of_steel_1080p.mov.zip" | python3 -I "$HERE/unzip-one.py" >"$work/tos/tos.part" && mv "$work/tos/tos.part" "$work/tos/tos.mov"; }
  [ -s "$work/sintel/sintel.mkv" ] || { curl -fsSL "$B/durian/movies/Sintel.2010.4k.mkv.zip" | python3 -I "$HERE/unzip-one.py" >"$work/sintel/sintel.part" && mv "$work/sintel/sintel.part" "$work/sintel/sintel.mkv"; }
  local want got
  want=$(curl -fsSL "$B/durian/movies/Sintel.2010.4k.mkv.md5" | cut -d' ' -f1)
  got=$(md5sum "$work/sintel/sintel.mkv" | cut -d' ' -f1)
  [ "$want" = "$got" ] || { echo "Sintel md5 differs from the publisher's" >&2; exit 1; }
  echo "fetched"
}

# row  master  start(s)  length(s)  size  codec  range  sound  total_kbps
# "full" length is the whole film.
table() {
  cat <<'EOF'
g1-f1 sintel   8 60   2160 hevc sdr ac3    16070
g1-f2 sintel  69 61   2160 hevc sdr eac3   16070
g1-f3 sintel 130 61   2160 hevc sdr ac3    16070
g1-e1 sintel 191 61   2160 hevc sdr eac3   16070
g1-e2 sintel 252 61   2160 hevc sdr ac3    16070
g1-e3 sintel 313 61   2160 hevc sdr eac3   16070
g1-e4 sintel 374 61   2160 hevc sdr ac3    17500
g2-f1 bbb      0 full 1080 avc  sdr ac3    11450
g2-f2 tos     25 61   1080 avc  sdr eac3   11450
g2-e1 tos     86 61   1080 avc  sdr ac3    11450
g2-e2 tos    147 61   1080 avc  sdr eac3   11450
g2-e3 tos    208 61   1080 avc  sdr ac3    11450
g2-e4 tos    269 61   1080 avc  sdr eac3   11450
g3-f1 sintel 435 61   2160 hevc hdr eac3   18000
g3-f2 sintel 496 61   2160 hevc hdr ac3    18000
g3-e1 sintel 557 61   2160 hevc hdr eac3   18000
g4-e1 tos    330 61   1080 avc  sdr dts    16050
g5-f1 tos    391 61   1080 hevc sdr eac3    9200
g6-f1 sintel 618 61   2160 hevc sdr truehd 16800
g7-f1 sintel 679 61   2160 hevc hdr dts    15110
EOF
}

credit() {
  case $1 in
    bbb) echo "Big Buck Bunny (c) copyright 2008, Blender Foundation / www.bigbuckbunny.org, CC BY 3.0. Changed." ;;
    sintel) echo "Sintel (c) copyright Blender Foundation / durian.blender.org, CC BY 3.0. Changed." ;;
    tos) echo "Tears of Steel (CC) Blender Foundation / mango.blender.org, CC BY 3.0. Changed." ;;
  esac
}

# The label (row, running clock, frame number) of each file as a small clip with alpha, laid over the
# picture at encode time.
clocks() {
  local work=$1 row master start length size codec range sound total fps f secs
  mkdir -p "$work/clock"
  while read -r row master start length size codec range sound total; do
    [ "$master" = bbb ] && fps=30 || fps=24
    [ "$length" = full ] && secs=636 || secs=$((length + 1))
    f=$((size / 24))
    nice -n 15 ffmpeg -nostdin -hide_banner -loglevel error -y -f lavfi \
      -i "color=c=black@0.7:s=$((f * 26))x$((f * 3 / 2)):r=$fps:d=$secs,format=yuva420p" \
      -vf "drawtext=fontfile=$FONT:fontsize=$f:fontcolor=white:x=$((f / 4)):y=(h-th)/2:text='$row  clock %{pts\\:hms}  frame %{n}'" \
      -c:v ffv1 -pix_fmt yuva420p "$work/clock/$row.mkv"
  done < <(table)
  echo "clocks made"
}

encode_one() {
  local work=$1 out=$2 mark=$3 row=$4 master=$5 start=$6 length=$7 size=$8 codec=$9 range=${10} sound=${11} total=${12}
  local input width height fps ai akbps aargs=() vargs=() limit=()
  case $master in
    bbb) input=$work/bbb/bbb.mp4 ;;
    tos) input=$work/tos/tos.mov ;;
    sintel) input=$work/sintel/sintel.mkv ;;
  esac
  [ "$size" = 2160 ] && { width=3840; height=2160; } || { width=1920; height=1080; }
  [ "$master" = bbb ] && fps=30 || fps=24
  # The film's own sound: its 5.1 track where it has one, otherwise the first track.
  ai=$(ffprobe -v error -select_streams a -show_entries stream=channels -of csv=p=0 "$input" | awk '$1+0==6{print NR-1; exit}')
  ai=${ai:-0}
  case $sound in
    ac3) akbps=448; aargs=(-c:a ac3 -b:a 448k) ;;
    eac3) akbps=384; aargs=(-c:a eac3 -b:a 384k) ;;
    dts) akbps=1509; aargs=(-c:a dca -b:a 1509k -strict -2) ;;
    truehd) akbps=2000; aargs=(-c:a truehd -strict -2) ;;
  esac
  local v=$((total - akbps))
  [ "$length" = full ] || limit=(-t "$length")

  local bg="scale=$width:$height:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bicubic,pad=$width:$height:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p"
  local vf="overlay=x=$((width / 40)):y=$((height / 40)):eof_action=repeat:shortest=1,format=yuv420p"
  local prim=bt709 trc=bt709 matrix=bt709
  if [ "$range" = hdr ]; then
    # A real conversion: BT.709 to linear light, to BT.2020, to PQ, 10 bit (SDR white lands at 203 nits).
    vf+=",format=yuv420p10le,scale=in_color_matrix=bt709:in_primaries=bt709:in_transfer=bt709:in_range=tv"
    vf+=":out_primaries=bt2020:out_transfer=smpte2084:out_color_matrix=bt2020nc:out_range=tv,format=yuv420p10le"
    prim=bt2020; trc=smpte2084; matrix=bt2020nc
  fi

  if [ "$codec" = avc ]; then
    vargs=(-c:v libx264 -preset veryfast -profile:v high -pix_fmt yuv420p -g $((fps * 2)) -keyint_min $((fps * 2)) -sc_threshold 0)
  else
    local params="log-level=error:keyint=$((fps * 2)):min-keyint=$((fps * 2)):scenecut=0:open-gop=0:repeat-headers=1"
    params+=":colorprim=$prim:transfer=$trc:colormatrix=$matrix:range=limited"
    if [ "$range" = hdr ]; then
      params+=":hdr10=1:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50):max-cll=203,203"
    fi
    local preset=ultrafast
    [ "$size" = 1080 ] && preset=superfast
    vf+=",format=yuv420p10le"
    vargs=(-c:v libx265 -preset "$preset" -profile:v main10 -x265-params "$params")
  fi

  # Under the film's sound: a quiet steady tone and a 0.1 s beep each second, on the three front channels.
  local t='0.02*sin(2*PI*440*t)+0.12*sin(2*PI*1000*t)*lt(mod(t,1),0.1)'
  local graph="[0:v:0]$bg[bg];[bg][1:v]$vf[v];[0:a:$ai]aresample=48000,aformat=channel_layouts=5.1(side)[film];"
  graph+="aevalsrc=exprs='$t|$t|$t|0|0|0':c=5.1(side):s=48000[tone];"
  graph+="[film][tone]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95:level=false[a]"

  local file=$out/$row-$mark.mkv
  "${RUN_PREFIX[@]}" ffmpeg -nostdin -hide_banner -loglevel error -y -ss "$start" ${limit[@]+"${limit[@]}"} -i "$input" \
    -i "$work/clock/$row.mkv" \
    -filter_complex "$graph" -map '[v]' -map '[a]' -map_metadata -1 -map_chapters -1 \
    "${vargs[@]}" -b:v "${v}k" -maxrate "$((v * 3 / 2))k" -bufsize "$((v * 2))k" \
    -color_primaries "$prim" -color_trc "$trc" -colorspace "$matrix" -color_range tv \
    "${aargs[@]}" -metadata comment="$(credit "$master")" ${limit[@]+"${limit[@]}"} "$file.part.mkv"
  mv "$file.part.mkv" "$file"
  echo "$row done $(($(wc -c <"$file"))) bytes $(ffprobe -v error -show_entries format=bit_rate,duration -of csv=p=0 "$file")"
}

encode() {
  local work=$1 out=$2 mark=$3
  shift 3
  [[ $mark =~ ^[0-9a-f]{32}$ ]] || { echo "bad mark" >&2; exit 64; }
  local row rest
  while read -r row rest; do
    if [ $# -gt 0 ] && [[ " $* " != *" $row "* ]]; then continue; fi
    # shellcheck disable=SC2086
    encode_one "$work" "$out" "$mark" "$row" $rest </dev/null
  done < <(table)
}

case ${1:-} in
  fetch) fetch "$2" ;;
  clocks) clocks "$2" ;;
  encode) shift; encode "$@" ;;
  *) echo "usage: make-files.sh fetch <work> | clocks <work> | encode <work> <out> <mark> [row ...]" >&2; exit 64 ;;
esac
