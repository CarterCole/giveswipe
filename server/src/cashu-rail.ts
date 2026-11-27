// Moves GiveSwipe money as Cashu ecash (https://cashu.space). This is the
// primary rail. The platform's pool wallet is a set of ecash proofs from one
// mint, stored in the cashu_proofs table.
//
//   Donor top-up, ecash:     the donor pastes a token; the pool swaps it for
//                            fresh proofs (NUT-03), so it can't be spent twice.
//   Donor top-up, Lightning: the mint issues the invoice (mint quote, NUT-04);
//                            once it is paid the pool mints proofs for it.
//   Charity payout:          the mint pays the charity's Lightning Address
//                            invoice with pool proofs (melt, NUT-05). Inputs
//                            worth more than needed come back as change (NUT-08).
import { Amount, type AmountLike, CheckStateEnum, getTokenMetadata, MeltQuoteState, MintQuoteState, Wallet } from "@cashu/cashu-ts";
import type { MeltQuoteBolt11Response, Proof, ProofLike } from "@cashu/cashu-ts";
import { type DB, now, tx } from "./db.ts";
import { bad, HttpError } from "./errors.ts";
import { fetchInvoice, type Resolver } from "./lnaddress.ts";
import type { PriceFeed } from "./nwc-rail.ts";
import { type EcashReceipt, type Invoice, type PaymentResult, type PoolStatus, type Rail, RailError } from "./rails.ts";

export function normalizeMintUrl(raw: string): string {
  const u = new URL(raw.trim());
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`mint URL must be http(s): ${raw}`);
  return u.toString().replace(/\/+$/, "");
}

const sats = (p: { amount: AmountLike }) => Amount.from(p.amount).toNumber();
const total = (ps: { amount: AmountLike }[]) => ps.reduce((a, p) => a + sats(p), 0);
const isSpentError = (e: any) =>
  e?.code === 11001 || e?.code === 11002 || /already spent|token.*spent|proofs? (are|is) pending/i.test(String(e?.message));

type ProofRow = { secret: string; keyset_id: string; amount: number; c: string; dleq: string | null };

// The app polls an open top-up every few seconds, and every donor's polls reach
// the mint from this one server. A stock Nutshell mint allows an address 60
// requests a minute. So the mint is asked about one quote after 2s, then 3s
// later, then 4s, and from then on every 6s; and about all quotes together at
// most this many times a minute. A poll that comes too soon just hears "not yet".
const QUOTE_CHECK_STEP_MS = 1000;
const QUOTE_CHECK_MAX_MS = 6000;
const QUOTE_CHECKS_PER_MINUTE = 24;

export class CashuRail implements Rail {
  name = "cashu";
  mintUrl: string;
  db: DB;
  resolve: Resolver;
  price: PriceFeed;
  fetch: typeof fetch;
  private walletP: Promise<Wallet> | null = null;
  private minting = new Map<string, Promise<boolean>>();
  private quoteAsked = new Map<string, { at: number; times: number }>();
  private quoteAsks: number[] = [];

  constructor(opts: { mintUrl: string; db: DB; resolve: Resolver; price: PriceFeed; fetchImpl?: typeof fetch }) {
    this.mintUrl = normalizeMintUrl(opts.mintUrl);
    this.db = opts.db;
    this.resolve = opts.resolve;
    this.price = opts.price;
    this.fetch = opts.fetchImpl ?? fetch;
  }

  /** The wallet for our one mint, with its keysets loaded. Retried after a failed load. */
  wallet(): Promise<Wallet> {
    if (!this.walletP) {
      const w = new Wallet(this.mintUrl, { unit: "sat" });
      this.walletP = w.loadMint().then(
        () => w,
        (e) => {
          this.walletP = null;
          throw new Error(`could not load mint ${this.mintUrl}: ${(e as Error).message}`);
        },
      );
    }
    return this.walletP;
  }

  btcUsd() {
    return this.price();
  }

  // ---- proof storage ---------------------------------------------------------

  saveProofs(proofs: Proof[], source: string) {
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO cashu_proofs (secret, keyset_id, amount, c, dleq, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const p of proofs) {
      if (sats(p) <= 0) continue; // NUT-08 blank outputs that carried no change
      insert.run(p.secret, p.id, sats(p), p.C, p.dleq ? JSON.stringify(p.dleq) : null, source, now());
    }
  }

  private rows(state: "unspent" | "pending", meltQuote?: string): ProofLike[] {
    const rows = (
      meltQuote
        ? this.db.prepare(`SELECT * FROM cashu_proofs WHERE state = ? AND melt_quote = ?`).all(state, meltQuote)
        : this.db.prepare(`SELECT * FROM cashu_proofs WHERE state = ? ORDER BY amount`).all(state)
    ) as ProofRow[];
    return rows.map((r) => ({
      id: r.keyset_id,
      amount: r.amount,
      secret: r.secret,
      C: r.c,
      ...(r.dleq ? { dleq: JSON.parse(r.dleq) } : {}),
    }));
  }

