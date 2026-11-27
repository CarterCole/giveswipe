import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import * as nip04 from "nostr-tools/nip04";
import * as nip44 from "nostr-tools/nip44";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { Ledger } from "../src/ledger.ts";
import type { Resolver } from "../src/lnaddress.ts";
import { makePriceFeed, NwcRail } from "../src/nwc-rail.ts";
import { bolt11AmountMsat, type Filter, KIND_INFO, KIND_REQUEST, KIND_RESPONSE, type NostrEvent, type Transport } from "../src/nwc.ts";
import { RailError } from "../src/rails.ts";

// bolt11 data uses the bech32 alphabet, which has no "1"
const B32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const fakeData = () => Array.from(randomBytes(40), (b) => B32[b % 32]).join("");

// ---- an in-memory relay ---------------------------------------------------

const matches = (f: Filter, e: NostrEvent) =>
  (!f.kinds || (f.kinds as number[]).includes(e.kind)) &&
  (!f.authors || (f.authors as string[]).includes(e.pubkey)) &&
  (!f["#p"] || e.tags.some((t) => t[0] === "p" && (f["#p"] as string[]).includes(t[1])));

class Bus {
  stored: NostrEvent[] = [];
  subs: { filter: Filter; onEvent: (e: NostrEvent) => void }[] = [];
  transport(): Transport {
    return {
      publish: async (e) => {
        this.stored.push(e);
        for (const s of this.subs) if (matches(s.filter, e)) queueMicrotask(() => s.onEvent(e));
      },
      subscribe: async (filter, onEvent) => {
        this.subs.push({ filter, onEvent });
      },
      query: async (filter) => this.stored.filter((e) => matches(filter, e)),
      close: () => {},
    };
  }
}

// ---- a fake NWC wallet service -----------------------------------------------

type PayMode = "ok" | "insufficient" | "payment_failed" | "silent_paid" | "silent_pending";

class FakeWallet {
  secret = generateSecretKey();
  pubkey = getPublicKey(this.secret);
  invoices = new Map<string, { msat: number; settled: boolean; invoice: string }>();
  paid: { invoice: string; msat: number }[] = [];
  outgoing = new Map<string, "settled" | "pending">();
  payMode: PayMode = "ok";
  requests: string[] = [];
  bus: Bus;
  t: Transport;

  constructor(bus: Bus, encryption: string | null) {
    this.bus = bus;
    this.t = bus.transport();
    if (encryption) {
      this.t.publish(
        finalizeEvent({ kind: KIND_INFO, created_at: 1, tags: [["encryption", encryption]], content: "pay_invoice make_invoice lookup_invoice" }, this.secret) as NostrEvent,
      );
    }
    this.t.subscribe({ kinds: [KIND_REQUEST], "#p": [this.pubkey] }, (e) => this.handle(e));
  }

  connectionString(relay = "wss://relay.example") {
    const clientSecret = Buffer.from(generateSecretKey()).toString("hex");
    return `nostr+walletconnect://${this.pubkey}?relay=${encodeURIComponent(relay)}&secret=${clientSecret}`;
  }

