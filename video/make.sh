#!/usr/bin/env bash
# The GiveSwipe demo film, from what is already filmed: time it to the narration, render it,
# cut the poster and make contact sheets to check it by eye.
#
#   ./make.sh                      out/giveswipe-demo.mp4, out/poster.jpg, out/captions.vtt, build/check/sheet-*.jpg
#   FOOTAGE=8788 ./make.sh         use the rehearsal footage instead (default: 8787, then 8788 for any clip missing)
#
# The steps, each a script that can be run alone:
#   node capture.mjs GROUPS --origin URL   film the running product (see its header for the groups)
#   node timing.mjs                        narration.txt + voice/NN.wav -> build/timing.json, build/narration.wav, out/captions.vtt
#   node render.mjs out/giveswipe-demo.mp4 film.html, a frame at a time, with the narration under it
#   node render.mjs --poster out/poster.jpg
#   ./sheet.sh out/giveswipe-demo.mp4 3    a frame every 3 s, nine to a sheet, in build/check/
#
# To re-shoot one scene and render again (about two minutes in all):
#   scene 12 (landing page):   node capture.mjs landing --origin https://giveswipe.cartercole.net --out 8787 && ./make.sh
#   scene 8  (status page):    node capture.mjs status --origin http://localhost:8787 && ./make.sh
#   scenes 1, 5, 6, 7, 9, 10 belong together (one donor, then the payout, then that donor's record):
#                              node capture.mjs phone,admin,went --origin http://localhost:8787 && ./make.sh
# To drop a narration line: delete it from narration.txt and run ./make.sh; its scene goes
# with it (lines are matched to their recordings in voice/clips.json by their words).
# To change a line: edit it in narration.txt; until voice/NN.wav and clips.json carry the new
# words, that one line is given words / 2.6 seconds of silence, and timing.mjs says so.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
FOOTAGE="${FOOTAGE:-8787,8788}"
OUT="${OUT:-out/giveswipe-demo.mp4}"
node timing.mjs
node render.mjs "$OUT" --footage "$FOOTAGE" --workers "${WORKERS:-8}"
node render.mjs --poster out/poster.jpg --footage "$FOOTAGE"
./sheet.sh "$OUT" 3 build/check >/dev/null
/opt/homebrew/bin/ffprobe -v error -show_entries format=duration,size:stream=codec_name,width,height,pix_fmt,r_frame_rate -of default=nw=1 "$OUT" | paste -sd' ' -
ls -l out/
