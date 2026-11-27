# The demo film

`server/public/media/giveswipe-demo.mp4` is made by the scripts in this folder. Nothing in it is a mock-up: `capture.mjs` drives the running server, website and web build of the app in a headless browser and films them, and `film.html` lays that footage out with the titles and subtitles.

```bash
./make.sh
```

That times the film to the narration, renders it a frame at a time and writes `out/giveswipe-demo.mp4`, `out/poster.jpg` and `out/captions.vtt`. It needs Node, ffmpeg and Playwright (`npm i -g @playwright/test`, or set `NODE_PATH`), plus footage, which `capture.mjs` shoots from a server in demo mode:

```bash
node capture.mjs phone,admin,went,status --origin http://localhost:8787
```

`make.sh` lists the capture groups and how to re-shoot a single scene. The server to film is the one in the main README's quick start, with `ADMIN_TOKEN=dev-admin`.

- `narration.txt` is the script, one line per scene, spelled for speech.
- The narration is recorded line by line into `voice/01.wav` and so on, with their words in `voice/clips.json`. Those recordings are not in the repository. A line without a recording gets silence of about the right length, so the film still renders.
- `timing.mjs` builds the timeline from the recordings, `render.mjs` renders `film.html`, and `sheet.sh` cuts contact sheets for checking the result by eye.