  async handle(req: NostrEvent) {
    const nip44Req = req.tags.some((t) => t[0] === "encryption" && t[1] === "nip44_v2");
    const key = nip44.getConversationKey(this.secret, req.pubkey);
    const { method, params } = JSON.parse(
      nip44Req ? nip44.decrypt(req.content, key) : nip04.decrypt(this.secret, req.pubkey, req.content),
    );
    this.requests.push(`${method}:${nip44Req ? "nip44" : "nip04"}`);
    const reply = (body: unknown) => {
      const json = JSON.stringify(body);
      this.t.publish(
        finalizeEvent(
          {
            kind: KIND_RESPONSE,
            created_at: Math.floor(Date.now() / 1000),
            tags: [["p", req.pubkey], ["e", req.id]],
            content: nip44Req ? nip44.encrypt(json, key) : nip04.encrypt(this.secret, req.pubkey, json),
          },
          this.secret,
        ) as NostrEvent,
      );
    };
    const ok = (result: unknown) => reply({ result_type: method, error: null, result });
    const fail = (code: string, message: string) => reply({ result_type: method, error: { code, message } });

    if (method === "make_invoice") {
      const hash = randomBytes(32).toString("hex");
      const invoice = `lnbc${params.amount / 100}n1${fakeData()}`;
      this.invoices.set(hash, { msat: params.amount, settled: false, invoice });
      return ok({ type: "incoming", invoice, payment_hash: hash, amount: params.amount });
    }
    if (method === "lookup_invoice") {
      if (params.payment_hash) {
        const inv = this.invoices.get(params.payment_hash);
        if (!inv) return fail("NOT_FOUND", "no such invoice");
        return ok({ type: "incoming", state: inv.settled ? "settled" : "pending", settled_at: inv.settled ? 1 : undefined });
      }
      const out = this.outgoing.get(params.invoice);
      if (!out) return fail("NOT_FOUND", "no payment for that invoice");
      return ok({ type: "outgoing", state: out, preimage: out === "settled" ? "ab".repeat(32) : undefined, fees_paid: 1000 });
    }
    if (method === "pay_invoice") {
      const msat = bolt11AmountMsat(params.invoice) ?? 0;
      switch (this.payMode) {
        case "insufficient":
          return fail("INSUFFICIENT_BALANCE", "not enough sats");
        case "payment_failed":
          return fail("PAYMENT_FAILED", "no route");
        case "silent_paid":
          this.paid.push({ invoice: params.invoice, msat });
          this.outgoing.set(params.invoice, "settled");
          return; // the reply never arrives
        case "silent_pending":
          this.outgoing.set(params.invoice, "pending");
          return;
        default:
          this.paid.push({ invoice: params.invoice, msat });
          this.outgoing.set(params.invoice, "settled");
          return ok({ preimage: "cd".repeat(32), fees_paid: 2000 });
      }
    }
    return fail("NOT_IMPLEMENTED", method);
  }
}

// ---- the charity's Lightning Address -------------------------------------------

const resolve: Resolver = async (raw) => ({
  address: raw,
  callback: "https://charity.example/lnurlp/cb",
  minSendableMsat: 1000,
  maxSendableMsat: 1e11,
});

/** LNURL-pay callback; `skew` makes the charity's wallet return the wrong amount. */
function charityFetch(skew = 0): typeof fetch {
  return (async (url: URL) => {
    const msat = Number(new URL(url).searchParams.get("amount")) + skew;
    return new Response(JSON.stringify({ pr: `lnbc${msat / 100}n1${fakeData()}`, routes: [] }));
  }) as unknown as typeof fetch;
}

function setup(opts: { encryption?: string | null; skew?: number; payTimeoutMs?: number } = {}) {
  const bus = new Bus();
  const wallet = new FakeWallet(bus, opts.encryption === undefined ? "nip44_v2 nip04" : opts.encryption);
  const rail = new NwcRail({
    connectionString: wallet.connectionString(),
    resolve,
    price: async () => 100_000,
    transport: bus.transport(),
    fetchImpl: charityFetch(opts.skew),
    payTimeoutMs: opts.payTimeoutMs ?? 2000,
  });
  return { wallet, rail };
}

