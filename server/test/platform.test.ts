import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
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
  };
  rail = new MockRail();
  app = buildApp({ config, db: openDb(":memory:"), rail, resolve });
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

    const rev = await call("POST", `/api/admin/charities/${a.body.id}/review`, { decision: "approve" }, ADMIN);
    assert.equal(rev.body.status, "approved");
    const listed = await call("GET", "/api/charities");
    assert.equal(listed.body.charities.length, 1);
    assert.equal(listed.body.charities[0].lightningAddress, undefined, "public list hides payout details");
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
    assert.equal(p.sats, 2990);
    assert.equal(rail.payments.length, 1);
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

  test("suspended charity stops receiving swipes", async () => {
    await call("POST", `/api/admin/charities/${charityId}/review`, { decision: "suspend" }, ADMIN);
    const r = await call("POST", "/api/donations", { donations: swipes(1) }, token);
    assert.equal(r.body.results[0].reason, "charity is not accepting donations");
  });
});

describe("lightning address resolver", () => {
  const fakeFetch = (body: unknown, ok = true) =>
    (async () => ({ ok, status: ok ? 200 : 404, json: async () => body })) as unknown as typeof fetch;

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
});
