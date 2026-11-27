// Render the film: draw film.html one frame at a time and lay the narration under it.
//
//   node render.mjs OUT.mp4 [--footage 8787,8788] [--host giveswipe.cartercole.net|footage] [--workers 6] [--frames a:b] [--crf 20] [--no-captions]
//   node render.mjs --still 3.2,41 [--out build/still.png]        frames at those seconds, as PNGs
//   node render.mjs --poster out/poster.jpg [--at seconds]        one frame as a JPEG, without the caption
//                                                                 (default: the swipe in scene 1, the GIVE stamp showing)
//
// Reads build/timing.json and build/narration.wav (timing.mjs) and the clips capture.mjs
// filmed. --footage lists the footage folders in order of preference, clip by clip: the
// default takes each clip from footage/8787 (the studio server, on the public test mint) and
// falls back to footage/8788 (the rehearsal server) for any clip not filmed there yet.
import { readFile, rm, mkdir, writeFile, access } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { launch } from './pw.mjs';

const HERE = new URL('.', import.meta.url).pathname;
const FF = '/opt/homebrew/bin/ffmpeg';
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args[i + 1]; };
const flag = (n) => args.includes(n);
const OUT = args[0] && !args[0].startsWith('--') ? args[0] : null;
const json = async (p) => JSON.parse(await readFile(p, 'utf8'));
const exists = (p) => access(p).then(() => true, () => false);

const timing = await json(`${HERE}build/timing.json`);
const prefer = opt('--footage', '8787,8788').split(',');
const CLIPS = ['swipe1', 'ecash', 'invoice', 'swipes', 'status', 'settle', 'went', 'landing']; // the clips the film shows (capture.mjs also films apply and verify)
// the address the browser frames show: the public one the same pages are served at, or (--host footage) wherever each clip was filmed
const shownHost = opt('--host', 'giveswipe.cartercole.net');
const clips = {}, host = {}, from = {};
for (const name of CLIPS) {
  for (const dir of prefer) {
    if (await exists(`${HERE}footage/${dir}/${name}.json`)) {
      clips[name] = { ...(await json(`${HERE}footage/${dir}/${name}.json`)), dir };
      host[name] = shownHost === 'footage' ? new URL(clips[name].origin).host : shownHost;
      from[name] = dir;
      break;
    }
  }
}
const facts = { timing, clips, host, base: pathToFileURL(`${HERE}footage`).href, noCaptions: flag('--no-captions') };
console.error(`render: footage ${CLIPS.map((c) => `${c}:${from[c] ?? 'MISSING'}`).join(' ')}; narration ${timing.real ? 'recorded' : 'PLACEHOLDER'}; ${timing.duration.toFixed(1)} s`);

const browser = await launch();
async function stage() {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => { console.error('film.html:', e.message); process.exitCode = 1; });
  page.on('console', (m) => { if (m.type() === 'error') console.error('film.html console:', m.text()); });
  await page.addInitScript((f) => { window.FACTS = f; }, facts);
  await page.goto(pathToFileURL(`${HERE}film.html`).href, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  return page;
}

if (opt('--still') !== undefined) {
  const page = await stage();
  const out = opt('--out', `${HERE}build/still.png`);
  for (const [i, s] of opt('--still').split(',').entries()) {
    await page.evaluate((t) => window.FILM.render(t), +s);
    const p = opt('--still').includes(',') ? out.replace(/\.(png|jpg)$/, `-${i}.$1`) : out;
    await page.screenshot(p.endsWith('.jpg') ? { path: p, type: 'jpeg', quality: 88 } : { path: p });
  }
  await browser.close();
  process.exit(process.exitCode ?? 0);
}
if (opt('--poster') !== undefined) {
  const page = await stage();
  // by default the moment in scene 1 when the card is pulled right and the GIVE stamp shows
  const at = +opt('--at', await page.evaluate(() => window.FILM.posterAt ?? 4));
  await page.evaluate(() => { window.FACTS.noCaptions = true; });
  await page.evaluate((t) => window.FILM.render(t), at);
  await page.screenshot({ path: opt('--poster'), type: 'jpeg', quality: 92 });
  await browser.close();
  console.log(`render: poster ${opt('--poster')} (the frame at ${at.toFixed(2)} s, without the caption)`);
  process.exit(process.exitCode ?? 0);
}
if (!OUT) { console.error('render: give an output file, --still or --poster'); process.exit(2); }

const FPS = 30;
const total = Math.round(timing.duration * FPS);
const [a, b] = (opt('--frames') ?? `0:${total}`).split(':').map(Number);
const workers = Math.max(1, Math.min(+opt('--workers', 6), b - a));
const crf = opt('--crf', '20');
const tmp = `${HERE}build/segments`;
await rm(tmp, { recursive: true, force: true });
await mkdir(tmp, { recursive: true });
const started = Date.now();
let done = 0;
const per = Math.ceil((b - a) / workers);
async function work(k) {
  const lo = a + k * per, hi = Math.min(b, lo + per);
  if (lo >= hi) return null;
  const page = await stage();
  const seg = `${tmp}/${String(k).padStart(2, '0')}.mp4`;
  const ff = spawn(FF, ['-loglevel', 'error', '-y', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', crf, '-g', '60', '-r', String(FPS),
    '-vf', 'scale=in_range=full:out_range=limited,format=yuv420p', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', seg],
  { stdio: ['pipe', 'inherit', 'inherit'] });
  for (let f = lo; f < hi; f++) {
    await page.evaluate((t) => window.FILM.render(t), f / FPS);
    const jpg = await page.screenshot({ type: 'jpeg', quality: 95 });
    if (!ff.stdin.write(jpg)) await new Promise((r) => ff.stdin.once('drain', r));
    if (++done % 300 === 0) process.stderr.write(`render: ${done}/${b - a} frames, ${((Date.now() - started) / 1000).toFixed(0)} s\n`);
  }
  ff.stdin.end();
  await new Promise((r, j) => ff.on('close', (code) => (code === 0 ? r() : j(new Error(`ffmpeg exited ${code}`)))));
  await page.close();
  return seg;
}
const segs = (await Promise.all(Array.from({ length: workers }, (_, k) => work(k)))).filter(Boolean);
await browser.close();
await writeFile(`${tmp}/list.txt`, segs.map((s) => `file '${s}'`).join('\n'));
const dur = (b - a) / FPS;
await new Promise((r, j) => {
  const p = spawn(FF, ['-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', `${tmp}/list.txt`,
    '-ss', String(a / FPS), '-i', `${HERE}build/narration.wav`,
    '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
    '-af', `apad,atrim=0:${dur}`, '-t', String(dur), '-movflags', '+faststart', OUT], { stdio: 'inherit' });
  p.on('close', (code) => (code === 0 ? r() : j(new Error(`ffmpeg (sound) exited ${code}`))));
});
await rm(tmp, { recursive: true, force: true });
console.log(`render: ${OUT}  ${dur.toFixed(1)} s, ${((Date.now() - started) / 1000).toFixed(0)} s to render; narration ${timing.real ? 'recorded' : 'PLACEHOLDER (silence)'}; footage ${[...new Set(Object.values(from))].join('+')}`);