describe("NWC rail", () => {
  test("uses NIP-44 when the wallet advertises it, NIP-04 otherwise", async () => {
    const a = setup();
    await a.rail.createInvoice(1000, "x");
    assert.deepEqual(a.wallet.requests, ["make_invoice:nip44"]);

    const b = setup({ encryption: null });
    await b.rail.createInvoice(1000, "x");
    assert.deepEqual(b.wallet.requests, ["make_invoice:nip04"]);
  });

  test("top-up invoice: create, then detect payment", async () => {
    const { wallet, rail } = setup();
    const inv = await rail.createInvoice(5000, "GiveSwipe top-up");
    assert.equal(bolt11AmountMsat(inv.bolt11), 5_000_000);
    assert.equal(await rail.isInvoicePaid(inv.id), false);
    wallet.invoices.get(inv.id)!.settled = true;
    assert.equal(await rail.isInvoicePaid(inv.id), true);
    assert.equal(await rail.isInvoicePaid("00".repeat(32)), false, "unknown hash is just unpaid");
  });

  test("pays a Lightning Address the exact amount", async () => {
    const { wallet, rail } = setup();
    const r = await rail.payLightningAddress("donate@charity.example", 1050, "batch");
    assert.equal(wallet.paid.length, 1);
    assert.equal(wallet.paid[0].msat, 1_050_000);
    assert.equal(r.feeSats, 2);
    assert.equal(r.ref, "cd".repeat(32));
  });

  test("refuses an invoice for the wrong amount without paying", async () => {
    const { wallet, rail } = setup({ skew: 1000 });
    await assert.rejects(rail.payLightningAddress("donate@charity.example", 1050, "batch"), (e: unknown) => {
      assert.ok(e instanceof RailError && e.definite);
      return true;
    });
    assert.equal(wallet.requests.filter((r) => r.startsWith("pay_invoice")).length, 0);
  });

  test("wallet refusal (insufficient balance) is a definite failure", async () => {
    const { wallet, rail } = setup();
    wallet.payMode = "insufficient";
    await assert.rejects(rail.payLightningAddress("d@charity.example", 500, "m"), (e: any) => e.definite === true);
  });

  test("PAYMENT_FAILED with no payment on record is definite", async () => {
    const { wallet, rail } = setup();
    wallet.payMode = "payment_failed";
    await assert.rejects(rail.payLightningAddress("d@charity.example", 500, "m"), (e: any) => e.definite === true);
  });

  test("no reply, but the wallet shows it settled: counts as paid", async () => {
    const { wallet, rail } = setup({ payTimeoutMs: 150 });
    wallet.payMode = "silent_paid";
    const r = await rail.payLightningAddress("d@charity.example", 500, "m");
    assert.equal(r.ref, "ab".repeat(32));
    assert.equal(wallet.paid.length, 1);
  });

  test("no reply and still pending: ambiguous, never retried", async () => {
    const { wallet, rail } = setup({ payTimeoutMs: 150 });
    wallet.payMode = "silent_pending";
    await assert.rejects(rail.payLightningAddress("d@charity.example", 500, "m"), (e: any) => e.definite === false);
  });

  test("end to end through the ledger", async () => {
    const { wallet, rail } = setup();
    const config = { ...loadConfig({ ADMIN_TOKEN: "x" } as any), payoutMinCents: 100 };
    const db = openDb(":memory:");
    const ledger = new Ledger(db, rail, config);
    db.prepare(
      `INSERT INTO charities (id, name, mission, website, email, lightning_address, status, status_token_hash, created_at)
       VALUES ('c1', 'Rivers', 'm', 'https://r.example', 'e@r.example', 'donate@charity.example', 'approved', 'h', 0)`,
    ).run();
    const { id } = ledger.createUser();
    const top = await ledger.createTopup(id, 500);
    const hash = [...wallet.invoices.keys()][0];
    wallet.invoices.get(hash)!.settled = true;
    assert.equal((await ledger.refreshTopup(id, top.id)).status, "paid");

    const swipes = Array.from({ length: 22 }, (_, i) => ({ id: `nwc-swipe-${i}`, charityId: "c1", cents: 5 }));
    ledger.donate(id, swipes);
    const { payouts } = await ledger.settle();
    assert.equal(payouts.length, 1);
    assert.equal(payouts[0].status, "sent");
    // 1,100 sats of donations; 1.5% (17 sats) stays behind to pay the fees.
    assert.equal(payouts[0].sats, 1083);
    assert.equal(wallet.paid[0].msat, 1_083_000);
    assert.equal(ledger.reconcile().balanced, true);
  });
});

describe("helpers", () => {
  test("bolt11 amounts across networks and units", () => {
    assert.equal(bolt11AmountMsat("lnbc1500n1pxyz"), 150_000);
    assert.equal(bolt11AmountMsat("lnbcrt10u1pxyz"), 1_000_000);
    assert.equal(bolt11AmountMsat("lntb2m1pxyz"), 200_000_000);
    assert.equal(bolt11AmountMsat("LIGHTNING:LNBC20N1PXYZ"), 2000);
    assert.equal(bolt11AmountMsat("lnbc1pxyz"), null, "no amount");
  });

  test("price feed reads mempool and coinbase shapes, and caches", async () => {
    let calls = 0;
    const feed = makePriceFeed("https://p.example", (async () => {
      calls++;
      return new Response(JSON.stringify({ USD: 97_123 }));
    }) as unknown as typeof fetch);
    assert.equal(await feed(), 97_123);
    await feed();
    assert.equal(calls, 1);
    const cb = makePriceFeed("https://p.example", (async () =>
      new Response(JSON.stringify({ data: { amount: "96000.5" } }))) as unknown as typeof fetch);
    assert.equal(await cb(), 96000.5);
  });

  test("rejects malformed connection strings", () => {
    assert.throws(() => new NwcRail({ connectionString: "nostr+walletconnect://nope", resolve, price: async () => 1 }));
  });
});
