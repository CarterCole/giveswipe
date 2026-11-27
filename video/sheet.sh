#!/usr/bin/env bash
# Contact sheets of a film, to check it by eye: one frame every STEP seconds, nine to a sheet.
#   ./sheet.sh out/giveswipe-demo.mp4 [STEP=3] [DIR=build/check]
set -euo pipefail
IN="$1"; STEP="${2:-3}"; DIR="${3:-$(dirname "$0")/build/check}"
FF=/opt/homebrew/bin/ffmpeg
mkdir -p "$DIR"; rm -f "$DIR"/sheet-*.jpg
"$FF" -loglevel error -y -i "$IN" -vf "fps=1/$STEP,scale=640:-1,tile=3x3" -q:v 3 "$DIR/sheet-%02d.jpg"
ls "$DIR"/sheet-*.jpg
