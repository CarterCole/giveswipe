// End-to-end tests of the cashu rail against a real Cashu mint.
//
// Start a throwaway mint with a fake Lightning backend first (moves no money):
//   docker compose -f server/compose.mint.yml up -d
// The tests are skipped if no mint answers at CASHU_TEST_MINT_URL
// (default http://localhost:3338).
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { getEncodedToken, MintQuoteState, type Proof, Wallet } from "@cashu/cashu-ts";
import { buildApp } from "../src/app.ts";
import { CashuRail } from "../src/cashu-rail.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import type { DomainVerifier } from "../src/domains.ts";
import type { Resolver } from "../src/lnaddress.ts";
import { RailError } from "../src/rails.ts";

const MINT = (process.env.CASHU_TEST_MINT_URL ?? "http://localhost:3338").replace(/\/$/, "");
const RATE = 100_000; // USD per BTC, so 1 sat = 0.1 cent
const ADMIN = "cashu-test-admin";

const mintUp = await fetch(`${MINT}/v1/info`, { signal: AbortSignal.timeout(2000) })
  .then((r) => r.ok)
  .catch(() => false);

const until = async (fn: () => Promise<boolean>, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("timed out");
};

/** A donor's own wallet at the same mint: mints ecash over the fake Lightning backend. */
async function donorWallet() {
  const w = new Wallet(MINT, { unit: "sat" });
  await w.loadMint();
  let proofs: Proof[] = [];
  return {
    w,
    async fund(amount: number) {
      const q = await w.createMintQuoteBolt11(amount);
      await until(async () => (await w.checkMintQuoteBolt11(q.quote)).state === MintQuoteState.PAID);
      proofs = [...proofs, ...(await w.mintProofsBolt11(amount, q.quote))];
    },
    async token(amount: number) {
      const { keep, send } = await w.send(amount, proofs, { includeFees: true });
      proofs = keep;
      return getEncodedToken({ mint: MINT, proofs: send, unit: "sat" });
    },
  };
}

// The charity: a Lightning Address whose LNURL callback hands out an invoice
// issued by the same mint, so the payout is a real melt the mint settles.
const charityWallet = new Wallet(MINT, { unit: "sat" });
const charityQuotes: string[] = [];
const resolve: Resolver = async (raw) => ({
  address: raw.toLowerCase(),
  callback: "https://charity.example/lnurlp/cb",
  minSendableMsat: 1000,
  maxSendableMsat: 1e11,
});
const lnurlFetch = (async (url: URL | string) => {
  const msat = Number(new URL(String(url)).searchParams.get("amount"));
  const q = await charityWallet.createMintQuoteBolt11(msat / 1000);
  charityQuotes.push(q.quote);
  return new Response(JSON.stringify({ pr: q.request, routes: [] }), { headers: { "content-type": "application/json" } });
}) as typeof fetch;

describe("cashu rail against a real mint", { skip: mintUp ? false : `no mint at ${MINT}` }, () => {
  let rail: CashuRail;
  let donor: Awaited<ReturnType<typeof donorWallet>>;

  before(async () => {
    await charityWallet.loadMint();
    rail = new CashuRail({ mintUrl: MINT, db: openDb(":memory:"), resolve, price: async () => RATE, fetchImpl: lnurlFetch });
    donor = await donorWallet();
    await donor.fund(6000);
  });

  test("a Lightning top-up is a mint quote; once paid the pool mints the proofs, once", async () => {
    const inv = await rail.createInvoice(3000, "GiveSwipe top-up");
    assert.match(inv.bolt11, /^ln/);
    await until(() => rail.isInvoicePaid(inv.id));
    // Overlapping polls don't mint twice.
    assert.deepEqual(await Promise.all([rail.isInvoicePaid(inv.id), rail.isInvoicePaid(inv.id)]), [true, true]);
    assert.equal(rail.balanceSats(), 3000);
  });

  test("an ecash token is swapped into the pool and can't be redeemed twice", async () => {
    const token = await donor.token(1000);
    assert.equal(rail.inspectEcash(token).sats >= 1000, true);
    const got = await rail.receiveEcash(token);
    assert.ok(got.sats >= 1000 - 2, `received ${got.sats}`);
    assert.ok(got.feeSats >= 0);
    assert.equal(rail.balanceSats(), 3000 + got.sats);
    await assert.rejects(rail.receiveEcash(token), /already been redeemed/);
  });

  test("tokens from other mints, other units or garbage are refused before any swap", async () => {
    const token = await donor.token(10);
    assert.throws(() => rail.inspectEcash("cashuBnotatoken"), /not a Cashu token/);
    const other = new CashuRail({
      mintUrl: "https://some-other-mint.example",
      db: openDb(":memory:"),
      resolve,
      price: async () => RATE,
    });
    assert.throws(() => other.inspectEcash(token), /accepts ecash from https:\/\/some-other-mint\.example/);
  });

  test("a payout melts pool proofs to pay the charity's invoice, with change back", async () => {
    const before = rail.balanceSats();
    const r = await rail.payLightningAddress("give@charity.example", 1234, "GiveSwipe: 10 donations");
    assert.ok(r.ref);
    const fee = r.feeSats ?? -1;
    assert.ok(fee >= 0 && fee < 20, `fee ${r.feeSats}`);
    assert.equal(rail.balanceSats(), before - 1234 - fee);
    // The charity's invoice really got paid by the mint.
    const q = await charityWallet.checkMintQuoteBolt11(charityQuotes.at(-1)!);
    assert.notEqual(q.state, MintQuoteState.UNPAID);
    const pool = await rail.poolStatus();
    assert.equal(pool.pendingSats, 0);
    assert.equal(pool.unspentSats, rail.balanceSats());
  });

  test("a payout bigger than the pool fails definitely and leaves the pool alone", async () => {
    const before = rail.balanceSats();
    await assert.rejects(
      rail.payLightningAddress("give@charity.example", before + 1, "too much"),
      (e: unknown) => e instanceof RailError && e.definite && /pool holds/.test(e.message),
    );
    assert.equal(rail.balanceSats(), before);
    assert.equal((await rail.poolStatus()).pendingSats, 0);
  });
});