  private setState(proofs: { secret: string }[], state: "unspent" | "pending" | "spent", meltQuote: string | null) {
    const upd = this.db.prepare(`UPDATE cashu_proofs SET state = ?, melt_quote = ?, spent_at = ? WHERE secret = ?`);
    for (const p of proofs) upd.run(state, meltQuote, state === "spent" ? now() : null, p.secret);
  }

  balanceSats() {
    return (this.db.prepare(`SELECT COALESCE(SUM(amount), 0) AS v FROM cashu_proofs WHERE state = 'unspent'`).get() as any)
      .v as number;
  }

  // ---- Lightning top-ups through the mint (NUT-04) ----------------------------

  async createInvoice(amount: number, memo: string): Promise<Invoice> {
    const w = await this.wallet();
    const info: any = w.getMintInfo();
    const description = info?.supportsNut04Description?.("bolt11", "sat") ? memo : undefined;
    const q = await w.createMintQuoteBolt11(amount, description);
    return { id: q.quote, bolt11: q.request, sats: amount };
  }

  /** True once the quote is paid, and by then the pool holds the proofs for it. */
  isInvoicePaid(quote: string): Promise<boolean> {
    if (this.db.prepare(`SELECT 1 FROM cashu_mint_quotes WHERE quote = ?`).get(quote)) return Promise.resolve(true);
    // The app polls; overlapping polls must not mint the same quote twice.
    let p = this.minting.get(quote);
    if (!p) {
      if (!this.mayAskAbout(quote)) return Promise.resolve(false);
      p = this.mintQuote(quote).finally(() => this.minting.delete(quote));
      this.minting.set(quote, p);
    }
    return p;
  }

  /** Whether the mint may be asked about this quote now (see QUOTE_CHECKS_PER_MINUTE above). */
  mayAskAbout(quote: string, t = Date.now()): boolean {
    const last = this.quoteAsked.get(quote);
    if (last && t - last.at < Math.min(QUOTE_CHECK_STEP_MS * (last.times + 1), QUOTE_CHECK_MAX_MS)) return false;
    this.quoteAsks = this.quoteAsks.filter((at) => t - at < 60_000);
    if (this.quoteAsks.length >= QUOTE_CHECKS_PER_MINUTE) return false;
    this.quoteAsks.push(t);
    this.quoteAsked.set(quote, { at: t, times: (last?.times ?? 0) + 1 });
    if (this.quoteAsked.size > 5000) {
      for (const [q, asked] of this.quoteAsked) if (t - asked.at > 10 * 60_000) this.quoteAsked.delete(q);
    }
    return true;
  }

  private async mintQuote(quote: string): Promise<boolean> {
    const w = await this.wallet();
    const q = await w.checkMintQuoteBolt11(quote);
    if (q.state === MintQuoteState.UNPAID) return false;
    const amount = Amount.from(q.amount).toNumber();
    if (q.state === MintQuoteState.ISSUED) {
      // Paid and issued, but we never saved the proofs: a crash between the
      // mint answering and the insert. The donor did pay, so they are credited;
      // the pool is short by this amount, which poolStatus() makes visible.
      console.error(`[giveswipe] mint quote ${quote} was issued but its proofs were not saved (${amount} sats)`);
      this.db.prepare(`INSERT OR IGNORE INTO cashu_mint_quotes (quote, sats, issued_at) VALUES (?, ?, ?)`).run(quote, amount, now());
      return true;
    }
    const proofs = await w.mintProofsBolt11(amount, q);
    tx(this.db, () => {
      this.db.prepare(`INSERT INTO cashu_mint_quotes (quote, sats, issued_at) VALUES (?, ?, ?)`).run(quote, amount, now());
      this.saveProofs(proofs, `mint:${quote}`);
    });
    return true;
  }

  // ---- ecash top-ups (NUT-00 tokens, swapped with NUT-03) ---------------------

  inspectEcash(token: string) {
    let meta: ReturnType<typeof getTokenMetadata>;
    try {
      meta = getTokenMetadata(token.trim());
    } catch {
      throw bad("that is not a Cashu token (it should start with cashuA or cashuB)");
    }
    let mint: string;
    try {
      mint = normalizeMintUrl(meta.mint);
    } catch {
      throw bad("the token names an invalid mint");
    }
    if (mint !== this.mintUrl) throw bad(`GiveSwipe accepts ecash from ${this.mintUrl}; this token is from ${meta.mint}`);
    if ((meta.unit ?? "sat") !== "sat") throw bad("only sat ecash is accepted");
    const amount = Amount.from(meta.amount).toNumber();
    if (!(amount > 0)) throw bad("the token is empty");
    return { sats: amount };
  }

