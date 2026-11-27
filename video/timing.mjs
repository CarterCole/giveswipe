// Time the film to the narration.
//
//   node timing.mjs [--placeholder] [--narration FILE]
//
// narration.txt has one line per scene, written for speech. voice/NN.wav are the recorded
// lines and voice/clips.json their manifest (which line each file says). A line of
// narration.txt is matched to its recording by its text, so:
//   - a line taken out of narration.txt takes its scene out of the film;
//   - a line whose words were changed keeps its scene but, until its recording is made again
//     (and clips.json says the new words), is given words / 2.6 seconds of silence, and this
//     script says so;
//   - with no clips.json, voice/NN.wav is taken to be line NN; with no recordings at all (or
//     --placeholder) every line gets words / 2.6 seconds and the sound is silence.
// Writes:
//   build/timing.json     { duration, real, lines: [{ n, clip, scene, text, caption, start, end, from, until, placeholder }], cues }
//   build/narration.wav   every clip at its start time, one track as long as the film
//   out/captions.vtt      the narration as it is spelled on screen, timed to the clips
import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';

const HERE = new URL('.', import.meta.url).pathname;
const FF = '/opt/homebrew/bin/ffmpeg', FP = '/opt/homebrew/bin/ffprobe';
const args = process.argv.slice(2);
// the scene (film.html) each line of the script was written for, by the line's number when it was recorded
const SCENES = ['intro', 'card', 'lightning', 'ecash', 'swap', 'invoice', 'ledger', 'verify', 'melt', 'delivered', 'open', 'live', 'end'];
const LEAD = 0.5;   // before the first word
const AIR = 0.35;   // of silence between lines, as heard
const TAIL = 1.6;   // the end card holds after the last word
const exists = (p) => access(p).then(() => true, () => false);

// how the spoken script is spelled on screen
const spell = (s) => s
  .replace(/give swipe dot carter cole dot net/gi, 'giveswipe.cartercole.net')
  .replace(/Give Swipe/g, 'GiveSwipe')
  .replace(/e-cash/g, 'ecash')
  .replace(/D N S/g, 'DNS');

const opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args[i + 1]; };
const lines = (await readFile(opt('--narration', `${HERE}narration.txt`), 'utf8')).split('\n').map((l) => l.trim()).filter(Boolean);
const manifestFile = await exists(`${HERE}voice/clips.json`) ? JSON.parse(await readFile(`${HERE}voice/clips.json`, 'utf8')) : null;
const manifest = !manifestFile ? [] : Array.isArray(manifestFile) ? manifestFile : (manifestFile.clips ?? []);
const numberOf = (c) => c.line ?? parseInt(c.file, 10);

