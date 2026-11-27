// Film the running GiveSwipe product, one clip per thing the demo video shows.
//
//   node capture.mjs GROUP[,GROUP...] [--origin http://localhost:8788] [--out FOLDER] [--dpr 2]
//
// --out names the folder under footage/ (default: the origin's port), so the landing page can be
// filmed from the live site into the studio server's folder: --origin https://… --out 8787.
//
// GROUPS (each can be re-shot on its own; `all` runs them in this order):
//   phone    a new donor in the web app (390x844): clips ecash, invoice, swipe1, swipes,
//            then (not filmed) passes round the deck until Riverbend has five gifts
//   apply    /apply filled in as Harborlight Youth Sailing (once per server: the server
//            refuses a second application with the same Lightning Address): clip apply
//   status   the applicant's private page, three ways to verify: clip status
//   verify   presses "Check now" on it (one way: after this the page shows "verified"): clip verify
//   admin    /admin, Payouts, "Run settlement now": clip settle
//   went     the same donor's Giving tab, "Where it went": clip went
//   landing  the landing page, scrolled: clip landing
//
// The page's clock is Playwright's (page.clock): it stands still between frames and moves
// on exactly 1/30 s for each, so drags and animations are filmed frame for frame however
// long a screenshot takes. Requests to the server and the mint take real time; frames are
// filmed while they are awaited, and each wait is marked (wait0/wait1) so film.html can
// shorten it. Headless screenshots have no pointer, so each frame records where the mouse
// is and film.html draws a soft dot there.
//
// Writes footage/<port>/<clip>/NNNN.jpg and footage/<port>/<clip>.json
//   { name, w, h, dpr, frames: [{ t, file, m: [x, y, down] }], marks: [{ t, label, ... }], facts }
// and keeps what later groups need (the donor's token, the status link) in footage/<port>/state.json.
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { launch } from './pw.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args[i + 1]; };
const ORIGIN = opt('--origin', 'http://localhost:8788').replace(/\/$/, '');
const PORT = new URL(ORIGIN).port || new URL(ORIGIN).hostname;
const DPR = +opt('--dpr', 2);
const ADMIN = opt('--admin-token', process.env.ADMIN_TOKEN ?? 'dev-admin'); // the dev servers' own token
const HERE = new URL('.', import.meta.url).pathname;
const OUT = `${HERE}footage/${opt('--out', PORT)}`;
const FPS = 30;
const ALL = ['phone', 'apply', 'status', 'admin', 'went', 'landing'];
const groups = (args[0] && !args[0].startsWith('--') ? args[0] : 'all').split(',').flatMap((g) => (g === 'all' ? ALL : [g]));

const APPLICANT = {
  name: 'Harborlight Youth Sailing',
  mission: 'Free sailing lessons and a safe place on the water for kids who have never been on a boat.',
  website: 'https://harborlight-sailing.test',
  email: 'demo@example.com',
  lightningAddress: opt('--ln', 'crew@harborlight-sailing.test'),
  category: 'community',
};
const TARGET = 'Riverbend Animal Rescue'; // the charity that gets five gifts, so a payout is due
const TARGET_GIFTS = 5;

await mkdir(OUT, { recursive: true });
const state = JSON.parse(await readFile(`${OUT}/state.json`, 'utf8').catch(() => '{}'));
const saveState = () => writeFile(`${OUT}/state.json`, JSON.stringify(state, null, 1));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ease = (x) => { x = Math.min(1, Math.max(0, x)); return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2; };

const browser = await launch();

