import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { makeDomainVerifier, metaTokens } from "../src/domains.ts";
import { bad } from "../src/errors.ts";
import { makeResolver, type Resolver } from "../src/lnaddress.ts";
import { MockRail } from "../src/rails.ts";

const ADMIN = "test-admin-token";

// Lightning Addresses under good.example resolve; anything else fails.
const resolve: Resolver = async (raw) => {
  const address = raw.trim().toLowerCase();
  if (!address.endsWith("@good.example")) throw bad("unreachable");
  return { address, callback: "https://good.example/cb", minSendableMsat: 1000, maxSendableMsat: 1e11 };
};

// A small fake internet for domain verification: TXT records, web pages, and
// hosts that resolve to private addresses.
const txt = new Map<string, string[][]>();
const web = new Map<string, { body?: string; location?: string; status?: number }>();
const privateHosts = new Set<string>();
const verifyDomain = makeDomainVerifier({
  resolveTxt: async (name) => {
    const r = txt.get(name);
    if (!r) throw Object.assign(new Error("no data"), { code: "ENODATA" });
    return r;
  },
  lookup: async (host) => (privateHosts.has(host) ? ["10.0.0.5"] : ["93.184.216.34"]),
  fetchImpl: (async (url: URL | string) => {
    const page = web.get(String(url));
    if (!page) return new Response("not found", { status: 404 });
    if (page.location) return new Response(null, { status: 301, headers: { location: page.location } });
    return new Response(page.body ?? "", { status: page.status ?? 200 });
  }) as typeof fetch,
});

/** Publish the DNS TXT record an application was asked for. */
const publishTxt = (applied: any) => txt.set(applied.verification.domain, [[applied.verification.dns.value]]);

let base = "";
let rail: MockRail;
let app: ReturnType<typeof buildApp>;