  async receiveEcash(token: string): Promise<EcashReceipt> {
    const { sats: offered } = this.inspectEcash(token);
    const w = await this.wallet();
    let proofs: Proof[];
    try {
      proofs = await w.receive(token.trim());
    } catch (e) {
      if (isSpentError(e)) throw bad("this token has already been redeemed");
      throw new HttpError(502, `the mint could not redeem the token: ${(e as Error).message}`);
    }
    this.saveProofs(proofs, "ecash");
    const got = total(proofs);
    return { sats: got, feeSats: offered - got };
  }

  // ---- charity payouts (NUT-05 melt) -----------------------------------------

  async payLightningAddress(address: string, amount: number, _memo: string): Promise<PaymentResult> {
    let w: Wallet;
    let quote: MeltQuoteBolt11Response;
    try {
      const invoice = await fetchInvoice(this.resolve, this.fetch, address, amount);
      w = await this.wallet();
      quote = await w.createMeltQuoteBolt11(invoice);
    } catch (e) {
      throw new RailError((e as Error).message, true); // nothing was sent
    }
    const quoted = Amount.from(quote.amount).toNumber();
    if (quoted !== amount) throw new RailError(`mint quoted ${quoted} sats for a ${amount} sat invoice`, true);

    // Pick proofs covering amount + fee reserve + input fees. This and marking
    // them pending run with no await in between, so two payouts can't pick the
    // same proofs. Overpayment is returned by the mint as change.
    const need = amount + Amount.from(quote.fee_reserve).toNumber();
    const pool = this.rows("unspent");
    const picked = w.selectProofsToSend(pool, need, true).send;
    const pickedSats = total(picked);
    if (pickedSats < need + w.getFeesForProofs(picked).toNumber()) {
      throw new RailError(`the pool holds ${total(pool)} sats of ecash; this payout needs ${need} plus input fees`, true);
    }
    tx(this.db, () => this.setState(picked, "pending", quote.quote));

    let res: Awaited<ReturnType<Wallet["meltProofsBolt11"]>>;
    try {
      res = await w.meltProofsBolt11(quote, picked);
    } catch (e) {
      return this.recover(w, quote, picked, e as Error);
    }
    if (res.quote.state !== MeltQuoteState.PAID) {
      // The mint is still paying. Proofs stay pending; poolStatus() settles them later.
      throw new RailError(`the mint reports the payment as ${res.quote.state}`, false);
    }
    return this.settled(quote, picked, res.change, res.quote.payment_preimage);
  }

  private settled(quote: MeltQuoteBolt11Response, picked: ProofLike[], change: Proof[], preimage: string | null) {
    tx(this.db, () => {
      this.setState(picked, "spent", quote.quote);
      this.saveProofs(change, `change:${quote.quote}`);
    });
    const feeSats = total(picked) - Amount.from(quote.amount).toNumber() - total(change);
    return { ref: preimage || `melt:${quote.quote}`, feeSats };
  }

  /** The melt call failed. Ask the mint what happened before deciding. */
  private async recover(w: Wallet, quote: MeltQuoteBolt11Response, picked: ProofLike[], cause: Error) {
    let q: MeltQuoteBolt11Response;
    try {
      q = await w.checkMeltQuoteBolt11(quote.quote);
    } catch (e) {
      throw new RailError(`${cause.message}; melt status check failed: ${(e as Error).message}`, false);
    }
    if (q.state === MeltQuoteState.PAID) return this.settled(quote, picked, [], q.payment_preimage); // change, if any, is lost
    if (q.state === MeltQuoteState.UNPAID) {
      const states = await w.checkProofsStates(picked).catch(() => null);
      if (states && states.length === picked.length && states.every((s) => s.state === CheckStateEnum.UNSPENT)) {
        tx(this.db, () => this.setState(picked, "unspent", null));
        throw new RailError(cause.message, true);
      }
    }
    throw new RailError(`${cause.message}; melt state is ${q.state}`, false);
  }

  /** Pool balance, after asking the mint about any proofs a melt left pending. */
  async poolStatus(): Promise<PoolStatus> {
    const pending = this.rows("pending");
    if (pending.length) {
      const w = await this.wallet();
      const states = await w.checkProofsStates(pending);
      tx(this.db, () => {
        pending.forEach((p, i) => {
          const s = states[i]?.state;
          if (s === CheckStateEnum.SPENT) this.setState([p], "spent", null);
          else if (s === CheckStateEnum.UNSPENT) this.setState([p], "unspent", null);
        });
      });
    }
    const one = (sql: string) => this.db.prepare(sql).get() as any;
    const p = one(`SELECT COALESCE(SUM(amount), 0) AS v FROM cashu_proofs WHERE state = 'pending'`).v;
    const n = one(`SELECT COUNT(*) AS v FROM cashu_proofs WHERE state = 'unspent'`).v;
    return { mint: this.mintUrl, unspentSats: this.balanceSats(), pendingSats: p, proofs: n };
  }
}