class Shoot {
  constructor(page, vw, vh) {
    this.page = page; this.vw = vw; this.vh = vh;
    this.mouse = { x: vw * 0.5, y: vh * 0.62, down: false };
    this.clip = null; this.n = 0;
  }
  get t() { return +(this.n / FPS).toFixed(3); }
  async start(name) {
    await this.save();
    await rm(`${OUT}/${name}`, { recursive: true, force: true });
    await mkdir(`${OUT}/${name}`, { recursive: true });
    this.clip = { name, origin: ORIGIN, w: this.vw, h: this.vh, dpr: DPR, fps: FPS, frames: [], marks: [], facts: {} };
    this.n = 0;
    await this.page.mouse.move(this.mouse.x, this.mouse.y);
  }
  async save() {
    if (!this.clip) return;
    const c = this.clip; this.clip = null;
    await writeFile(`${OUT}/${c.name}.json`, JSON.stringify(c));
    console.log(`capture: ${c.name.padEnd(8)} ${c.frames.length} frames, ${(c.frames.length / FPS).toFixed(1)} s  ${c.marks.map((m) => `${m.label}@${m.t}`).join(' ')}`);
  }
  mark(label, more = {}) { this.clip.marks.push({ t: this.t, label, ...more }); }
  async snap() {
    const file = `${this.clip.name}/${String(this.n).padStart(4, '0')}.jpg`;
    await this.page.screenshot({ path: `${OUT}/${file}`, type: 'jpeg', quality: 90 });
    this.clip.frames.push({ t: this.t, file, m: [+this.mouse.x.toFixed(1), +this.mouse.y.toFixed(1), this.mouse.down ? 1 : 0] });
    this.n++;
  }
  /** A frame stamped with a time of its own (for a page filmed on real time). */
  async snapAt(t) {
    const file = `${this.clip.name}/${String(this.n).padStart(4, '0')}.jpg`;
    await this.page.screenshot({ path: `${OUT}/${file}`, type: 'jpeg', quality: 90 });
    this.clip.frames.push({ t: +t.toFixed(3), file, m: [+this.mouse.x.toFixed(1), +this.mouse.y.toFixed(1), 0] });
    this.n++;
  }
  async tick() { await this.page.clock.runFor(1000 / FPS); await this.snap(); }
  async hold(secs) { for (let i = 0; i < Math.round(secs * FPS); i++) await this.tick(); }
  /** Move the mouse to (x, y) over `secs`, along a gentle curve, filming each step. */
  async glide(x, y, secs, bend = 0.1) {
    const x0 = this.mouse.x, y0 = this.mouse.y, k = Math.max(1, Math.round(secs * FPS));
    const nx = -(y - y0) * bend, ny = (x - x0) * bend;
    for (let i = 1; i <= k; i++) {
      const p = ease(i / k), b = Math.sin(Math.PI * p);
      this.mouse.x = x0 + (x - x0) * p + nx * b; this.mouse.y = y0 + (y - y0) * p + ny * b;
      await this.page.mouse.move(this.mouse.x, this.mouse.y);
      await this.tick();
    }
  }
  /** A straight drag step by step (no curve), eased. */
  async drag(x, y, secs) {
    const x0 = this.mouse.x, y0 = this.mouse.y, k = Math.max(2, Math.round(secs * FPS));
    for (let i = 1; i <= k; i++) {
      const p = ease(i / k);
      this.mouse.x = x0 + (x - x0) * p; this.mouse.y = y0 + (y - y0) * p;
      await this.page.mouse.move(this.mouse.x, this.mouse.y);
      await this.tick();
    }
  }
  async press(secs = 0.1) { this.mouse.down = true; await this.page.mouse.down(); await this.hold(secs); }
  async release(secs = 0.05) { this.mouse.down = false; await this.page.mouse.up(); await this.hold(secs); }
  async click() { await this.press(); await this.release(); }
  async centre(loc) {
    const b = await loc.first().boundingBox();
    if (!b) throw new Error('capture: element not on the page');
    return [b.x + b.width / 2, b.y + b.height / 2];
  }
  async to(loc, secs = 0.7) { const [x, y] = await this.centre(loc); await this.glide(x, y, secs); }
  async tap(loc, label, secs = 0.7) { await this.to(loc, secs); this.mark(label ?? 'tap'); await this.click(); }
  /** Film until cond() holds; the time spent is a wait film.html may shorten. */
  async until(cond, label, max = 90) {
    this.mark('wait0', { what: label });
    const began = Date.now();
    for (;;) {
      await this.tick();
      if (await cond()) break;
      if (Date.now() - began > max * 1000) throw new Error(`capture: ${label}: nothing after ${max} s`);
      await sleep(15);
    }
    this.mark('wait1', { what: label, real: +((Date.now() - began) / 1000).toFixed(2) });
  }
  /** Let page time pass without filming (the network still takes real time). */
  async pass(ms) { for (let i = 0; i < ms / 50; i++) { await this.page.clock.runFor(50); await sleep(8); } }
  /** Scroll the element `sel` finds by dy over secs, a frame at a time. */
  async scroll(handle, dy, secs) {
    const from = await handle.evaluate((e) => e.scrollTop), k = Math.max(1, Math.round(secs * FPS));
    for (let i = 1; i <= k; i++) {
      await handle.evaluate((e, y) => { e.scrollTop = y; }, from + dy * ease(i / k));
      await this.tick();
    }
    return handle.evaluate((e) => e.scrollTop);
  }
}