describe("ecash the mint signed but the pool never heard about", { skip: mintUp ? false : `no mint at ${MINT}` }, () => {
  let donor: Awaited<ReturnType<typeof donorWallet>>;
  const newRail = (db = openDb(":memory:")) =>
    new CashuRail({ mintUrl: MINT, db, resolve, price: async () => RATE, fetchImpl: lnurlFetch });
  const counters = (db: ReturnType<typeof openDb>) =>
    ((db.prepare(`SELECT COALESCE(SUM(next), 0) AS n FROM cashu_counters`).get() as any).n as number);

  /** The next call of this wallet method does its work at the mint, then the answer is lost. */
  const loseTheAnswerOf = async (rail: CashuRail, method: "receive" | "mintProofsBolt11" | "meltProofsBolt11") => {
    const w: any = await rail.wallet();
    const real = w[method].bind(w);
    w[method] = async (...args: unknown[]) => {
      w[method] = real;
      await real(...args);
      throw new Error("socket hang up");
    };
  };

  before(async () => {
    await charityWallet.loadMint();
    donor = await donorWallet();
    await donor.fund(4000);
  });

  test("the pool's outputs come from its seed, and a restart never reuses a counter", async () => {
    const db = openDb(":memory:");
    const first = newRail(db);
    await first.receiveEcash(await donor.token(100));
    const used = counters(db);
    assert.ok(used > 0, "the swap reserved counters");
    // A new process on the same database: same seed, counters carry on. Starting
    // again from zero would ask the mint to sign outputs it has already signed.
    const second = newRail(db);
    await second.receiveEcash(await donor.token(100));
    assert.ok(counters(db) > used);
    assert.ok(second.balanceSats() >= 196, `pool holds ${second.balanceSats()}`);
  });

  test("a swap whose answer is lost is restored, and the donor is credited once", async () => {
    const rail = newRail();
    const token = await donor.token(500);
    await loseTheAnswerOf(rail, "receive");
    const got = await rail.receiveEcash(token);
    assert.ok(got.sats >= 495 && got.sats <= 500, `restored ${got.sats}`);
    assert.equal(rail.balanceSats(), got.sats);
    await assert.rejects(rail.receiveEcash(token), /already been redeemed/);
    assert.equal(rail.balanceSats(), got.sats);
  });

  test("a Lightning top-up whose proofs were minted but never arrived still lands in the pool", async () => {
    const rail = newRail();
    const inv = await rail.createInvoice(300, "GiveSwipe top-up");
    const w = await rail.wallet();
    await until(async () => (await w.checkMintQuoteBolt11(inv.id)).state === MintQuoteState.PAID);
    await loseTheAnswerOf(rail, "mintProofsBolt11");
    assert.equal(await rail.isInvoicePaid(inv.id), true);
    assert.equal(rail.balanceSats(), 300);
  });

  test("a crash between the mint signing and the pool storing: the next start restores it", async () => {
    const db = openDb(":memory:");
    const token = await donor.token(400);
    // The swap happens at the mint, and this process dies before it stores anything.
    await (await newRail(db).wallet()).receive(token);
    const restarted = newRail(db);
    assert.equal(restarted.balanceSats(), 0);
    const back = await restarted.restoreFromSeed();
    assert.ok(back.sats >= 395 && back.sats <= 400, `restored ${back.sats}`);
    assert.equal(restarted.balanceSats(), back.sats);
    assert.deepEqual(await restarted.restoreFromSeed(), { sats: 0, proofs: 0 }, "a second pass finds nothing new");
    // What came back is real ecash: it pays a charity.
    const paid = await restarted.payLightningAddress("give@charity.example", 100, "GiveSwipe: 2 donations");
    assert.ok(paid.ref);
    assert.equal(restarted.balanceSats(), back.sats - 100 - (paid.feeSats ?? -1));
  });

  test("a payout whose answer is lost is still booked as paid, and its change comes back", async () => {
    const rail = newRail();
    await rail.receiveEcash(await donor.token(1000));
    const before = rail.balanceSats();
    await loseTheAnswerOf(rail, "meltProofsBolt11");
    const paid = await rail.payLightningAddress("give@charity.example", 300, "GiveSwipe: 6 donations");
    const fee = paid.feeSats ?? -1;
    assert.ok(fee >= 0 && fee <= 5, `fee ${paid.feeSats}: larger means the change was lost`);
    assert.equal(rail.balanceSats(), before - 300 - fee);
    const pool = await rail.poolStatus();
    assert.equal(pool.pendingSats, 0);
    assert.equal(pool.unspentSats, rail.balanceSats());
  });
});

