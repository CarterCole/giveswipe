// Moves GiveSwipe money through any NIP-47 (Nostr Wallet Connect) wallet,
// e.g. a Coinos v3 wallet, Alby Hub or LNbits.
import type { Resolver } from "./lnaddress.ts";
import { bolt11AmountMsat, NwcClient, NwcError, NwcTimeout, type Transport } from "./nwc.ts";
import { type Invoice, type PaymentResult, type Rail, RailError } from "./rails.ts";

// Errors the wallet raises before it tries to pay, so nothing can have left it.
const REFUSED_BEFORE_PAYING = new Set([
  "INSUFFICIENT_BALANCE",
  "QUOTA_EXCEEDED",
  "RESTRICTED",
  "UNAUTHORIZED",
  "NOT_IMPLEMENTED",
  "RATE_LIMITED",
]);

export type PriceFeed = () => Promise<number>;

/** BTC/USD from a public price API, cached for a minute. */
export function makePriceFeed(url: string, fetchImpl: typeof fetch = fetch): PriceFeed {
  let cached: { at: number; rate: number } | null = null;
  return async () => {
    if (cached && Date.now() - cached.at < 60_000) return cached.rate;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000), headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`price feed ${url}: HTTP ${res.status}`);
    const body: any = await res.json();
    // mempool.space: { USD }, Coinbase: { data: { amount } }, or a bare number.
    const rate = Number(typeof body === "number" ? body : (body?.USD ?? body?.data?.amount ?? body?.rate));
    if (!(rate > 1000)) throw new Error(`price feed ${url} returned no usable BTC/USD rate`);
    cached = { at: Date.now(), rate };
    return rate;
  };
}

export class NwcRail implements Rail {
  name = "nwc";
  client: NwcClient;
  resolve: Resolver;
  price: PriceFeed;
  fetch: typeof fetch;
  payTimeoutMs: number;

  constructor(opts: {
    connectionString: string;
    resolve: Resolver;
    price: PriceFeed;
    transport?: Transport;
    fetchImpl?: typeof fetch;
    payTimeoutMs?: number;
  }) {
    this.client = new NwcClient(opts.connectionString, opts.transport);
    this.resolve = opts.resolve;
    this.price = opts.price;
    this.fetch = opts.fetchImpl ?? fetch;
    this.payTimeoutMs = opts.payTimeoutMs ?? 90_000;
  }

  btcUsd() {
    return this.price();
  }

  async createInvoice(sats: number, memo: string): Promise<Invoice> {
    const r = await this.client.request("make_invoice", { amount: sats * 1000, description: memo, expiry: 3600 });
    if (!r?.invoice || !r?.payment_hash) throw new Error("wallet returned no invoice");
    return { id: r.payment_hash, bolt11: r.invoice, sats };
  }

  async isInvoicePaid(paymentHash: string) {
    try {
      const r = await this.client.request("lookup_invoice", { payment_hash: paymentHash });
      return r?.state === "settled" || Boolean(r?.settled_at);
    } catch (e) {
      if (e instanceof NwcError && e.code === "NOT_FOUND") return false;
      throw e;
    }
  }

  /** Ask the charity's wallet for an invoice for exactly `sats` (LNURL-pay). */
  async fetchInvoice(address: string, sats: number): Promise<string> {
    const ln = await this.resolve(address);
    const msat = sats * 1000;
    if (msat < ln.minSendableMsat || msat > ln.maxSendableMsat) {
      throw new Error(`${sats} sats is outside what ${address} accepts`);
    }
    const url = new URL(ln.callback);
    url.searchParams.set("amount", String(msat));
    const res = await this.fetch(url, { signal: AbortSignal.timeout(10_000), redirect: "error" });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok || body?.status === "ERROR" || typeof body?.pr !== "string") {
      throw new Error(`${address} did not return an invoice: ${body?.reason ?? `HTTP ${res.status}`}`);
    }
    // Never pay an invoice for a different amount than we asked for.
    const got = bolt11AmountMsat(body.pr);
    if (got !== msat) throw new Error(`${address} returned an invoice for ${got} msat, expected ${msat}`);
    return body.pr;
  }

  async payLightningAddress(address: string, sats: number, _memo: string): Promise<PaymentResult> {
    let invoice: string;
    try {
      invoice = await this.fetchInvoice(address, sats);
    } catch (e) {
      throw new RailError((e as Error).message, true); // nothing was sent
    }

    try {
      const r = await this.client.request("pay_invoice", { invoice }, this.payTimeoutMs);
      return { ref: String(r?.preimage ?? ""), feeSats: Math.ceil(Number(r?.fees_paid ?? 0) / 1000) };
    } catch (e) {
      if (e instanceof NwcError && REFUSED_BEFORE_PAYING.has(e.code)) throw new RailError(e.message, true);
      // Timeout, PAYMENT_FAILED, INTERNAL, relay trouble: ask the wallet what happened.
      return this.recover(invoice, e as Error);
    }
  }

  async recover(invoice: string, cause: Error): Promise<PaymentResult> {
    let r: any;
    try {
      r = await this.client.request("lookup_invoice", { invoice });
    } catch (e) {
      // The wallet has no record of paying it and said so plainly.
      if (e instanceof NwcError && e.code === "NOT_FOUND" && cause instanceof NwcError) {
        throw new RailError(cause.message, true);
      }
      throw new RailError(`${cause.message}; status check failed: ${(e as Error).message}`, false);
    }
    if (r?.state === "settled" || r?.settled_at || r?.preimage) {
      return { ref: String(r.preimage ?? ""), feeSats: Math.ceil(Number(r.fees_paid ?? 0) / 1000) };
    }
    if (r?.state === "failed" || r?.state === "expired") throw new RailError(cause.message, true);
    const why = cause instanceof NwcTimeout ? "wallet did not answer in time" : cause.message;
    throw new RailError(`${why}; payment state is ${r?.state ?? "unknown"}`, false);
  }
}