async function open(vw, vh, url, { init, ready } = {}) {
  const ctx = await browser.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: DPR });
  if (init) await ctx.addInitScript(init.fn, init.arg);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => { errors.push(e.message); console.error('page:', e.message); });
  await page.clock.install();
  await page.goto(url, { waitUntil: 'networkidle' });
  if (ready) await ready(page);
  await page.evaluate(() => Promise.all([document.fonts.ready, ...[...document.images].map((i) => i.decode().catch(() => {}))]));
  await sleep(300);
  await page.clock.pauseAt(Date.now() + 60_000);
  await page.clock.runFor(300);
  return { ctx, page, s: new Shoot(page, vw, vh), errors };
}
const bodyText = (page) => page.evaluate(() => document.body.innerText);
const has = (page, re) => async () => re.test(await bodyText(page));

// ------------------------------------------------------------------------------ the donor's phone
const PW = 390, PH = 844;
const donorInit = { fn: (t) => { if (t) try { localStorage.setItem('giveswipe.token', t); } catch {} }, arg: null };
const scroller = (page) => page.evaluateHandle(() => [...document.querySelectorAll('div')]
  .filter((d) => d.clientHeight > 200 && d.scrollHeight > d.clientHeight + 8 && /auto|scroll/.test(getComputedStyle(d).overflowY))
  .sort((a, b) => b.clientHeight - a.clientHeight)[0]);
const balance = async (page) => ((await page.getByRole('button', { name: /^Balance / }).first().getAttribute('aria-label')) ?? '').replace(/^Balance (.*?)\. .*$/, '$1');
const topCard = async (page) => ((await page.getByRole('button', { name: /^Give .* to / }).first().getAttribute('aria-label')) ?? '').replace(/^Give .*? to /, '');

