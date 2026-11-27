// Demo mode and the pieces the public demo leans on: seeding, the test ecash
// faucet, the stand-in wallet for *.test charities, and static serving of the
// web app. The last suite needs the dev mint (see cashu.test.ts) and is skipped
// without it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { buildApp } from "../src/app.ts";
import { CashuRail } from "../src/cashu-rail.ts";
import { Charities } from "../src/charities.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { DEMO_CHARITIES, Faucet, seedDemoCharities, testDomainResolver, testDomainVerifier, testWalletFetch } from "../src/demo.ts";
import { makeDomainVerifier } from "../src/domains.ts";
import { clientIp, locateStatic, makeHandler, parseRange, Router } from "../src/http.ts";
import { makeResolver } from "../src/lnaddress.ts";
import { MockRail } from "../src/rails.ts";

const ADMIN = "demo-test-admin";
const MINT = (process.env.CASHU_TEST_MINT_URL ?? "http://localhost:3338").replace(/\/$/, "");
const mintUp = await fetch(`${MINT}/v1/info`, { signal: AbortSignal.timeout(2000) })
  .then((r) => r.ok)
  .catch(() => false);

const listen = (server: Server) =>
  new Promise<string>((done) => server.listen(0, () => done(`http://localhost:${(server.address() as AddressInfo).port}`)));