async function call(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const application = (n: number) => ({
  name: `Charity ${n}`,
  mission: "We plant trees in places that lost them to wildfire.",
  website: `charity${n}.example.org`,
  email: `team@charity${n}.example.org`,
  lightningAddress: `donate${n}@good.example`,
  category: "environment",
});

before(async () => {
  const config = {
    ...loadConfig({ ADMIN_TOKEN: ADMIN } as any),
    dbPath: ":memory:",
    dailyCapCents: 300,
    payoutMinCents: 100,
    applyLimitPerHour: 1000,
  };
  rail = new MockRail();
  app = buildApp({ config, db: openDb(":memory:"), rail, resolve, verifyDomain });
  await new Promise<void>((ok) => app.server.listen(0, ok));
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
after(() => app.server.close());

describe("charity approval queue", () => {
  test("application needs a working lightning address", async () => {
    const r = await call("POST", "/api/charities/apply", { ...application(0), lightningAddress: "x@nowhere.example" });
    assert.equal(r.status, 400);
  });

  test("apply -> pending -> approve -> listed", async () => {
    const a = await call("POST", "/api/charities/apply", application(1));
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.status, "pending");

    // not listed for donors yet
    assert.equal((await call("GET", "/api/charities")).body.charities.length, 0);

    // applicant can check status with their token only
    assert.equal((await call("GET", `/api/charities/applications/${a.body.id}?token=nope`)).status, 404);
    const s = await call("GET", `/api/charities/applications/${a.body.id}?token=${a.body.statusToken}`);
    assert.equal(s.body.status, "pending");

    // admin queue requires the admin token
    assert.equal((await call("GET", "/api/admin/charities")).status, 401);
    const q = await call("GET", "/api/admin/charities?status=pending", undefined, ADMIN);
    assert.equal(q.body.charities.length, 1);
    assert.equal(q.body.charities[0].lightningAddress, "donate1@good.example");

    // approval needs a verified domain
    const early = await call("POST", `/api/admin/charities/${a.body.id}/review`, { decision: "approve" }, ADMIN);
    assert.equal(early.status, 409);
    assert.match(early.body.error, /charity1\.example\.org is not verified/);
    publishTxt(a.body);

    const rev = await call("POST", `/api/admin/charities/${a.body.id}/review`, { decision: "approve" }, ADMIN);
    assert.equal(rev.body.status, "approved");
    assert.equal(rev.body.domainVerified, true);
    assert.equal(rev.body.domainMethod, "dns");
    const listed = await call("GET", "/api/charities");
    assert.equal(listed.body.charities.length, 1);
    assert.equal(listed.body.charities[0].lightningAddress, undefined, "public list hides payout details");
    assert.equal(listed.body.charities[0].verifiedDomain, "charity1.example.org");
  });

  test("duplicate lightning address is refused", async () => {
    const r = await call("POST", "/api/charities/apply", { ...application(9), lightningAddress: "donate1@good.example" });
    assert.equal(r.status, 400);
  });

  test("reject with a note shows on the status page", async () => {
    const a = await call("POST", "/api/charities/apply", application(2));
    await call("POST", `/api/admin/charities/${a.body.id}/review`, { decision: "reject", note: "Need a tax ID" }, ADMIN);
    const s = await call("GET", `/api/charities/applications/${a.body.id}?token=${a.body.statusToken}`);
    assert.equal(s.body.status, "rejected");
    assert.equal(s.body.reviewNote, "Need a tax ID");
  });
});

describe("micro-donations", () => {
  let token = "";
  let charityId = "";
  let n = 0;
  const swipe = (cents?: number, id = `swipe-${++n}-${Date.now()}`) => ({ id, charityId, cents });

  before(async () => {
    token = (await call("POST", "/api/users")).body.token;
    charityId = (await call("GET", "/api/charities")).body.charities[0].id;
  });

  test("cannot donate without balance", async () => {
    const r = await call("POST", "/api/donations", { donations: [swipe(5)] }, token);
    assert.equal(r.body.results[0].status, "rejected");
    assert.equal(r.body.results[0].reason, "insufficient balance");
  });

  test("top-up credits once the invoice is paid, and only once", async () => {
    const t = await call("POST", "/api/topups", { cents: 500 }, token);
    assert.equal(t.body.status, "pending");
    assert.equal(t.body.sats, 5000); // $5 at $100k/BTC
    assert.match(t.body.bolt11, /^lnmock/);
    assert.equal((await call("GET", `/api/topups/${t.body.id}`, undefined, token)).body.status, "pending");
    await call("POST", `/api/dev/topups/${t.body.id}/pay`);
    await call("GET", `/api/topups/${t.body.id}`, undefined, token);
    await call("GET", `/api/topups/${t.body.id}`, undefined, token);
    assert.equal((await call("GET", "/api/me", undefined, token)).body.balanceCents, 500);
  });

  test("a paid top-up is credited by the server's own sweep, even if the app never asks again", async () => {
    const donor = (await call("POST", "/api/users")).body.token;
    const t = await call("POST", "/api/topups", { cents: 200 }, donor);
    await call("POST", `/api/dev/topups/${t.body.id}/pay`);
    // The donor paid and closed the app: nobody polls GET /api/topups/:id.
    let credited = false;
    for (let i = 0; i < 20 && !credited; i++) credited = (await app.ledger.sweepTopups())?.credited === true && true;
    assert.equal((await call("GET", "/api/me", undefined, donor)).body.balanceCents, 200);
    assert.equal(await app.ledger.sweepTopups().then((r) => r?.id === t.body.id), false, "a paid top-up is not looked at again");
  });

  test("a donor can't keep more than three unpaid invoices open", async () => {
    const donor = (await call("POST", "/api/users")).body.token;
    for (let i = 0; i < 3; i++) assert.equal((await call("POST", "/api/topups", { cents: 100 }, donor)).status, 200);
    const fourth = await call("POST", "/api/topups", { cents: 100 }, donor);
    assert.equal(fourth.status, 429);
    assert.match(fourth.body.error, /invoices open/);
  });

  test("enforces the 5c ceiling per swipe", async () => {
    const r = await call("POST", "/api/donations", { donations: [swipe(6), swipe(0), swipe(2.5)] }, token);
    assert.deepEqual(
      r.body.results.map((x: any) => x.status),
      ["rejected", "rejected", "rejected"],
    );
  });

  test("batched swipes debit balance and retries are idempotent", async () => {
    const batch = [swipe(5), swipe(5), swipe(3), swipe()]; // last uses default 5c
    const r1 = await call("POST", "/api/donations", { donations: batch }, token);
    assert.deepEqual(
      r1.body.results.map((x: any) => x.status),
      ["accepted", "accepted", "accepted", "accepted"],
    );
    assert.equal(r1.body.balanceCents, 500 - 18);
    const r2 = await call("POST", "/api/donations", { donations: batch }, token);
    assert.ok(r2.body.results.every((x: any) => x.status === "duplicate"));
    assert.equal(r2.body.balanceCents, 482);
  });

  test("another donor cannot replay someone else's swipe id", async () => {
    const other = (await call("POST", "/api/users")).body.token;
    const r = await call("POST", "/api/donations", { donations: [{ id: "swipe-1-shared", charityId, cents: 1 }] }, token);
    assert.equal(r.body.results[0].status, "accepted");
    const r2 = await call("POST", "/api/donations", { donations: [{ id: "swipe-1-shared", charityId, cents: 1 }] }, other);
    assert.equal(r2.body.results[0].status, "rejected");
  });

  test("daily cap stops runaway swiping", async () => {
    // 19c spent so far, cap is 300c -> 56 more 5c swipes fit, the rest are refused
    const many = Array.from({ length: 60 }, () => swipe(5));
    const r = await call("POST", "/api/donations", { donations: many }, token);
    const accepted = r.body.results.filter((x: any) => x.status === "accepted").length;
    assert.equal(accepted, 56);
    assert.equal(r.body.results.at(-1).reason, "daily limit reached");
  });

  test("settlement pays the charity once for the whole batch", async () => {
    const before = await call("GET", "/api/admin/stats", undefined, ADMIN);
    assert.equal(before.body.ledger.pendingCents, 299);
    assert.equal(before.body.ledger.balanced, true);

    const s = await call("POST", "/api/admin/settle", {}, ADMIN);
    assert.equal(s.body.payouts.length, 1);
    const p = s.body.payouts[0];
    assert.equal(p.status, "sent");
    assert.equal(p.cents, 299);
    assert.equal(p.donationCount, 61);
    // 299 cents is 2,990 sats at $100k. 1.5% of it (45 sats) stays in the pool to pay the fees.
    assert.equal(p.sats, 2945);
    assert.equal(rail.payments.length, 1);
    assert.equal(rail.payments[0].sats, 2945);
    assert.equal(rail.payments[0].address, "donate1@good.example");

    const after = (await call("GET", "/api/admin/stats", undefined, ADMIN)).body.ledger;
    assert.equal(after.settledCents, 299);
    assert.equal(after.pendingCents, 0);
    assert.equal(after.balanced, true);
    assert.equal((await call("GET", "/api/me", undefined, token)).body.deliveredCents, 299);
  });
});

describe("payout failures", () => {
  let token = "";
  let charityId = "";
  let k = 0;
  const swipes = (count: number) =>
    Array.from({ length: count }, () => ({ id: `fail-${++k}-${Date.now()}`, charityId, cents: 5 }));

  before(async () => {
    token = (await call("POST", "/api/users")).body.token;
    const t = await call("POST", "/api/topups", { cents: 1000 }, token);
    await call("POST", `/api/dev/topups/${t.body.id}/pay`);
    await call("GET", `/api/topups/${t.body.id}`, undefined, token);
    const a = await call("POST", "/api/charities/apply", application(3));
    publishTxt(a.body);
    await call("POST", `/api/admin/charities/${a.body.id}/review`, { decision: "approve" }, ADMIN);
    charityId = a.body.id;
  });

  test("below threshold: nothing is paid", async () => {
    await call("POST", "/api/donations", { donations: swipes(10) }, token); // 50c
    const s = await call("POST", "/api/admin/settle", {}, ADMIN);
    assert.equal(s.body.payouts.length, 0);
  });

  test("definite failure returns donations to the pool for the next run", async () => {
    await call("POST", "/api/donations", { donations: swipes(10) }, token); // 100c total
    rail.failNext = "definite";
    const s = await call("POST", "/api/admin/settle", {}, ADMIN);
    assert.equal(s.body.payouts[0].status, "failed");
    const stats = (await call("GET", "/api/admin/stats", undefined, ADMIN)).body.ledger;
    assert.equal(stats.pendingCents, 100);
    const retry = await call("POST", "/api/admin/settle", {}, ADMIN);
    assert.equal(retry.body.payouts[0].status, "sent");
  });

  test("ambiguous failure parks the payout for an admin, never auto-retries", async () => {
    await call("POST", "/api/donations", { donations: swipes(20) }, token);
    rail.failNext = "unknown";
    const s = await call("POST", "/api/admin/settle", {}, ADMIN);
    const p = s.body.payouts[0];
    assert.equal(p.status, "unknown");
    const paymentsBefore = rail.payments.length;
    const again = await call("POST", "/api/admin/settle", {}, ADMIN);
    assert.equal(again.body.payouts.length, 0, "batched donations are not picked up again");
    assert.equal(rail.payments.length, paymentsBefore);

    const r = await call("POST", `/api/admin/payouts/${p.id}/resolve`, { outcome: "sent", ref: "checked-wallet" }, ADMIN);
    assert.equal(r.body.status, "sent");
    const stats = (await call("GET", "/api/admin/stats", undefined, ADMIN)).body.ledger;
    assert.equal(stats.unknownPayouts, 0);
    assert.equal(stats.inFlightCents, 0);
    assert.equal(stats.balanced, true);
  });

  test("a payout still in flight can't be resolved by hand, so it is never paid twice", async () => {
    await call("POST", "/api/donations", { donations: swipes(20) }, token);
    const real = rail.payLightningAddress.bind(rail);
    let finish!: () => void;
    const held = new Promise<void>((r) => (finish = r));
    rail.payLightningAddress = async (...args: Parameters<typeof real>) => {
      await held;
      return real(...args);
    };
    const paymentsBefore = rail.payments.length;
    const settling = call("POST", "/api/admin/settle", {}, ADMIN);
    let sending: any;
    for (let i = 0; i < 100 && !sending; i++) {
      sending = (await call("GET", "/api/admin/payouts", undefined, ADMIN)).body.payouts.find((p: any) => p.status === "sending");
      if (!sending) await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(sending, "the payout shows as sending while the rail is paying");
    const tooSoon = await call("POST", `/api/admin/payouts/${sending.id}/resolve`, { outcome: "failed" }, ADMIN);
    assert.equal(tooSoon.status, 409);
    assert.equal((await call("GET", "/api/admin/stats", undefined, ADMIN)).body.ledger.unknownPayouts, 0, "in flight is not unknown");
    finish();
    const s = await settling;
    rail.payLightningAddress = real;
    assert.equal(s.body.payouts[0].status, "sent");
    assert.equal(rail.payments.length, paymentsBefore + 1);
    const again = await call("POST", "/api/admin/settle", {}, ADMIN);
    assert.equal(again.body.payouts.length, 0, "nothing is left to pay a second time");
  });

  test("a payout that keeps failing the same way keeps one row, not one per run", async () => {
    const other = (await call("POST", "/api/users")).body.token;
    const t = await call("POST", "/api/topups", { cents: 500 }, other);
    await call("POST", `/api/dev/topups/${t.body.id}/pay`);
    await call("GET", `/api/topups/${t.body.id}`, undefined, other);
    const give = Array.from({ length: 20 }, (_, i) => ({ id: `stuck-${i}-${Date.now()}`, charityId, cents: 5 }));
    await call("POST", "/api/donations", { donations: give }, other);
    const failedRows = async () =>
      (await call("GET", "/api/admin/payouts", undefined, ADMIN)).body.payouts.filter((p: any) => p.status === "failed" && p.error === "route not found");
    const before = (await failedRows()).length;
    let first: any;
    for (let run = 0; run < 3; run++) {
      rail.failNext = "definite";
      const s = await call("POST", "/api/admin/settle", {}, ADMIN);
      assert.equal(s.body.payouts[0].status, "failed");
      first ??= s.body.payouts[0];
    }
    assert.equal((await failedRows()).length, before + 1, "three failed runs, one row");
    // The one row is the latest attempt: more swipes come in, and it shows them.
    const more = Array.from({ length: 20 }, (_, i) => ({ id: `stuck-more-${i}-${Date.now()}`, charityId, cents: 5 }));
    await call("POST", "/api/donations", { donations: more }, other);
    rail.failNext = "definite";
    const latest = (await call("POST", "/api/admin/settle", {}, ADMIN)).body.payouts[0];
    assert.equal(latest.cents, first.cents + 100);
    assert.equal(latest.donationCount, first.donationCount + 20);
    const rows = await failedRows();
    assert.equal(rows.length, before + 1, "still one row");
    assert.ok(rows.some((p: any) => p.id === latest.id && p.cents === latest.cents), "and it is the latest attempt");
    const s = await call("POST", "/api/admin/settle", {}, ADMIN);
    assert.equal(s.body.payouts[0].status, "sent", "and the donations were still there to pay");
  });

  test("payouts an admin marked failed each keep their own row", async () => {
    const other = (await call("POST", "/api/users")).body.token;
    const t = await call("POST", "/api/topups", { cents: 500 }, other);
    await call("POST", `/api/dev/topups/${t.body.id}/pay`);
    await call("GET", `/api/topups/${t.body.id}`, undefined, other);
    const ids: string[] = [];
    for (let run = 0; run < 2; run++) {
      const give = Array.from({ length: 20 }, (_, i) => ({ id: `unsure-${run}-${i}-${Date.now()}`, charityId, cents: 5 }));
      await call("POST", "/api/donations", { donations: give }, other);
      rail.failNext = "unknown";
      const s = await call("POST", "/api/admin/settle", {}, ADMIN);
      assert.equal(s.body.payouts[0].status, "unknown");
      ids.push(s.body.payouts[0].id);
    }
    for (const id of ids) {
      const r = await call("POST", `/api/admin/payouts/${id}/resolve`, { outcome: "failed" }, ADMIN);
      assert.equal(r.body.status, "failed");
      assert.equal(r.body.id, id, "the answer is about the payout that was resolved");
    }
    // Each reached the wallet with an uncertain outcome. Its record (address,
    // sats, time) is what is needed if the payment later turns out to have gone.
    const rows = (await call("GET", "/api/admin/payouts", undefined, ADMIN)).body.payouts;
    for (const id of ids) assert.ok(rows.some((p: any) => p.id === id && p.status === "failed"), `payout ${id} is still listed`);
    const s = await call("POST", "/api/admin/settle", {}, ADMIN);
    assert.equal(s.body.payouts[0].status, "sent", "and their donations were returned, so the next run pays them");
  });

  test("a route parameter that is not valid percent-encoding is a 404, not a crash", async () => {
    for (const path of ["/api/topups/%", "/api/topups/%ZZ", "/api/charities/applications/%E0%A4%A"]) {
      const r = await call("GET", path, undefined, token);
      assert.equal(r.status, 404, `${path} answered ${r.status}`);
    }
    assert.equal((await call("GET", "/api/health")).status, 200);
  });

  test("suspended charity stops receiving swipes", async () => {
    await call("POST", `/api/admin/charities/${charityId}/review`, { decision: "suspend" }, ADMIN);
    const r = await call("POST", "/api/donations", { donations: swipes(1) }, token);
    assert.equal(r.body.results[0].reason, "charity is not accepting donations");
  });
});

describe("domain verification", () => {
  const apply = async (n: number, extra: object = {}) => {
    const a = await call("POST", "/api/charities/apply", { ...application(n), ...extra });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    return a.body;
  };
  const check = (a: any) =>
    call("POST", `/api/charities/applications/${a.id}/verify-domain`, { token: a.statusToken });

  test("an application gets a token and three ways to publish it", async () => {
    const a = await apply(20, { website: "https://www.charity20.example.org/about" });
    const v = a.verification;
    assert.equal(v.domain, "charity20.example.org", "www. is dropped");
    assert.match(v.token, /^[0-9a-f]{32}$/);
    assert.deepEqual(v.dns.names, ["charity20.example.org", "_giveswipe.charity20.example.org"]);
    assert.equal(v.dns.value, `giveswipe-verification=${v.token}`);
    assert.equal(v.file.url, "https://charity20.example.org/.well-known/giveswipe-verification.txt");
    assert.equal(v.meta.tag, `<meta name="giveswipe-verification" content="${v.token}">`);
  });

  test("the status page check reports what it tried, then passes on a TXT record under _giveswipe", async () => {
    const a = await apply(21);
    const first = await check(a);
    assert.equal(first.body.check.verified, false);
    assert.equal(first.body.check.attempts.length, 4);
    assert.equal(first.body.application.domainVerified, false);
    assert.match(first.body.application.domainError, /no TXT records/);

    txt.set("_giveswipe.charity21.example.org", [["giveswipe-verification=", a.verification.token]]); // split chunks
    const second = await check(a);
    assert.equal(second.body.check.verified, true);
    assert.equal(second.body.check.method, "dns");
    assert.equal(second.body.application.domainVerified, true);
  });

  test("a wrong token is called out", async () => {
    const a = await apply(22);
    txt.set("charity22.example.org", [["giveswipe-verification=0000"]]);
    const r = await check(a);
    assert.equal(r.body.check.verified, false);
    assert.match(r.body.check.attempts[0].result, /different token/);
  });

  test("file under /.well-known passes", async () => {
    const a = await apply(23);
    web.set(a.verification.file.url, { body: `${a.verification.file.contents}\n` });
    const r = await check(a);
    assert.equal(r.body.check.method, "file");
  });

  test("only the home page counts for the meta tag, whatever path the applicant gave", async () => {
    // A page on someone else's domain that serves the applicant's own text (a wiki's
    // raw view, an upload, a paste) must not verify that domain.
    const a = await apply(29, { website: "https://charity29.example.org/w/index.php?title=User:Mallory&action=raw" });
    web.set("https://charity29.example.org/w/index.php?title=User:Mallory&action=raw", {
      body: `<meta name="giveswipe-verification" content="${a.verification.token}">`,
    });
    assert.equal(a.verification.meta.page, "https://charity29.example.org/");
    const r = await check(a);
    assert.equal(r.body.check.verified, false);
    assert.equal(r.body.check.attempts.at(-1).where, "https://charity29.example.org/");
  });

  test("a page of unclosed meta tags is scanned in a blink, not in seconds", () => {
    const hostile = "<meta ".repeat(85_000); // about 512 KB with no closing bracket anywhere
    const t0 = performance.now();
    assert.deepEqual(metaTokens(hostile), []);
    assert.ok(performance.now() - t0 < 500, "the scan must stay linear");
    assert.deepEqual(metaTokens(`<meta name="giveswipe-verification" content="abc"><meta content=def name=giveswipe-verification>`), ["abc", "def"]);
  });

  test("meta tag on the home page passes, following a redirect to www", async () => {
    const a = await apply(24);
    web.set("https://charity24.example.org/", { location: "https://www.charity24.example.org/" });
    web.set("https://www.charity24.example.org/", {
      body: `<html><head><meta content='${a.verification.token}' name="giveswipe-verification" /></head></html>`,
    });
    const r = await check(a);
    assert.equal(r.body.check.method, "meta");
  });

  test("redirects off the domain, plain http and private addresses don't count", async () => {
    const a = await apply(25);
    web.set(a.verification.file.url, { location: "https://elsewhere.example.net/token.txt" });
    web.set("https://charity25.example.org/", { location: "http://charity25.example.org/" });
    const r = await check(a);
    assert.equal(r.body.check.verified, false);
    assert.match(r.body.check.attempts[2].result, /another host/);
    assert.match(r.body.check.attempts[3].result, /off https/);

    const b = await apply(26);
    privateHosts.add("charity26.example.org");
    web.set(b.verification.file.url, { body: b.verification.file.contents });
    const r2 = await check(b);
    assert.equal(r2.body.check.verified, false);
    assert.match(r2.body.check.attempts[2].result, /private address/);
  });

  test("websites on IP addresses or internal names are refused at apply time", async () => {
    for (const website of ["https://10.1.2.3", "https://intranet.local", "https://localhost"]) {
      const r = await call("POST", "/api/charities/apply", { ...application(27), website });
      assert.equal(r.status, 400, website);
    }
  });

  test("a domain that stops verifying can't be approved", async () => {
    const a = await apply(28);
    publishTxt(a);
    assert.equal((await check(a)).body.check.verified, true);
    txt.delete(a.verification.domain);
    const rev = await call("POST", `/api/admin/charities/${a.id}/review`, { decision: "approve" }, ADMIN);
    assert.equal(rev.status, 409);
    const s = await call("GET", `/api/charities/applications/${a.id}?token=${a.statusToken}`);
    assert.equal(s.body.domainVerified, false);
  });

  test("meta tag parsing handles attribute order and quoting", () => {
    const html = `<meta name=giveswipe-verification content=abc><META CONTENT="def" NAME="GiveSwipe-Verification"><meta name="other" content="zzz">`;
    assert.deepEqual(metaTokens(html), ["abc", "def"]);
  });
});

describe("ecash on a rail without a mint", () => {
  test("config says so and the endpoint refuses", async () => {
    assert.equal((await call("GET", "/api/config")).body.ecash, null);
    const token = (await call("POST", "/api/users")).body.token;
    const r = await call("POST", "/api/topups/ecash", { token: "cashuBxyz" }, token);
    assert.equal(r.status, 400);
  });
});

describe("lightning address resolver", () => {
  const fakeFetch = (body: unknown, ok = true) =>
    (async () => new Response(JSON.stringify(body), { status: ok ? 200 : 404 })) as unknown as typeof fetch;

  test("accepts a valid LNURL-pay response", async () => {
    const r = makeResolver(
      fakeFetch({ tag: "payRequest", callback: "https://w.example/cb", minSendable: 1000, maxSendable: 1e9 }),
    );
    const out = await r("Lightning:Alice@Wallet.Example");
    assert.equal(out.address, "alice@wallet.example");
  });

  test("rejects internal hosts, bad shapes and non-pay endpoints", async () => {
    const r = makeResolver(fakeFetch({ tag: "withdrawRequest" }));
    await assert.rejects(r("a@localhost"));
    await assert.rejects(r("a@10.0.0.1"));
    await assert.rejects(r("not-an-address"));
    await assert.rejects(r("a@wallet.example"));
    await assert.rejects(makeResolver(fakeFetch({}, false))("a@wallet.example"));
  });

  test("a wallet that reports an absurd maximum is read as having no limit", async () => {
    // 21M BTC in msat is beyond what a JS number, or SQLite's reader, holds exactly.
    const r = makeResolver(
      (async () =>
        new Response(`{"tag":"payRequest","callback":"https://w.example/cb","minSendable":1000,"maxSendable":2100000000000000000}`)) as typeof fetch,
    );
    const out = await r("a@wallet.example");
    assert.equal(out.maxSendableMsat, Number.MAX_SAFE_INTEGER);
    assert.equal(Number.isSafeInteger(out.maxSendableMsat), true);
  });

  test("an endless answer is cut off instead of filling memory", async () => {
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array(64 * 1024).fill(32));
      },
    });
    const r = makeResolver((async () => new Response(endless)) as typeof fetch);
    await assert.rejects(r("a@wallet.example"), /could not reach/);
  });

  test("a wallet can't point its callback at an internal host", async () => {
    for (const callback of ["https://127.0.0.1/cb", "https://localhost:8443/cb", "https://[::1]/cb", "https://printer.local/cb", "https://db.internal/cb", "http://w.example/cb"]) {
      const r = makeResolver(fakeFetch({ tag: "payRequest", callback, minSendable: 1000, maxSendable: 1e9 }));
      await assert.rejects(r("a@wallet.example"), /private host|non-https/, callback);
    }
  });
});

describe("cents and sats", () => {
  test("round in the platform's favor without float drift", async () => {
    const { centsToSatsCeil, centsToSatsFloor, satsToCentsFloor } = await import("../src/money.ts");
    assert.equal(centsToSatsCeil(100, 100_000), 1000);
    assert.equal(centsToSatsFloor(100, 100_000), 1000);
    assert.equal(centsToSatsCeil(1, 97_123.45), 11); // 10.296... up
    assert.equal(centsToSatsFloor(1, 97_123.45), 10);
    assert.equal(satsToCentsFloor(1999, 100_000), 199);
    assert.equal(satsToCentsFloor(2000, 100_000), 200);
  });
});