describe("two things asking the mint at once", { skip: mintUp ? false : `no mint at ${MINT}` }, () => {
  let donor: Awaited<ReturnType<typeof donorWallet>>;
  const newRail = () => new CashuRail({ mintUrl: MINT, db: openDb(":memory:"), resolve, price: async () => RATE, fetchImpl: lnurlFetch });

  before(async () => {
    await charityWallet.loadMint();
    donor = await donorWallet();
    await donor.fund(3000);
  });

  test("a restore of everything that reaches a lost swap first does not cost the donor the credit", async () => {
    const rail = newRail();
    const token = await donor.token(500);
    // The mint does the swap, the answer is lost, and before this operation
    // asks about its own counters a restore of everything stores its proofs.
    const w: any = await rail.wallet();
    const real = w.receive.bind(w);
    w.receive = async (...args: unknown[]) => {
      w.receive = real;
      await real(...args);
      const back = await rail.restoreFromSeed();
      assert.ok(back.sats >= 495, `the other restore stored ${back.sats}`);
      throw new Error("socket hang up");
    };
    const got = await rail.receiveEcash(token);
    assert.ok(got.sats >= 495 && got.sats <= 500, `credited ${got.sats}`);
    assert.equal(rail.balanceSats(), got.sats, "and the pool holds that ecash once");
  });

  test("a payout whose change can't be asked for is booked with no fee, not a guessed one", async () => {
    const rail = newRail();
    await rail.receiveEcash(await donor.token(1000));
    const before = rail.balanceSats();
    const w: any = await rail.wallet();
    const melt = w.meltProofsBolt11.bind(w);
    const restore = w.restore.bind(w);
    w.meltProofsBolt11 = async (...args: unknown[]) => {
      w.meltProofsBolt11 = melt;
      await melt(...args);
      // The answer is lost, and the mint can't be reached for the change either.
      w.restore = async () => {
        w.restore = restore;
        throw new Error("mint unreachable");
      };
      throw new Error("socket hang up");
    };
    const paid = await rail.payLightningAddress("give@charity.example", 300, "GiveSwipe: 6 donations");
    assert.ok(paid.ref, "the payment is still booked as made");
    assert.equal(paid.feeSats, null, "everything left over is not the fee");
    // The change was signed for the pool, so the next restore brings it in.
    const back = await rail.restoreFromSeed();
    assert.ok(back.sats > 0, "the change came back");
    const cost = before - rail.balanceSats() - 300;
    assert.ok(cost >= 0 && cost <= 5, `the payout really cost ${cost} sats in fees`);
  });

  test("the pool's status leaves a payout in flight alone", async () => {
    const rail = newRail();
    await rail.receiveEcash(await donor.token(600));
    const w: any = await rail.wallet();
    const melt = w.meltProofsBolt11.bind(w);
    let during: Awaited<ReturnType<CashuRail["poolStatus"]>> | undefined;
    w.meltProofsBolt11 = async (...args: unknown[]) => {
      w.meltProofsBolt11 = melt;
      // The melt has not reached the mint yet, so the mint still calls these
      // proofs unspent. They are set aside for this payout all the same.
      during = await rail.poolStatus();
      return melt(...args);
    };
    await rail.payLightningAddress("give@charity.example", 200, "GiveSwipe: 4 donations");
    assert.ok(during && during.pendingSats >= 200, `mid-payout the status showed ${during?.pendingSats} sats pending`);
    assert.equal((await rail.poolStatus()).pendingSats, 0, "and nothing is pending once it is paid");
  });
});

