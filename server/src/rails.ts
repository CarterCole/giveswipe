// A "rail" is how money actually moves. GiveSwipe keeps its own ledger of
// micro-donations and only touches the rail to (a) take a donor's top-up into
// the platform's pool wallet and (b) pay a charity one batched Lightning payment.
//
// The cashu rail is the primary one: the pool is Cashu ecash held at one mint,
// donors can top up by handing over an ecash token, and the mint pays charities.
import { randomUUID } from "node:crypto";
import { CashuRail } from "./cashu-rail.ts";
import type { Config } from "./config.ts";
import type { DB } from "./db.ts";
import type { Resolver } from "./lnaddress.ts";
import { makePriceFeed, NwcRail } from "./nwc-rail.ts";

export type Invoice = { id: string; bolt11: string; sats: number };
/** `feeSats` is null when the payment went through but what it cost is not known. */
export type PaymentResult = { ref: string; feeSats: number | null };
export type EcashReceipt = { sats: number; feeSats: number };
export type PoolStatus = {
  mint: string;
  unspentSats: number;
  pendingSats: number;
  proofs: number;
  /** What donors' balances and unpaid donations come to at today's price, when known. */
  owedSats?: number;
  /** How far the pool falls short of that. Zero when it covers it. */
  shortSats?: number;
};

/**
 * Thrown by payLightningAddress. `definite` means the rail is sure no money
 * left the wallet, so the batch can be retried. Anything else (timeouts,
 * dropped connections) leaves the payout as "unknown" for a human to resolve,
 * because retrying could pay the charity twice.
 */
export class RailError extends Error {
  definite: boolean;
  constructor(message: string, definite: boolean) {
    super(message);
    this.definite = definite;
  }
}

export interface Rail {
  name: string;
  btcUsd(): Promise<number>;
  createInvoice(sats: number, memo: string): Promise<Invoice>;
  /** `background` is the server's own sweep, as opposed to a donor's app asking. */
  isInvoicePaid(invoiceId: string, background?: boolean): Promise<boolean>;
  payLightningAddress(address: string, sats: number, memo: string): Promise<PaymentResult>;

  // ---- ecash (cashu rail only) ----
  /** The mint whose ecash this rail accepts. */
  mintUrl?: string;
  /** Read a token without redeeming it. Throws a 400 HttpError if it can't be accepted. */
  inspectEcash?(token: string): { sats: number };
  /** Swap a donor's token into the pool, so it can't be spent twice. */
  receiveEcash?(token: string): Promise<EcashReceipt>;
  /** What the pool holds, after asking the mint about proofs left pending. */
  poolStatus?(): Promise<PoolStatus>;
  /** Ask the mint again for ecash it signed for the pool but that was never stored. */
  restoreFromSeed?(): Promise<{ sats: number; proofs: number }>;
}

/** In-memory rail for development and tests. Nothing real moves. */
export class MockRail implements Rail {
  name = "mock";
  rate = 100_000; // USD per BTC
  invoices = new Map<string, { sats: number; paid: boolean }>();
  payments: { address: string; sats: number; memo: string; ref: string }[] = [];
  /** Set to make the next payment fail: "definite" or "unknown". */
  failNext: null | "definite" | "unknown" = null;

  async btcUsd() {
    return this.rate;
  }

  async createInvoice(sats: number, memo: string): Promise<Invoice> {
    const id = randomUUID();
    this.invoices.set(id, { sats, paid: false });
    return { id, sats, bolt11: `lnmock${sats}n1${id.replaceAll("-", "")}` };
  }

  markPaid(invoiceId: string) {
    const inv = this.invoices.get(invoiceId);
    if (!inv) return false;
    inv.paid = true;
    return true;
  }

  async isInvoicePaid(invoiceId: string) {
    return this.invoices.get(invoiceId)?.paid ?? false;
  }

  async payLightningAddress(address: string, sats: number, memo: string): Promise<PaymentResult> {
    const mode = this.failNext;
    this.failNext = null;
    if (mode === "definite") throw new RailError("route not found", true);
    if (mode === "unknown") throw new RailError("connection reset", false);
    const ref = randomUUID();
    this.payments.push({ address, sats, memo, ref });
    return { ref, feeSats: Math.ceil(sats * 0.001) };
  }
}

/**
 * Legacy custodial Coinos (coinos-server, as cloned in ../backend). Coinos v3
 * is self-custody and has no account API; use the NWC rail for it instead.
 * Talks to the Coinos server in ../backend as the platform's pool wallet.
 * COINOS_TOKEN is that wallet account's JWT (from POST /login).
 */
export class CoinosRail implements Rail {
  name = "coinos";
  url: string;
  token: string;
  pin: string;

  constructor(opts: Config["coinos"]) {
    this.url = opts.url;
    this.token = opts.token;
    this.pin = opts.pin;
  }

  async call(method: string, path: string, body?: unknown) {
    const res = await fetch(`${this.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`coinos ${path}: ${res.status} ${text}`), { status: res.status });
    return text ? JSON.parse(text) : null;
  }

  async btcUsd() {
    const r = await this.call("GET", "/rate");
    const rate = typeof r === "number" ? r : Number(r?.rate ?? r?.USD);
    if (!(rate > 0)) throw new Error("coinos returned no BTC/USD rate");
    return rate;
  }

  async createInvoice(sats: number, memo: string): Promise<Invoice> {
    const inv = await this.call("POST", "/invoice", { invoice: { amount: sats, type: "lightning", memo } });
    return { id: inv.id, sats, bolt11: inv.text ?? inv.hash };
  }

  async isInvoicePaid(invoiceId: string) {
    const inv = await this.call("GET", `/invoice/${encodeURIComponent(invoiceId)}`);
    return Number(inv?.received ?? 0) >= Number(inv?.amount ?? Number.POSITIVE_INFINITY);
  }

  async payLightningAddress(address: string, sats: number, memo: string): Promise<PaymentResult> {
    try {
      const p = await this.call("POST", `/send/${encodeURIComponent(address)}/${sats}`, { pin: this.pin, memo });
      return { ref: String(p?.id ?? p?.hash ?? ""), feeSats: Number(p?.fee ?? 0) };
    } catch (e: any) {
      // Coinos answers every failure with HTTP 500, including ones after it may
      // have started paying. Only errors it raises before touching the network
      // count as definite; anything else waits for an admin to check the wallet.
      const message = e?.message ?? String(e);
      const preflight = /amount out of range|invalid pin|insufficient funds|ENOTFOUND/i.test(message);
      throw new RailError(message, typeof e?.status === "number" && preflight);
    }
  }
}

export function makeRail(config: Config, resolve: Resolver, db: DB, fetchImpl?: typeof fetch): Rail {
  if (config.rail === "cashu") {
    return new CashuRail({ mintUrl: config.cashuMintUrl, db, resolve, price: makePriceFeed(config.priceUrl), fetchImpl });
  }
  if (config.rail === "nwc") {
    return new NwcRail({ connectionString: config.nwcUrl, resolve, price: makePriceFeed(config.priceUrl) });
  }
  if (config.rail === "coinos") return new CoinosRail(config.coinos);
  return new MockRail();
}