async function phone() {
  // a new anonymous donor, with nothing
  const { ctx, page, s } = await open(PW, PH, `${ORIGIN}/app/giving`, { ready: (p) => p.getByText('Pay with Cashu ecash').waitFor() });
  const sc = await scroller(page);
  const txt = (re) => has(page, re);

  // 1. ecash: "Get test ecash" puts a real token in the box; "Add ecash" has the server swap it at the mint
  await s.start('ecash');
  await s.hold(0.7);
  const cardTop = (await page.getByText('Pay with Cashu ecash').boundingBox()).y;
  await s.scroll(sc, cardTop - 64, 0.8);
  await s.hold(0.3);
  await s.tap(page.getByRole('button', { name: 'Get test ecash' }), 'tap-faucet');
  const input = page.getByLabel('Cashu token');
  await s.until(async () => (await input.inputValue()).length > 20, 'faucet');
  s.mark('token');
  s.clip.facts.token = await input.inputValue();
  s.clip.facts.faucetNote = (await bodyText(page)).match(/Here is a test token[^\n]*/)?.[0] ?? null;
  await s.hold(0.9);
  await s.tap(page.getByRole('button', { name: 'Add ecash' }), 'tap-add', 0.6);
  await s.until(txt(/Added \$?[\d.]+¢? from/), 'redeem');
  s.mark('added');
  s.clip.facts.note = (await bodyText(page)).match(/Added [^\n]* from [^\n]*/)?.[0] ?? null;
  s.clip.facts.at = { box: { x: 14, y: Math.round((await input.boundingBox()).y - 14) } }; // from the token box down to the note
  await s.hold(2.2);
  s.clip.facts.mint = (await bodyText(page)).match(/Paste a Cashu token from (\S+?)\. /)?.[1] ?? null;

  // 2. invoice: the $1.00 tile asks the mint for an invoice; this mint's invoices pay themselves
  await s.start('invoice');
  await s.hold(0.4);
  const h3 = (await page.getByText('Or pay a Lightning invoice').boundingBox()).y;
  await s.scroll(sc, h3 - 150, 0.7);
  await s.hold(0.2);
  await s.tap(page.getByRole('button', { name: 'Add $1.00' }), 'tap-amount');
  await s.until(txt(/Pay \$1\.00 \(/), 'quote');
  s.mark('invoice');
  const t1 = await bodyText(page);
  s.clip.facts.title = t1.match(/Pay \$1\.00 \([^)]*\)/)?.[0] ?? null;
  s.clip.facts.bolt11 = t1.match(/ln[a-z0-9]{40,}/i)?.[0] ?? null;
  s.clip.facts.waiting = t1.match(/Waiting for payment[^\n]*/)?.[0] ?? null;
  s.clip.facts.at = { box: { x: 14, y: Math.round((await page.getByText('Or pay a Lightning invoice').boundingBox()).y - 15) } }; // the invoice card
  await s.hold(1.0);
  await s.until(txt(/Added \$1\.00\. Happy swiping!/), 'paid', 180);
  s.mark('paid');
  await s.hold(1.6);
  await s.scroll(sc, -(await sc.evaluate((e) => e.scrollTop)), 0.8);
  s.mark('top');
  await s.hold(1.4);
  s.clip.facts.stats = (await bodyText(page)).match(/Your giving[\s\S]*?Swipes are bundled/)?.[0].split('\n').map((x) => x.trim()).filter(Boolean).slice(1, -1) ?? null;

  // 3. the deck: one right swipe on the first card
  await s.start('swipe1');
  await page.getByRole('tab', { name: /Swipe/ }).or(page.getByRole('link', { name: /Swipe/ })).first().click();
  await s.until(async () => (await topCard(page)).length > 0, 'deck');
  s.clip.marks.length = 0; s.clip.frames.length = 0; s.n = 0; // the clip starts with the deck up
  await rm(`${OUT}/swipe1`, { recursive: true, force: true }); await mkdir(`${OUT}/swipe1`, { recursive: true });
  await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode().catch(() => {}))));
  const give = page.getByRole('button', { name: /^Give .* to / });
  const [gx, gy] = await s.centre(give);
  const cx = PW / 2 + 10, cy = gy - 300; // the middle of the top card
  s.mouse.x = PW * 0.72; s.mouse.y = PH * 0.8; await page.mouse.move(s.mouse.x, s.mouse.y);
  await s.hold(1.0);
  s.clip.facts.before = await balance(page);
  s.clip.facts.first = await topCard(page);
  s.clip.gifts = [];
  /** A right (or left) swipe on the top card with the mouse. */
  const swipe = async (dir, { approach = 0.6, pull = 0.7, linger = 0.12, after = 0.7 } = {}) => {
    const name = await topCard(page), was = await balance(page);
    await s.glide(cx + (Math.random() * 16 - 8), cy + (Math.random() * 30 - 15), approach);
    s.mark('down', { name });
    await s.press(0.08);
    await s.drag(s.mouse.x + dir * 196, s.mouse.y - 14, pull);
    await s.hold(linger);
    s.mark('up', { name });
    await s.release(0.03);
    await s.until(async () => (await topCard(page)) !== name, 'fly', 10);
    const now = await balance(page);
    s.mark(dir > 0 ? 'gave' : 'passed', { name, was, now });
    if (dir > 0) s.clip.gifts.push({ t: s.t, name, was, now });
    await s.hold(after);
  };
  await swipe(1, { approach: 0.7, pull: 0.9, linger: 0.25, after: 1.6 });
  s.clip.facts.after = await balance(page);

  // 4. several quick swipes across the next cards
  await s.start('swipes');
  s.clip.gifts = [];
  await s.hold(0.3);
  for (let i = 0; i < 5; i++) await swipe(1, { approach: i ? 0.22 : 0.36, pull: 0.3, linger: 0.03, after: 0.16 });
  await s.hold(1.2);
  s.clip.facts.after = await balance(page);
  await s.save();

  // 5. not filmed: go round the deck with the buttons until the target has five gifts
  const counts = {};
  const tally = JSON.parse(await readFile(`${OUT}/swipe1.json`, 'utf8')).gifts.concat(JSON.parse(await readFile(`${OUT}/swipes.json`, 'utf8')).gifts);
  for (const g of tally) counts[g.name] = (counts[g.name] ?? 0) + 1;
  for (let guard = 0; (counts[TARGET] ?? 0) < TARGET_GIFTS && guard < 80; guard++) {
    const name = await topCard(page);
    const isTarget = name === TARGET;
    await page.getByRole('button', { name: isTarget ? /^Give .* to / : /^Pass on / }).first().click();
    for (let i = 0; i < 40 && (await topCard(page)) === name; i++) { await page.clock.runFor(40); await sleep(5); }
    if (isTarget) counts[name] = (counts[name] ?? 0) + 1;
  }
  // the queue goes to the server every four seconds of page time
  await s.pass(5000); await sleep(600); await s.pass(1000);
  state.donor = await page.evaluate(() => localStorage.getItem('giveswipe.token'));
  state.gifts = counts;
  state.balance = await balance(page);
  await saveState();
  console.log('capture: gifts', JSON.stringify(counts), 'balance', state.balance);
  await ctx.close();
}