const caller = (base: () => string) => async (method: string, path: string, body?: unknown, token?: string) => {
  const res = await fetch(base() + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};

describe("demo charities", () => {
  test("an empty database gets the fictional set, approved and verified, in order", () => {
    const db = openDb(":memory:");
    assert.equal(seedDemoCharities(db), DEMO_CHARITIES.length);
    const listed = new Charities(db, makeResolver(), makeDomainVerifier()).listApproved();
    assert.deepEqual(
      listed.map((c) => c.name),
      DEMO_CHARITIES.map((c) => c.name),
    );
    assert.equal(listed[0].verifiedDomain, "riverbend-rescue.test");
    assert.equal(listed[0].imageUrl, "/demo/riverbend-rescue.jpg");
    for (const c of listed) assert.match(c.verifiedDomain ?? "", /\.test$/, "demo charities live on reserved .test domains");
  });

  test("seeding twice, or into a database that already has a charity, adds nothing", () => {
    const db = openDb(":memory:");
    seedDemoCharities(db);
    assert.equal(seedDemoCharities(db), 0);
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM charities`).get() as any).n, DEMO_CHARITIES.length);
  });
});

describe("the test ecash faucet endpoint", () => {
  let base = "";
  let app: ReturnType<typeof buildApp>;
  const call = caller(() => base);
  const drips: number[] = [];

  before(async () => {
    const config = { ...loadConfig({ ADMIN_TOKEN: ADMIN } as any), dbPath: ":memory:", demoFaucetCents: 200 };
    const faucet = {
      drip: async (sats: number) => {
        drips.push(sats);
        return { token: "cashuBdemo", sats, mint: "http://mint.test" };
      },
    };
    app = buildApp({ config, db: openDb(":memory:"), rail: new MockRail(), resolve: makeResolver(), faucet });
    base = await listen(app.server);
  });
  after(() => app.server.close());

  test("config says the server is a demo with a faucet", async () => {
    const c = await call("GET", "/api/config");
    assert.deepEqual(c.body.demo, { faucet: true });
  });

  test("only a donor can ask, and gets about two dollars of sats", async () => {
    assert.equal((await call("POST", "/api/demo/faucet", {})).status, 401);
    const { token } = (await call("POST", "/api/users")).body;
    const r = await call("POST", "/api/demo/faucet", {}, token);
    assert.equal(r.status, 200);
    assert.equal(r.body.token, "cashuBdemo");
    assert.equal(r.body.sats, 2000, "$2.00 at the mock rail's $100k per BTC");
  });

  test("a donor can't drain it: six an hour", async () => {
    const { token } = (await call("POST", "/api/users")).body;
    for (let i = 0; i < 6; i++) assert.equal((await call("POST", "/api/demo/faucet", {}, token)).status, 200);
    assert.equal((await call("POST", "/api/demo/faucet", {}, token)).status, 429);
  });

  test("a server without a faucet has no such endpoint and says it is not a demo", async () => {
    const plain = buildApp({
      config: { ...loadConfig({ ADMIN_TOKEN: ADMIN } as any), dbPath: ":memory:" },
      db: openDb(":memory:"),
      rail: new MockRail(),
      resolve: makeResolver(),
    });
    const url = await listen(plain.server);
    const c = caller(() => url);
    assert.equal((await c("GET", "/api/config")).body.demo, null);
    const { token } = (await c("POST", "/api/users")).body;
    assert.equal((await c("POST", "/api/demo/faucet", {}, token)).status, 404);
    plain.server.close();
  });
});

describe("asking the mint about an unpaid invoice", () => {
  const rail = () =>
    new CashuRail({ mintUrl: "http://mint.test", db: openDb(":memory:"), resolve: makeResolver(), price: async () => 100_000 });

  test("one quote: soon at first, then no more often than every six seconds", () => {
    const r = rail();
    const t0 = 1_000_000;
    const asked: number[] = [];
    for (let ms = 0; ms <= 30_000; ms += 500) if (r.mayAskAbout("q1", t0 + ms)) asked.push(ms / 1000);
    assert.deepEqual(asked, [0, 2, 5, 9, 14, 20, 26]);
  });

  test("a quote that stays unpaid for long gets a rest, so the mint's per-URL window can close", () => {
    const r = rail();
    const t0 = 3_000_000;
    const asked: number[] = [];
    for (let ms = 0; ms <= 10 * 60_000; ms += 500) if (r.mayAskAbout("slow-payer", t0 + ms)) asked.push(ms);
    const gaps = asked.slice(1).map((at, i) => at - asked[i]);
    assert.ok(gaps[14] >= 65_000, `after the 15th question the next one waits (${gaps[14]} ms)`);
    for (let from = 0; from < asked.length; from++) {
      const inAMinute = asked.filter((at) => at >= asked[from] && at < asked[from] + 60_000).length;
      assert.ok(inAMinute <= 15, `${inAMinute} questions about one quote within a minute`);
    }
  });

  test("all quotes together stay under the mint's limit for one address", () => {
    const r = rail();
    const t0 = 2_000_000;
    let allowed = 0;
    for (let i = 0; i < 100; i++) if (r.mayAskAbout(`quote-${i}`, t0 + i)) allowed++;
    assert.equal(allowed, 16, "a hundred donors polling at once cost 16 requests, not 100");
    // The rest of the minute's 24 is kept for the server's own sweep, which goes
    // through open top-ups in turn. No client can use it up.
    let swept = 0;
    for (let i = 0; i < 100; i++) if (r.mayAskAbout(`other-${i}`, t0 + 200 + i, true)) swept++;
    assert.equal(swept, 8);
    assert.equal(r.mayAskAbout("quote-0", t0 + 61_000), true, "and a minute later there is room again");
  });

  test("the sweep's questions don't come out of the apps' share", () => {
    const r = rail();
    const t0 = 4_000_000;
    // A minute of the sweep at its usual pace, with invoices nobody has paid.
    let swept = 0;
    for (let i = 0; i < 12; i++) if (r.mayAskAbout(`stale-${i}`, t0 + i * 5000, true)) swept++;
    assert.equal(swept, 12, "with no app asking, the sweep may use what is left over");
    let allowed = 0;
    for (let i = 0; i < 100; i++) if (r.mayAskAbout(`donor-${i}`, t0 + 55_100 + i)) allowed++;
    assert.equal(allowed, 16, "and the apps still get all of their 16");
    assert.equal(r.mayAskAbout("stale-again", t0 + 55_300, true), false, "by then the minute is used up for the sweep too");
  });
});

describe("who is calling", () => {
  test("without TRUST_PROXY the socket address is used and the header is ignored", () => {
    assert.equal(clientIp("6.6.6.6", "10.0.0.9", undefined), "10.0.0.9");
    assert.equal(clientIp("6.6.6.6", "10.0.0.9", "0"), "10.0.0.9");
  });

  test("each trusted proxy appended one address, so the client is that many from the right", () => {
    assert.equal(clientIp("203.0.113.7", "127.0.0.1", "1"), "203.0.113.7");
    assert.equal(clientIp("203.0.113.7, 198.51.100.2", "127.0.0.1", "2"), "203.0.113.7");
  });

  test("addresses a client put in the header itself are not believed", () => {
    assert.equal(clientIp("1.1.1.1, 203.0.113.7", "127.0.0.1", "1"), "203.0.113.7");
    assert.equal(clientIp("1.1.1.1, 2.2.2.2, 203.0.113.7, 198.51.100.2", "127.0.0.1", "2"), "203.0.113.7");
  });

  test("a shorter chain than expected falls back to its first entry, an empty one to the socket", () => {
    assert.equal(clientIp("203.0.113.7", "127.0.0.1", "3"), "203.0.113.7");
    assert.equal(clientIp(undefined, "127.0.0.1", "2"), "127.0.0.1");
  });
});

describe("static files and the web app", () => {
  let base = "";
  let server: Server;
  let dir = "";

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "giveswipe-static-"));
    mkdirSync(join(dir, "app/_expo/static/js"), { recursive: true });
    writeFileSync(join(dir, "index.html"), "<h1>landing</h1>");
    writeFileSync(join(dir, "clip.mp4"), "0123456789");
    writeFileSync(join(dir, "app/index.html"), "<div>swipe</div>");
    writeFileSync(join(dir, "app/giving.html"), "<div>giving</div>");
    writeFileSync(join(dir, "app/_expo/static/js/entry-abc123.js"), "console.log(1)");
    writeFileSync(join(dir, "../giveswipe-secret.txt"), "outside");
    server = createServer(makeHandler(new Router(), `${dir}/`, { "/": "index.html" }));
    base = await listen(server);
  });
  after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(dir, "../giveswipe-secret.txt"), { force: true });
  });

  test("paths map to files", () => {
    const pages = { "/": "index.html", "/apply": "apply.html" };
    assert.deepEqual(locateStatic("/apply", pages), { rel: "apply.html", app: false });
    assert.deepEqual(locateStatic("/styles.css", pages), { rel: "/styles.css", app: false });
    assert.deepEqual(locateStatic("/app", pages), { rel: "app/index.html", app: true });
    assert.deepEqual(locateStatic("/app/", pages), { rel: "app/index.html", app: true });
    assert.deepEqual(locateStatic("/app/giving", pages), { rel: "app/giving.html", app: true });
    assert.deepEqual(locateStatic("/app/_expo/static/js/entry-abc123.js", pages), {
      rel: "app/_expo/static/js/entry-abc123.js",
      app: true,
    });
    assert.deepEqual(locateStatic("/apple", pages), { rel: "/apple", app: false });
  });

  test("the app's routes and hashed assets are served, with a policy that lets its own scripts run", async () => {
    const home = await fetch(`${base}/app`);
    assert.equal(home.status, 200);
    assert.equal(await home.text(), "<div>swipe</div>");
    assert.match(home.headers.get("content-security-policy") ?? "", /script-src 'self' 'unsafe-inline'/);
    assert.equal(await (await fetch(`${base}/app/giving`)).text(), "<div>giving</div>");
    const js = await fetch(`${base}/app/_expo/static/js/entry-abc123.js`);
    assert.match(js.headers.get("content-type") ?? "", /javascript/);
    assert.match(js.headers.get("cache-control") ?? "", /immutable/);
    assert.equal((await fetch(`${base}/app/nope`)).status, 404);
  });

  test("the website keeps the strict policy", async () => {
    const res = await fetch(`${base}/`);
    assert.match(res.headers.get("content-security-policy") ?? "", /script-src 'self';/);
    assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  });

  test("a byte range gets exactly those bytes, as video players need", async () => {
    const part = await fetch(`${base}/clip.mp4`, { headers: { range: "bytes=2-5" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), "bytes 2-5/10");
    assert.equal(part.headers.get("content-type"), "video/mp4");
    assert.equal(await part.text(), "2345");
    assert.equal(await (await fetch(`${base}/clip.mp4`, { headers: { range: "bytes=-3" } })).text(), "789");
    assert.equal(await (await fetch(`${base}/clip.mp4`, { headers: { range: "bytes=7-" } })).text(), "789");
    assert.equal((await fetch(`${base}/clip.mp4`, { headers: { range: "bytes=50-60" } })).status, 416);
    assert.deepEqual(parseRange("bytes=0-0", 10), [0, 0]);
    assert.equal(parseRange("items=0-1", 10), null);
    assert.equal(parseRange(undefined, 10), null);
  });

  test("HEAD answers without a body; other methods are refused", async () => {
    const head = await fetch(`${base}/clip.mp4`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), "10");
    assert.equal(await head.text(), "");
    assert.equal((await fetch(`${base}/clip.mp4`, { method: "DELETE" })).status, 405);
  });

  test("a request target the URL parser refuses gets a 400 and the server lives on", async () => {
    const { request } = await import("node:http");
    const port = Number(new URL(base).port);
    for (const path of ["//", "///", "//[", "/\\["]) {
      const status = await new Promise<number>((done, fail) => {
        request({ port, path, method: "GET" }, (res) => {
          res.resume();
          done(res.statusCode ?? 0);
        })
          .on("error", fail)
          .end();
      });
      assert.ok(status === 400 || status === 404, `${path} answered ${status}`);
    }
    assert.equal((await fetch(`${base}/`)).status, 200);
  });

  test("nothing outside the public folder can be read", async () => {
    for (const path of ["/../giveswipe-secret.txt", "/%2e%2e/giveswipe-secret.txt", "/app/%2e%2e/%2e%2e/giveswipe-secret.txt", "/app/..%2f..%2fgiveswipe-secret.txt"]) {
      const res = await fetch(base + path);
      assert.equal(res.status, 404, path);
      assert.doesNotMatch(await res.text(), /outside/);
    }
  });
});

describe("demo mode on a real mint", { skip: mintUp ? false : `no mint at ${MINT}` }, () => {
  const RATE = 100_000; // USD per BTC, so 1 sat = 0.1 cent
  let base = "";
  let app: ReturnType<typeof buildApp>;
  const call = caller(() => base);

  before(async () => {
    const config = {
      ...loadConfig({ ADMIN_TOKEN: ADMIN, CASHU_MINT_URL: MINT, DEV_TEST_DOMAINS: "1", DEMO_SEED: "1", DEMO_FAUCET: "1" } as any),
      dbPath: ":memory:",
      payoutMinCents: 25,
    };
    const db = openDb(":memory:");
    const resolve = testDomainResolver(makeResolver());
    const rail = new CashuRail({ mintUrl: MINT, db, resolve, price: async () => RATE, fetchImpl: testWalletFetch(MINT) });
    seedDemoCharities(db);
    app = buildApp({
      config,
      db,
      rail,
      resolve,
      verifyDomain: testDomainVerifier(makeDomainVerifier()),
      faucet: new Faucet(rail.mintUrl),
    });
    base = await listen(app.server);
  });
  after(() => app.server.close());

  test("the stand-in charity wallet hands out an invoice for exactly what was asked, on .test only", async () => {
    let passedOn = "";
    const f = testWalletFetch(MINT, (async (url: URL | string) => {
      passedOn = String(url);
      return new Response("{}");
    }) as typeof fetch);
    const res = await f("https://riverbend-rescue.test/cb?amount=250000");
    const body = (await res.json()) as any;
    assert.match(body.pr, /^lnbc/);
    assert.equal(passedOn, "", "a .test callback never reaches the network");
    assert.equal(((await (await f("https://riverbend-rescue.test/cb?amount=1500")).json()) as any).status, "ERROR");
    await f("https://wallet.example.org/cb?amount=250000");
    assert.equal(passedOn, "https://wallet.example.org/cb?amount=250000");
  });

  test("faucet, top up, swipe, settle: the charity is paid by the mint and the books balance", async () => {
    const { token } = (await call("POST", "/api/users")).body;

    const drip = await call("POST", "/api/demo/faucet", {}, token);
    assert.equal(drip.status, 200, JSON.stringify(drip.body));
    assert.equal(drip.body.sats, 2000);
    assert.match(drip.body.token, /^cashu[AB]/);

    const topup = await call("POST", "/api/topups/ecash", { token: drip.body.token }, token);
    assert.equal(topup.status, 200, JSON.stringify(topup.body));
    assert.equal(topup.body.method, "ecash");
    assert.ok(topup.body.cents > 190 && topup.body.cents <= 200, `credited ${topup.body.cents} cents`);
    const again = await call("POST", "/api/topups/ecash", { token: drip.body.token }, token);
    assert.equal(again.status, 400, "the same token can't be redeemed twice");

    const charities = (await call("GET", "/api/charities")).body.charities;
    assert.equal(charities.length, DEMO_CHARITIES.length);
    const riverbend = charities[0];
    assert.equal(riverbend.verifiedDomain, "riverbend-rescue.test");

    const swipes = Array.from({ length: 5 }, (_, i) => ({ id: `demo-swipe-${i}-${Date.now()}`, charityId: riverbend.id, cents: 5 }));
    const gave = await call("POST", "/api/donations", { donations: swipes }, token);
    assert.ok(gave.body.results.every((r: any) => r.status === "accepted"), JSON.stringify(gave.body));

    const settled = await call("POST", "/api/admin/settle", {}, ADMIN);
    assert.equal(settled.status, 200, JSON.stringify(settled.body));
    assert.equal(settled.body.payouts.length, 1);
    const payout = settled.body.payouts[0];
    assert.equal(payout.status, "sent", JSON.stringify(payout));
    assert.equal(payout.cents, 25);
    // 25 cents is 250 sats here. 4 of them stay in the pool to pay the mint's fees.
    assert.equal(payout.sats, 246);
    assert.equal(payout.lightningAddress, "give@riverbend-rescue.test");

    const me = (await call("GET", "/api/me", undefined, token)).body;
    assert.equal(me.deliveredCents, 25);
    assert.equal(me.balanceCents, topup.body.cents - 25);

    const stats = (await call("GET", "/api/admin/stats", undefined, ADMIN)).body;
    assert.equal(stats.ledger.balanced, true);
    assert.equal(stats.pool.pendingSats, 0);
    assert.equal(stats.pool.unspentSats, topup.body.sats - 246 - payout.feeSats, "pool = what came in, less the payout and its fee");
    assert.ok(payout.feeSats <= 4, `the fee (${payout.feeSats} sats) fits in what was kept back`);
    assert.equal(stats.pool.shortSats, 0, "the pool covers every balance and unpaid donation");
  });
});