describe("the whole platform on the cashu rail", { skip: mintUp ? false : `no mint at ${MINT}` }, () => {
  let base = "";
  let app: ReturnType<typeof buildApp>;
  let donor: Awaited<ReturnType<typeof donorWallet>>;
  const verifyDomain: DomainVerifier = async (domain) => ({
    verified: true,
    method: "dns",
    attempts: [{ method: "dns", where: `TXT ${domain}`, result: "found" }],
  });

  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const res = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  before(async () => {
    await charityWallet.loadMint();
    const config = { ...loadConfig({ ADMIN_TOKEN: ADMIN, CASHU_MINT_URL: MINT } as any), dbPath: ":memory:" };
    assert.equal(config.rail, "cashu", "setting a mint selects the cashu rail");
    const db = openDb(":memory:");
    const rail = new CashuRail({ mintUrl: MINT, db, resolve, price: async () => RATE, fetchImpl: lnurlFetch });
    app = buildApp({ config, db, rail, resolve, verifyDomain });
    await new Promise<void>((ok) => app.server.listen(0, ok));
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    donor = await donorWallet();
    await donor.fund(4000);
  });
  after(() => app.server.close());

  test("donor pays in ecash, swipes, and the charity is paid by the mint", async () => {
    const cfg = (await call("GET", "/api/config")).body;
    assert.deepEqual(cfg.ecash, { mint: MINT });

    const a = await call("POST", "/api/charities/apply", {
      name: "Ecash Trees",
      mission: "We plant trees in places that lost them to wildfire.",
      website: "https://ecash-trees.example.org",
      email: "team@ecash-trees.example.org",
      lightningAddress: "give@charity.example",
    });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    const rev = await call("POST", `/api/admin/charities/${a.body.id}/review`, { decision: "approve" }, ADMIN);
    assert.equal(rev.body.status, "approved");

    const token = (await call("POST", "/api/users")).body.token;
    const ecash = await donor.token(2000); // $2 at $100k/BTC
    const t = await call("POST", "/api/topups/ecash", { token: ecash }, token);
    assert.equal(t.status, 200, JSON.stringify(t.body));
    assert.equal(t.body.method, "ecash");
    assert.equal(t.body.status, "paid");
    assert.ok(t.body.cents >= 199 && t.body.cents <= 200, `credited ${t.body.cents}`);
    const replay = await call("POST", "/api/topups/ecash", { token: ecash }, token);
    assert.equal(replay.status, 400);

    const swipes = Array.from({ length: 30 }, (_, i) => ({ id: `ecash-swipe-${i}-${Date.now()}`, charityId: a.body.id, cents: 5 }));
    const d = await call("POST", "/api/donations", { donations: swipes }, token);
    assert.ok(d.body.results.every((r: any) => r.status === "accepted"));

    const s = await call("POST", "/api/admin/settle", {}, ADMIN);
    assert.equal(s.body.payouts.length, 1);
    const p = s.body.payouts[0];
    assert.equal(p.status, "sent", JSON.stringify(p));
    assert.equal(p.cents, 150);
    // 150 cents is 1,500 sats here; 1.5% (23 sats) stays in the pool to pay the mint's fees.
    assert.equal(p.sats, 1477);

    const stats = (await call("GET", "/api/admin/stats", undefined, ADMIN)).body;
    assert.equal(stats.rail, "cashu");
    assert.equal(stats.ledger.balanced, true);
    assert.equal(stats.pool.pendingSats, 0);
    // About 2,000 sats came in and 1,477 went out; what was kept back for fees and not used is still here.
    assert.ok(stats.pool.unspentSats >= 2000 - 1500 && stats.pool.unspentSats <= 2000 - 1477, `pool holds ${stats.pool.unspentSats}`);
    assert.equal(stats.pool.shortSats, 0, "so the pool covers the 50 cents the donor still has");
  });

  test("Lightning top-up through the mint credits the donor once it's paid", async () => {
    const token = (await call("POST", "/api/users")).body.token;
    const t = await call("POST", "/api/topups", { cents: 100 }, token);
    assert.equal(t.status, 200, JSON.stringify(t.body));
    assert.equal(t.body.sats, 1000);
    await until(async () => (await call("GET", `/api/topups/${t.body.id}`, undefined, token)).body.status === "paid");
    assert.equal((await call("GET", "/api/me", undefined, token)).body.balanceCents, 100);
  });
});
