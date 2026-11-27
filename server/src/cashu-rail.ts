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
//
// The pool's outputs are deterministic (NUT-13): each comes from the pool's seed
// and a counter that is saved before the request goes out. If the mint signs
// but the answer is lost, the pool asks for those counters again (NUT-09)
// instead of losing the ecash. See restoreRanges() and restoreFromSeed().
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { Amount, type AmountLike, CheckStateEnum, getTokenMetadata, MeltQuoteState, MintQuoteState, Wallet } from "@cashu/cashu-ts";
import type { CounterSource, MeltQuoteBolt11Response, Proof, ProofLike } from "@cashu/cashu-ts";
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const rateLimited = (e: unknown) =>
  (e as { status?: number })?.status === 429 || /\b429\b|too many requests/i.test(String((e as Error)?.message));

/**
 * Run one mint call, waiting out a rate limit a few times. A stock Nutshell
 * mint allows an address 60 requests a minute, 20 of them transactions, and
 * answers 429 past that; a request refused that way did nothing, so it is safe
 * to send again.
 */
export async function patiently<T>(call: () => Promise<T>, tries = 4, waitMs = 1500): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (e) {
      if (!rateLimited(e) || attempt >= tries) throw e;
      await sleep(waitMs * attempt);
    }
  }
}

/** Counters one operation reserved: where its outputs are, if they have to be asked for again. */
type CounterRange = { keysetId: string; start: number; count: number };
// How many outputs to ask the mint to re-sign per request when restoring.
const RESTORE_BATCH = 100;

// The app polls an open top-up every few seconds, and every donor's polls reach
// the mint from this one server. A stock Nutshell mint allows an address 60
// requests a minute. So the mint is asked about one quote after 2s, then 3s
// later, then 4s, and from then on every 6s; and about all quotes together at
// most this many times a minute. A poll that comes too soon just hears "not yet".
const QUOTE_CHECK_STEP_MS = 1000;
const QUOTE_CHECK_MAX_MS = 6000;
// Nutshell also counts requests per URL, 20 a minute, and every request, even
// a refused one, restarts that minute. Asking about one quote every few seconds
// for an hour would keep it refused for good. So each quote rests for a little
// over a minute after every 15 questions.
const QUOTE_REST_EVERY = 15;
const QUOTE_REST_MS = 65_000;
const QUOTE_CHECKS_PER_MINUTE = 24;
// Of those, this many are kept for the server's own sweep of open top-ups
// (Ledger.sweepTopups), which takes them in turn. However hard one client
// polls, it can't use these, so everyone else's top-up still gets looked at.
const QUOTE_CHECKS_FOR_SWEEP = 8;

export class CashuRail implements Rail {
  name = "cashu";
  mintUrl: string;
  db: DB;
  resolve: Resolver;
  price: PriceFeed;
  fetch: typeof fetch;
  private walletP: Promise<Wallet> | null = null;
  private seed: Uint8Array;
  private counters: CounterSource;
  /** The counter ranges the operation now running has reserved (see tracked()). */
  private reserving = new AsyncLocalStorage<CounterRange[]>();
  private minting = new Map<string, Promise<boolean>>();
  private quoteAsked = new Map<string, { at: number; times: number }>();
  private quoteAsks: { at: number; background: boolean }[] = [];
  /** Melt quotes being paid right now. Their proofs are not poolStatus()'s to settle. */
  private melting = new Set<string>();

  constructor(opts: { mintUrl: string; db: DB; resolve: Resolver; price: PriceFeed; fetchImpl?: typeof fetch }) {
    this.mintUrl = normalizeMintUrl(opts.mintUrl);
    this.db = opts.db;
    this.resolve = opts.resolve;
    this.price = opts.price;
    this.fetch = opts.fetchImpl ?? fetch;
    this.seed = this.loadSeed();
    this.counters = this.counterSource();
  }

  /** The pool's seed: made once, kept next to the proofs it can restore. */
  private loadSeed(): Uint8Array {
    const row = this.db.prepare(`SELECT value FROM cashu_wallet WHERE key = 'seed'`).get() as { value: string } | undefined;
    if (row) return Buffer.from(row.value, "hex");
    const seed = randomBytes(32);
    this.db.prepare(`INSERT INTO cashu_wallet (key, value) VALUES ('seed', ?)`).run(seed.toString("hex"));
    return seed;
  }