async function went() {
  if (!state.donor) throw new Error('capture: no donor yet; run the phone group first');
  const { ctx, page, s } = await open(PW, PH, `${ORIGIN}/app/giving`, {
    init: { ...donorInit, arg: state.donor }, ready: (p) => p.getByText('Where it went').waitFor(),
  });
  await sleep(800); await s.pass(600);
  const sc = await scroller(page);
  await s.start('went');
  await s.hold(1.0);
  const t0 = await bodyText(page);
  s.clip.facts.stats = t0.match(/Your giving[\s\S]*?Swipes are bundled/)?.[0].split('\n').map((x) => x.trim()).filter(Boolean).slice(1, -1) ?? null;
  const y = (await page.getByText('Where it went').boundingBox()).y;
  s.mouse.x = PW * 0.6; s.mouse.y = PH * 0.7; await page.mouse.move(s.mouse.x, s.mouse.y);
  await s.scroll(sc, y - 110, 1.1);
  s.mark('rows');
  s.clip.facts.at = { box: { x: 14, y: Math.round((await page.getByText('Where it went').boundingBox()).y - 18) } }; // the heading and the first rows
  await s.hold(3.0);
  s.clip.facts.rows = (await bodyText(page)).split('Where it went')[1]?.split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 30) ?? null;
  await s.save();
  console.log('capture: where it went:', JSON.stringify(s.clip?.facts ?? ''), (await bodyText(page)).split('Where it went')[1]?.replace(/\n+/g, ' | ').slice(0, 300));
  await ctx.close();
}

// ------------------------------------------------------------------------------ the website
const WW = 1040, WH = 640;

async function apply() {
  if (state.statusUrl) { console.log('capture: already applied on this server:', state.statusUrl.replace(/token=.*/, 'token=…')); return; }
  const { ctx, page, s } = await open(WW, WH, `${ORIGIN}/apply`, { ready: (p) => p.locator('#category option').nth(1).waitFor({ state: 'attached' }) });
  await s.start('apply');
  await s.hold(0.6);
  const type = async (sel, text) => {
    await s.to(page.locator(sel), 0.35);
    await page.locator(sel).click(); // focus
    for (let i = 0; i < text.length; i += 4) { await page.keyboard.type(text.slice(i, i + 4)); await s.tick(); }
    await s.hold(0.1);
  };
  await type('#name', APPLICANT.name);
  await type('#mission', APPLICANT.mission);
  await type('#website', APPLICANT.website);
  await type('#email', APPLICANT.email);
  await page.locator('#lightningAddress').scrollIntoViewIfNeeded();
  await s.hold(0.2);
  await type('#lightningAddress', APPLICANT.lightningAddress);
  await page.locator('#category').selectOption(APPLICANT.category);
  await s.hold(0.3);
  await page.locator('#submit').scrollIntoViewIfNeeded();
  await s.hold(0.3);
  await s.tap(page.locator('#submit'), 'submit', 0.5);
  await s.until(async () => (await page.locator('#done').isVisible()) || (await page.locator('#error').isVisible()), 'apply', 60);
  if (await page.locator('#error').isVisible()) throw new Error(`capture: the application was refused: ${await page.locator('#error').textContent()}`);
  s.mark('done');
  await page.evaluate(() => window.scrollTo(0, 0));
  await s.hold(2.0);
  state.statusUrl = await page.locator('#statusLink').getAttribute('href');
  state.applicant = APPLICANT;
  await saveState();
  await s.save();
  await ctx.close();
}

