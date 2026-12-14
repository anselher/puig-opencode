#!/bin/bash
# Prueba manual: borde re-encodeado normal (-t exacto) recolocando el PTS con
# -output_ts_offset = PTS de origen del punto de corte.
set -u
cd /home/hypertv/puig-lab || exit 1
SRC=/home/hypertv/hypertv/vod/Kiss_5Mas_Volumen-1_fernando_porte/seg032.ts
VIDEO_PTS=$(ffprobe -v error -select_streams v:0 -show_entries stream=start_time -of csv=p=0 "$SRC")
echo "video start_time: $VIDEO_PTS"
for OFF in 0 1.0; do
  OUT=/tmp/pts-edge-$OFF.ts
  rm -f "$OUT"
  PTS=$(awk -v s="$VIDEO_PTS" -v o="$OFF" 'BEGIN{printf "%.3f", s+o}')
  echo "== offsetInFirst=$OFF output_ts_offset=$PTS"
  ffmpeg -y -hide_banner -loglevel error -i "$SRC" \
    $(awk -v o="$OFF" 'BEGIN{if(o>0.01)printf "-ss %.3f ", o}') -t 2 \
    -vf "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:black,fps=30,setsar=1,tpad=stop_mode=clone:stop_duration=2" \
    -map 0:v:0 -map 0:a:0? -af apad -shortest \
    -c:v libx264 -profile:v main -level 4.0 -pix_fmt yuv420p -preset ultrafast -tune zerolatency \
    -vsync cfr -g 60 -keyint_min 60 -sc_threshold 0 \
    -c:a aac -b:a 128k -ar 48000 -ac 2 \
    -muxdelay 0 -muxpreload 0 -mpegts_flags +initial_discontinuity \
    -t 2 -output_ts_offset "$PTS" -f mpegts "$OUT" || exit 1
  ffprobe -v error -show_entries format=start_time,duration -show_entries stream=codec_type,start_time,duration -of csv=p=0 "$OUT"
done