// which recording, and so which scene, each line is
let prev = 0;
const plan = [];
for (const [i, text] of lines.entries()) {
  const meta = manifest.find((c) => (c.text ?? '').trim() === text) ?? null;
  // its number when it was recorded; a changed line keeps its place in the script
  const k = meta ? numberOf(meta) : lines.length === SCENES.length ? i + 1 : prev + 1;
  prev = k;
  const file = `${HERE}voice/${meta?.file ?? `${String(k).padStart(2, '0')}.wav`}`;
  let recorded = !args.includes('--placeholder') && await exists(file) && (!!meta || manifest.length === 0);
  if (!args.includes('--placeholder') && !recorded) {
    const said = manifest.find((c) => numberOf(c) === k)?.text;
    console.error(`timing: line ${i + 1} ("${text.slice(0, 50)}…") has no recording${said ? ` (voice/${String(k).padStart(2, '0')}.wav says "${said.trim().slice(0, 50)}…")` : ''}: it gets ${(text.split(/\s+/).length / 2.6).toFixed(1)} s of silence`);
  }
  if (!SCENES[k - 1]) throw new Error(`timing: line ${i + 1} has no scene (it is number ${k}; the film has ${SCENES.length})`);
  let duration = +(text.split(/\s+/).length / 2.6).toFixed(2), pauses = [];
  if (recorded) {
    // the file itself says how long it is
    duration = +execFileSync(FP, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim();
    // the pauses in it, for the captions: [start, end] of every silence of 0.14 s or more
    const log = spawnSync(FF, ['-hide_banner', '-nostats', '-i', file, '-af', 'silencedetect=noise=-34dB:d=0.14', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
    const s0 = [...log.matchAll(/silence_start: ([\d.]+)/g)].map((m) => +m[1]), s1 = [...log.matchAll(/silence_end: ([\d.]+)/g)].map((m) => +m[1]);
    pauses = s0.map((a, j) => [a, s1[j] ?? duration]).filter(([a, e]) => a > 0.25 && e < duration - 0.25);
  }
  plan.push({ text, k, meta, file, recorded, duration, pauses });
}
if (new Set(plan.map((p) => p.k)).size !== plan.length) throw new Error('timing: two lines of narration.txt are the same recorded line');
const real = plan.every((p) => p.recorded);
if (plan.some((p) => p.recorded) && manifest.length === 0) console.error('timing: voice/clips.json is not there; taking voice/NN.wav to be line NN');

let t = LEAD;
const out = [];
plan.forEach((p, i) => {
  const start = t, end = t + p.duration;
  out.push({ n: i + 1, clip: p.k, scene: SCENES[p.k - 1], text: p.text, caption: spell(p.text), start: +start.toFixed(3), end: +end.toFixed(3), placeholder: !p.recorded });
  // AIR is what is heard between two lines: the clips carry a little silence of their own at each end
  const pad = ((p.recorded ? p.meta?.tail_ms ?? 0 : 0) + (plan[i + 1]?.recorded ? plan[i + 1].meta?.lead_ms ?? 0 : 0)) / 1000;
  t = end + Math.max(0.1, AIR - pad);
});
const duration = +(out.at(-1).end + TAIL).toFixed(3);
// a scene runs from the middle of the air before its line to the middle of the air after it
out.forEach((l, i) => {
  l.from = i === 0 ? 0 : +((out[i - 1].end + l.start) / 2).toFixed(3);
  l.until = i === out.length - 1 ? duration : +((l.end + out[i + 1].start) / 2).toFixed(3);
});

// captions: each line in pieces of at most two rows of about 44 characters, timed across
// the clip in proportion to their length (a pause counts for a few letters)
const MAXC = 88;
function pieces(text) {
  const parts = [];
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    const s = sentence.trim();
    if (!s) continue;
    if (s.length <= MAXC) { parts.push(s); continue; }
    // too long: break at commas
    let cur = '';
    for (const chunk of s.split(/(?<=,)\s+/)) {
      if ((cur + ' ' + chunk).trim().length <= MAXC) cur = (cur + ' ' + chunk).trim();
      else { if (cur) parts.push(cur); cur = chunk; }
    }
    if (cur) parts.push(cur);
  }
  // join short neighbours so a cue is not a single word
  const joined = [];
  for (const p of parts) {
    if (joined.length && (joined.at(-1) + ' ' + p).length <= MAXC * 0.62) joined[joined.length - 1] += ' ' + p;
    else joined.push(p);
  }
  return joined;
}
const weight = (s) => s.replace(/[^A-Za-z0-9]/g, '').length + (s.match(/[,.;:!?]/g) ?? []).length * 3;
const cues = [];
out.forEach((l, li) => {
  const ps = pieces(l.caption), total = ps.reduce((a, p) => a + weight(p), 0), dur = l.end - l.start;
  // where each piece ends, by its share of the letters; then the nearest pause in the recording, if one is close
  const pauses = plan[li].pauses.map(([a, e]) => ({ a, e, used: false }));
  let acc = 0;
  const cuts = ps.slice(0, -1).map((p) => {
    acc += weight(p);
    const guess = dur * acc / total;
    const near = pauses.filter((x) => !x.used).sort((x, y) => Math.abs((x.a + x.e) / 2 - guess) - Math.abs((y.a + y.e) / 2 - guess))[0];
    if (near && Math.abs((near.a + near.e) / 2 - guess) < 0.9) { near.used = true; return { at: near.e - 0.06, snapped: true }; }
    return { at: guess, snapped: false };
  });
  for (let i = 1; i < cuts.length; i++) if (cuts[i].at <= cuts[i - 1].at + 0.5) cuts[i].at = cuts[i - 1].at + 0.5;
  ps.forEach((p, i) => {
    const s = l.start + (i === 0 ? 0 : cuts[i - 1].at), e = i === ps.length - 1 ? l.end + 0.08 : l.start + cuts[i].at;
    cues.push({ n: l.n, start: +s.toFixed(3), end: +e.toFixed(3), text: p, snapped: i === 0 || cuts[i - 1].snapped });
  });
});
const stamp = (x) => { const h = Math.floor(x / 3600), m = Math.floor(x / 60) % 60, s = x % 60; return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${s.toFixed(3).padStart(6, '0')}`; };
// two rows, balanced
function rows(text, max = 46) {
  if (text.length <= max) return [text];
  const words = text.split(' ');
  let best = null;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(' '), b = words.slice(i).join(' ');
    const score = Math.abs(a.length - b.length) + (a.length > max || b.length > max ? 100 : 0) + (/[,.]$/.test(a) ? -6 : 0);
    if (!best || score < best.score) best = { score, rows: [a, b] };
  }
  return best.rows;
}
for (const c of cues) c.rows = rows(c.text);

await mkdir(`${HERE}build`, { recursive: true });
await mkdir(`${HERE}out`, { recursive: true });
await writeFile(`${HERE}build/timing.json`, JSON.stringify({ duration, real, lead: LEAD, air: AIR, lines: out, cues }, null, 1));
await writeFile(`${HERE}out/captions.vtt`, 'WEBVTT\n\n' + cues.map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n${c.rows.join('\n')}\n`).join('\n'));

// the sound: every recorded clip at its start; silence where there is none
const wav = `${HERE}build/narration.wav`;
const sounding = plan.map((p, i) => ({ ...p, start: out[i].start })).filter((p) => p.recorded);
if (sounding.length) {
  const inputs = sounding.flatMap((c) => ['-i', c.file]);
  const chain = sounding.map((c, i) => `[${i}:a]aresample=48000,aformat=channel_layouts=mono,adelay=${Math.round(c.start * 1000)}:all=1[a${i}]`).join(';');
  const mix = `${sounding.map((_, i) => `[a${i}]`).join('')}amix=inputs=${sounding.length}:normalize=0:dropout_transition=0,apad,atrim=0:${duration}[m]`;
  execFileSync(FF, ['-loglevel', 'error', '-y', ...inputs, '-filter_complex', `${chain};${mix}`, '-map', '[m]', '-ar', '48000', '-ac', '1', wav]);
} else {
  execFileSync(FF, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', String(duration), wav]);
}
const silent = out.filter((l) => l.placeholder).map((l) => l.n);
console.log(`timing: ${real ? 'every line is a recorded clip' : sounding.length ? `PLACEHOLDER (silence, words / 2.6 s) for line${silent.length > 1 ? 's' : ''} ${silent.join(', ')}; the rest are recorded clips` : 'PLACEHOLDER durations (words / 2.6 s) and silence for every line'}; ${out.length} lines, ${cues.length} cues, ${duration.toFixed(1)} s`);
for (const l of out) console.log(`  ${String(l.n).padStart(2)} ${l.scene.padEnd(10)} ${l.from.toFixed(2).padStart(6)} → ${l.until.toFixed(2).padStart(6)}  (${(l.end - l.start).toFixed(2)} s${l.placeholder ? ', silent' : ''})  ${l.caption.slice(0, 60)}`);
if (duration > 100) console.error(`timing: ${duration.toFixed(1)} s is longer than the 100 s the film should run`);