async function status() {
  if (!state.statusUrl) throw new Error('capture: no application yet; run the apply group first');
  const { ctx, page, s } = await open(WW, WH, state.statusUrl, { ready: (p) => p.locator('#out .card').first().waitFor() });
  await s.start('status');
  const body = await bodyText(page);
  s.clip.facts.verified = /Domain verified/.test(body);
  s.clip.facts.text = body.split('\n').map((x) => x.trim()).filter(Boolean);
  const box = async (text) => { const b = await page.getByText(text, { exact: false }).first().boundingBox(); return b ? { x: b.x, y: b.y + await page.evaluate(() => scrollY), w: b.width, h: b.height } : null; };
  s.clip.facts.at = {};
  for (const k of ['Verify ', 'Option 1', 'Option 2', 'Option 3', 'Check now', 'Domain verified']) s.clip.facts.at[k.trim()] = await box(k).catch(() => null);
  s.clip.facts.pageHeight = await page.evaluate(() => document.documentElement.scrollHeight);
  s.mouse.x = WW * 0.7; s.mouse.y = WH * 0.55; await page.mouse.move(s.mouse.x, s.mouse.y);
  await s.hold(1.0);
  const root = await page.evaluateHandle(() => document.scrollingElement);
  const o1 = s.clip.facts.at['Option 1'];
  if (o1) {
    await s.scroll(root, o1.y - 120, 1.2);
    s.mark('options', { scrollY: await page.evaluate(() => scrollY) });
    await s.hold(2.2);
    const max = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
    await s.scroll(root, max - (await page.evaluate(() => scrollY)), 1.2);
    s.mark('bottom', { scrollY: await page.evaluate(() => scrollY) });
    await s.hold(1.6);
  } else {
    await s.hold(3);
  }
  await s.save();
  await ctx.close();
}