  /**
   * Counters for deterministic outputs, kept in SQLite: a counter is spent the
   * moment it is reserved, before any request, so a restart never reuses one.
   * Each call reads and writes with no await in between, which makes it atomic here.
   */
  private counterSource(): CounterSource {
    const next = (id: string) =>
      ((this.db.prepare(`SELECT next FROM cashu_counters WHERE keyset_id = ?`).get(id) as { next: number } | undefined)?.next ?? 0);
    const set = (id: string, value: number) =>
      this.db
        .prepare(`INSERT INTO cashu_counters (keyset_id, next) VALUES (?, ?) ON CONFLICT(keyset_id) DO UPDATE SET next = excluded.next`)
        .run(id, value);
    const note = (keysetId: string, start: number, count: number) => {
      if (count > 0) this.reserving.getStore()?.push({ keysetId, start, count });
      return { start, count };
    };
    return {
      reserve: async (id, n) => {
        const start = next(id);
        if (n > 0) set(id, start + n);
        return note(id, start, n);
      },
      reserveAt: async (id, start, count) => {
        if (start < next(id)) throw new Error(`counter ${start} for keyset ${id} was already used`);
        set(id, start + count);
        return note(id, start, count);
      },
      advanceToAtLeast: async (id, minNext) => {
        if (minNext > next(id)) set(id, minNext);
      },
      snapshot: async () =>
        Object.fromEntries(
          (this.db.prepare(`SELECT keyset_id, next FROM cashu_counters`).all() as { keyset_id: string; next: number }[]).map((r) => [
            r.keyset_id,
            r.next,
          ]),
        ),
    };
  }

  /** Run one mint operation and remember which counters it reserved, even if it throws. */
  private async tracked<T>(op: () => Promise<T>): Promise<{ ranges: CounterRange[]; result?: T; error?: unknown }> {
    const ranges: CounterRange[] = [];
    try {
      return { ranges, result: await this.reserving.run(ranges, op) };
    } catch (error) {
      return { ranges, error };
    }
  }

  /** The wallet for our one mint, with its keysets loaded. Retried after a failed load. */
  wallet(): Promise<Wallet> {
    if (!this.walletP) {
      const w = new Wallet(this.mintUrl, { unit: "sat", bip39seed: this.seed, counterSource: this.counters });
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
    try {
      const w = await this.wallet();
      const info: any = w.getMintInfo();
      const description = info?.supportsNut04Description?.("bolt11", "sat") ? memo : undefined;
      const q = await patiently(() => w.createMintQuoteBolt11(amount, description), 3, 1000);
      return { id: q.quote, bolt11: q.request, sats: amount };
    } catch (e) {
      // The donor sees this, so say what happened instead of "internal error".
      if (rateLimited(e)) throw new HttpError(503, "the mint is busy; try again in a minute");
      throw new HttpError(502, `the mint could not make an invoice: ${(e as Error).message}`);
    }
  }

  /** True once the quote is paid, and by then the pool holds the proofs for it. */
  isInvoicePaid(quote: string, background = false): Promise<boolean> {
    if (this.db.prepare(`SELECT 1 FROM cashu_mint_quotes WHERE quote = ?`).get(quote)) return Promise.resolve(true);
    // The app polls; overlapping polls must not mint the same quote twice.
    let p = this.minting.get(quote);
    if (!p) {
      if (!this.mayAskAbout(quote, Date.now(), background)) return Promise.resolve(false);
      p = this.mintQuote(quote).finally(() => this.minting.delete(quote));
      this.minting.set(quote, p);
    }
    return p;
  }

  /** Whether the mint may be asked about this quote now (see QUOTE_CHECKS_PER_MINUTE above). */
  mayAskAbout(quote: string, t = Date.now(), background = false): boolean {
    const last = this.quoteAsked.get(quote);
    if (last) {
      const gap = last.times % QUOTE_REST_EVERY === 0 ? QUOTE_REST_MS : Math.min(QUOTE_CHECK_STEP_MS * (last.times + 1), QUOTE_CHECK_MAX_MS);
      if (t - last.at < gap) return false;
    }
    this.quoteAsks = this.quoteAsks.filter((a) => t - a.at < 60_000);
    // Each side has its own share of the minute. The sweep may also use what
    // the apps leave over, but its asks never count against theirs.
    const fromSweep = this.quoteAsks.filter((a) => a.background).length;
    const fromApps = this.quoteAsks.length - fromSweep;
    if (background) {
      if (fromSweep >= QUOTE_CHECKS_FOR_SWEEP && this.quoteAsks.length >= QUOTE_CHECKS_PER_MINUTE) return false;
    } else if (fromApps >= QUOTE_CHECKS_PER_MINUTE - QUOTE_CHECKS_FOR_SWEEP) return false;
    this.quoteAsks.push({ at: t, background });
    this.quoteAsked.set(quote, { at: t, times: (last?.times ?? 0) + 1 });
    if (this.quoteAsked.size > 5000) {
      for (const [q, asked] of this.quoteAsked) if (t - asked.at > 10 * 60_000) this.quoteAsked.delete(q);
    }
    return true;
  }

  private async mintQuote(quote: string): Promise<boolean> {
    const w = await this.wallet();
    // A mint that says "too many requests" has not said the invoice is unpaid
    // or paid. Treat it as "not yet" and ask again later.
    const q = await w.checkMintQuoteBolt11(quote).catch((e) => {
      if (rateLimited(e)) return null;
      throw e;
    });
    if (!q || q.state === MintQuoteState.UNPAID) return false;
    const amount = Amount.from(q.amount).toNumber();
    if (q.state === MintQuoteState.ISSUED) {
      // Paid and issued, but we have no record of it: the process died between
      // the mint answering and the insert. The donor did pay, so they are
      // credited, and the proofs are asked for again from the pool's seed.
      const back = await this.restoreFromSeed().catch((e) => ({ sats: 0, proofs: 0, error: (e as Error).message }));
      console.error(`[giveswipe] mint quote ${quote} (${amount} sats) was issued but never stored; restored ${back.sats} sats from the seed`);
      this.db.prepare(`INSERT OR IGNORE INTO cashu_mint_quotes (quote, sats, issued_at) VALUES (?, ?, ?)`).run(quote, amount, now());
      return true;
    }
    const minted = await this.tracked(() => w.mintProofsBolt11(amount, q));
    let proofs = minted.result;
    if (!proofs) {
      // The mint may have signed and the answer got lost. Ask for those outputs again.
      proofs = await this.restoreRanges(minted.ranges, `mint:${quote}`, true).catch(() => []);
      if (!proofs.length) throw minted.error;
      console.warn(`[giveswipe] the answer to minting quote ${quote} was lost; restored ${total(proofs)} sats from the seed`);
    }
    const got = proofs;
    tx(this.db, () => {
      this.db.prepare(`INSERT OR IGNORE INTO cashu_mint_quotes (quote, sats, issued_at) VALUES (?, ?, ?)`).run(quote, amount, now());
      this.saveProofs(got, `mint:${quote}`);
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
    // A token minted after the mint rotated its keys names a keyset this wallet
    // has not seen. The library can't read such a token, so it never gets as
    // far as refreshing by itself: load the mint's keysets again first.
    try {
      w.decodeToken(token.trim());
    } catch {
      await w.loadMint(true).catch(() => {});
    }
    const swap = await this.tracked(() => patiently(() => w.receive(token.trim()), 3, 1000));
    let proofs = swap.result;
    if (!proofs) {
      if (isSpentError(swap.error)) throw bad("this token has already been redeemed");
      // The mint may have done the swap and the answer got lost: the token is
      // spent and nobody holds the new proofs. Ask for those outputs again.
      proofs = await this.restoreRanges(swap.ranges, "ecash", true).catch(() => []);
      if (!proofs.length) throw new HttpError(502, `the mint could not redeem the token: ${(swap.error as Error).message}`);
      console.warn(`[giveswipe] the answer to a swap was lost; restored ${total(proofs)} sats from the seed`);
    }
    this.saveProofs(proofs, "ecash");
    const got = total(proofs);
    return { sats: got, feeSats: offered - got };
  }

  // ---- ecash whose answer was lost (NUT-09) -----------------------------------

  /**
   * Ask the mint to sign these counters' outputs again, and keep what is ours:
   * proofs that are unspent and not in the table yet. Returns what was added.
   *
   * With `whole`, it also returns the proofs of these counters that are in the
   * table already. One operation asking about its own counters wants that: a
   * restore of everything (start-up, the admin button) may have stored its
   * lost outputs a moment earlier, and they are still that operation's result.
   */
  async restoreRanges(ranges: CounterRange[], source = "restored", whole = false): Promise<Proof[]> {
    if (!ranges.length) return [];
    const w = await this.wallet();
    const found: Proof[] = [];
    for (const r of ranges) {
      for (let at = r.start; at < r.start + r.count; at += RESTORE_BATCH) {
        const batch = await w.restore(at, Math.min(RESTORE_BATCH, r.start + r.count - at), { keysetId: r.keysetId });
        found.push(...batch.proofs);
      }
    }
    const have = this.db.prepare(`SELECT 1 FROM cashu_proofs WHERE secret = ?`);
    const known: Proof[] = [];
    const fresh: Proof[] = [];
    for (const p of found) (have.get(p.secret) ? known : fresh).push(p);
    let ours: Proof[] = [];
    if (fresh.length) {
      const states = await w.checkProofsStates(fresh);
      ours = fresh.filter((_, i) => states[i]?.state === CheckStateEnum.UNSPENT);
      tx(this.db, () => this.saveProofs(ours, source));
    }
    return whole ? [...known, ...ours] : ours;
  }

  /**
   * Go over every counter the pool has ever reserved. Run at start-up, it picks
   * up ecash that a crash left at the mint: signed for the pool, never stored.
   * A keyset the mint no longer knows is skipped.
   */
  async restoreFromSeed(): Promise<{ sats: number; proofs: number }> {
    const used = this.db.prepare(`SELECT keyset_id, next FROM cashu_counters WHERE next > 0`).all() as { keyset_id: string; next: number }[];
    let sats = 0;
    let proofs = 0;
    for (const k of used) {
      try {
        const back = await this.restoreRanges([{ keysetId: k.keyset_id, start: 0, count: k.next }], "restored");
        sats += total(back);
        proofs += back.length;
      } catch (e) {
        console.error(`[giveswipe] could not restore keyset ${k.keyset_id}: ${(e as Error).message}`);
      }
    }
    return { sats, proofs };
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
    // Only proofs on keysets the mint still lists can be spent. After a mint is
    // reset, or the database is pointed at another mint, the rest are dead
    // weight: leave them out instead of letting them stop every payout.
    const pool = this.rows("unspent").filter((p) => w.keyChain.isUnitKeyset(p.id));
    let picked: ProofLike[];
    try {
      picked = w.selectProofsToSend(pool, need, true).send;
      if (total(picked) < need + w.getFeesForProofs(picked).toNumber()) {
        throw new Error(`the pool holds ${total(pool)} sats of ecash; this payout needs ${need} plus input fees`);
      }
    } catch (e) {
      throw new RailError((e as Error).message, true); // nothing was sent
    }
    tx(this.db, () => this.setState(picked, "pending", quote.quote));

    // While this runs the proofs are this call's to settle. poolStatus() leaves
    // them alone: before the melt reaches the mint they still read as unspent
    // there, and it would hand them back to the pool.
    this.melting.add(quote.quote);
    try {
      const melt = await this.tracked(() => w.meltProofsBolt11(quote, picked));
      if (!melt.result) return await this.recover(w, quote, picked, melt.error as Error, melt.ranges);
      const res = melt.result;
      if (res.quote.state !== MeltQuoteState.PAID) {
        // The mint is still paying. Proofs stay pending; poolStatus() settles them later.
        throw new RailError(`the mint reports the payment as ${res.quote.state}`, false);
      }
      return this.settled(quote, picked, res.change, res.quote.payment_preimage);
    } finally {
      this.melting.delete(quote.quote);
    }
  }

  /** `change` is null when the payment went through but its change could not be asked for. */
  private settled(quote: MeltQuoteBolt11Response, picked: ProofLike[], change: Proof[] | null, preimage: string | null): PaymentResult {
    tx(this.db, () => {
      this.setState(picked, "spent", quote.quote);
      this.saveProofs(change ?? [], `change:${quote.quote}`);
    });
    // Without the change the fee is not known: it is not everything that was
    // left over. The change still reaches the pool on the next restore.
    const feeSats = change ? total(picked) - Amount.from(quote.amount).toNumber() - total(change) : null;
    return { ref: preimage || `melt:${quote.quote}`, feeSats };
  }

  /** The melt call failed. Ask the mint what happened before deciding. */
  private async recover(w: Wallet, quote: MeltQuoteBolt11Response, picked: ProofLike[], cause: Error, ranges: CounterRange[]): Promise<PaymentResult> {
    let q: MeltQuoteBolt11Response;
    try {
      q = await w.checkMeltQuoteBolt11(quote.quote);
    } catch (e) {
      throw new RailError(`${cause.message}; melt status check failed: ${(e as Error).message}`, false);
    }
    if (q.state === MeltQuoteState.PAID) {
      // Paid, but the answer with the change in it was lost. The change outputs
      // came from the seed too, so ask for them again.
      const change = await this.restoreRanges(ranges, `change:${quote.quote}`, true).catch(() => null);
      return this.settled(quote, picked, change, q.payment_preimage);
    }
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
    const busy = new Set<string>();
    for (const quote of this.melting) for (const p of this.rows("pending", quote)) busy.add(p.secret);
    const pending = this.rows("pending").filter((p) => !busy.has(p.secret));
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
      // A melt that finished after we stopped waiting may have left change.
      if (states.some((s) => s?.state === CheckStateEnum.SPENT)) await this.restoreFromSeed();
    }
    const one = (sql: string) => this.db.prepare(sql).get() as any;
    const p = one(`SELECT COALESCE(SUM(amount), 0) AS v FROM cashu_proofs WHERE state = 'pending'`).v;
    const n = one(`SELECT COUNT(*) AS v FROM cashu_proofs WHERE state = 'unspent'`).v;
    return { mint: this.mintUrl, unspentSats: this.balanceSats(), pendingSats: p, proofs: n };
  }
}