async function verify() {
  if (!state.statusUrl) throw new Error('capture: no application yet; run the apply group first');
  const { ctx, page, s } = await open(WW, WH, state.statusUrl, { ready: (p) => p.locator('#out .card').first().waitFor() });
  await s.start('verify');
  const btn = page.getByRole('button', { name: 'Check now' });
  if (await btn.count()) {
    await btn.scrollIntoViewIfNeeded();
    await s.hold(0.6);
    await s.tap(btn, 'check', 0.6);
    await s.until(has(page, /Domain verified/), 'verify', 60);
    s.mark('verified');
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await s.hold(2.5);
  s.clip.facts.text = (await bodyText(page)).split('\n').map((x) => x.trim()).filter(Boolean);
  await s.save();
  await ctx.close();
}

async function admin() {
  // the admin token is put where the page keeps it (this tab's sessionStorage), so it is never on screen
  const { ctx, page, s } = await open(WW, WH, `${ORIGIN}/admin`, {
    init: { fn: (t) => { try { sessionStorage.setItem('giveswipe-admin-token', t); } catch {} }, arg: ADMIN },
    ready: (p) => p.locator('#stats .stat').first().waitFor(),
  });
  const tiles = () => page.$$eval('#stats .stat', (l) => l.map((d) => [d.querySelector('b').textContent, d.querySelector('span').textContent]));
  const rows = () => page.$$eval('#payoutRows tr', (l) => l.map((r) => [...r.querySelectorAll('td')].map((d) => d.innerText.trim().replace(/\s*\n\s*/g, ' / '))));
  const rect = async (sel) => { const b = await page.locator(sel).first().boundingBox(); return b ? { x: b.x, y: b.y, w: b.width, h: b.height } : null; };
  await s.start('settle');
  s.clip.facts.before = await tiles();
  s.clip.facts.at = { stats: await rect('#stats'), tabs: await rect('.tabs') };
  await s.hold(1.4);
  await s.tap(page.locator('[data-tab="payouts"]'), 'tab-payouts', 0.8);
  await s.until(async () => page.locator('#payouts').isVisible(), 'payouts', 20);
  await s.hold(0.5);
  s.clip.facts.rowsBefore = await rows();
  s.clip.facts.at.settle = await rect('#settle');
  s.clip.facts.at.table = await rect('#payouts table');
  await s.tap(page.locator('#settle'), 'tap-settle', 0.7);
  await s.until(async () => /attempted|progress|[a-z]{4,}/i.test(await page.locator('#settleMsg').textContent()) && !/Settling/.test(await page.locator('#settleMsg').textContent()), 'settle', 180);
  s.mark('settled');
  await s.hold(0.4);
  s.clip.facts.message = await page.locator('#settleMsg').textContent();
  s.clip.facts.after = await tiles();
  s.clip.facts.rows = await rows();
  s.clip.facts.at.row = await rect('#payoutRows tr');
  s.clip.facts.at.tableAfter = await rect('#payouts table');
  s.clip.facts.alerts = await page.locator('#alerts').innerText();
  await s.hold(3.0);
  await s.save();
  console.log('capture: settlement:', s.clip?.facts ?? '', JSON.stringify(await rows()).slice(0, 400));
  await ctx.close();
}

async function landing() {
  // The landing page animates in CSS, which page.clock cannot hold still. So it is filmed on
  // real time with the page's animations slowed to RATE (CDP Animation.setPlaybackRate) and
  // every frame stamped with the page's own time: played back, the animation runs at its
  // real speed, with more frames than a real-time capture would catch.
  const RATE = +opt('--landing-rate', 0.25), LENGTH = +opt('--landing-seconds', 9), DOWN = +opt('--landing-scroll', 640);
  const ctx = await browser.newContext({ viewport: { width: WW, height: WH }, deviceScaleFactor: DPR });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.error('page:', e.message));
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Animation.enable');
  await cdp.send('Animation.setPlaybackRate', { playbackRate: RATE });
  await page.goto(`${ORIGIN}/`, { waitUntil: 'networkidle' });
  await cdp.send('Animation.setPlaybackRate', { playbackRate: RATE });
  await page.evaluate(() => Promise.all([document.fonts.ready, ...[...document.images].map((i) => i.decode().catch(() => {}))]));
  const s = new Shoot(page, WW, WH);
  await s.start('landing');
  s.clip.facts.title = await page.title();
  s.clip.facts.h1 = await page.locator('h1').first().innerText().catch(() => null);
  s.clip.facts.pageHeight = await page.evaluate(() => document.documentElement.scrollHeight);
  s.clip.facts.rate = RATE;
  const max = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
  const down = Math.min(max, DOWN);
  // the top of the page for a while, then a slow scroll down
  const HOLD = +opt('--landing-hold', 3.4);
  const at = (t) => down * ease((t - HOLD) / Math.max(LENGTH - HOLD - 1.2, 1));
  const t0 = Date.now();
  let last = -1;
  for (;;) {
    const t = (Date.now() - t0) / 1000 * RATE;
    if (t > LENGTH) break;
    if (t - last < 1 / FPS) { await sleep(3); continue; } // no more than the film's 30 frames a second
    last = t;
    await page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), at(t));
    await s.snapAt(t);
  }
  s.clip.facts.scrolled = await page.evaluate(() => scrollY);
  await s.save();
  await ctx.close();
}

const RUN = { phone, went, apply, status, verify, admin, landing };
try {
  for (const g of groups) {
    if (!RUN[g]) throw new Error(`capture: no group ${g} (have ${Object.keys(RUN).join(', ')})`);
    console.log(`capture: ${g} on ${ORIGIN}`);
    await RUN[g]();
  }
} finally {
  await browser.close();
}
