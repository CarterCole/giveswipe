// The micro-donation ledger.
//
// Money flow:
//   1. Donor tops up (e.g. $5) by handing over a Cashu ecash token, or by paying
//      a Lightning invoice into the platform pool wallet. Their balance is
//      credited in cents at the current rate.
//   2. Each right-swipe debits 1-5 cents and records a pending donation. No
//      money moves; this is a ledger write, so it is free and instant.
//   3. A settlement job sums each charity's pending donations and, once the
//      sum crosses a threshold (default $1), pays the charity ONE Lightning
//      payment for the whole batch. That turns thousands of 5c swipes into a
//      handful of payments whose fees are a rounding error.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Config } from "./config.ts";
import { type DB, now, tx } from "./db.ts";
import { bad, HttpError, notFound } from "./errors.ts";
import { centsToSatsCeil, centsToSatsFloor, formatCents, satsToCentsFloor } from "./money.ts";
import { type Rail, RailError } from "./rails.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const DAY_MS = 24 * 60 * 60 * 1000;
const DONATION_ID = /^[A-Za-z0-9_-]{8,64}$/;
export const MAX_BATCH = 200;

export type DonationInput = { id: string; charityId: string; cents?: number };
export type DonationResult = {
  id: string;
  status: "accepted" | "duplicate" | "rejected";
  reason?: string;
};

export class Ledger {
  db: DB;
  rail: Rail;
  config: Config;
  settling = false;

  constructor(db: DB, rail: Rail, config: Config) {
    this.db = db;
    this.rail = rail;
    this.config = config;
  }

  // ---- donors ------------------------------------------------------------

  createUser() {
    const id = randomUUID();
    const token = randomBytes(32).toString("base64url");
    this.db.prepare(`INSERT INTO users (id, token_hash, created_at) VALUES (?, ?, ?)`).run(id, hash(token), now());
    return { id, token };
  }

  userForToken(token: string): { id: string; balance_cents: number } | null {
    if (!token) return null;
    return (this.db.prepare(`SELECT id, balance_cents FROM users WHERE token_hash = ?`).get(hash(token)) as any) ?? null;
  }

  spentLast24h(userId: string): number {
    const r: any = this.db
      .prepare(`SELECT COALESCE(SUM(cents), 0) AS s FROM donations WHERE user_id = ? AND created_at > ?`)
      .get(userId, now() - DAY_MS);
    return r.s;
  }

  summary(userId: string) {
    const u: any = this.db.prepare(`SELECT balance_cents FROM users WHERE id = ?`).get(userId);
    if (!u) throw notFound("user not found");
    const totals: any = this.db
      .prepare(
        `SELECT COUNT(*) AS swipes, COALESCE(SUM(cents), 0) AS cents,
                COALESCE(SUM(CASE WHEN status = 'settled' THEN cents END), 0) AS settled_cents
         FROM donations WHERE user_id = ?`,
      )
      .get(userId);
    const spent = this.spentLast24h(userId);
    return {
      balanceCents: u.balance_cents,
      donatedCents: totals.cents,
      deliveredCents: totals.settled_cents,
      swipes: totals.swipes,
      dailyRemainingCents: Math.max(0, this.config.dailyCapCents - spent),
      maxDonationCents: this.config.maxDonationCents,
    };
  }

  // ---- top-ups -------------------------------------------------------------

  async createTopup(userId: string, cents: unknown) {
    const c = Number(cents);
    if (!Number.isInteger(c) || c < this.config.minTopupCents || c > this.config.maxTopupCents) {
      throw bad(`top-up must be between ${this.config.minTopupCents} and ${this.config.maxTopupCents} cents`);
    }
    const rate = await this.rail.btcUsd();
    // Round sats up so the pool always receives at least what we credit.
    const sats = centsToSatsCeil(c, rate);
    const inv = await this.rail.createInvoice(sats, `GiveSwipe top-up ${(c / 100).toFixed(2)} USD`);
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO topups (id, user_id, cents, sats, invoice_id, bolt11, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, userId, c, sats, inv.id, inv.bolt11, now());
    return this.topupView(id);
  }

  topupView(id: string) {
    const t: any = this.db.prepare(`SELECT * FROM topups WHERE id = ?`).get(id);
    return {
      id: t.id,
      method: t.method,
      cents: t.cents,
      sats: t.sats,
      bolt11: t.bolt11,
      status: t.status,
      createdAt: t.created_at,
    };
  }

  /**
   * Top up with a Cashu token. The rail swaps it into the pool first (so the
   * donor can't spend it again), then the donor is credited for what arrived.
   */
  async redeemEcash(userId: string, raw: unknown) {
    const rail = this.rail;
    if (!rail.inspectEcash || !rail.receiveEcash) throw bad("this server does not take ecash top-ups");
    const token = typeof raw === "string" ? raw.trim().replace(/^cashu:/i, "") : "";
    if (!token) throw bad("paste a Cashu token");
    if (token.length > 32_000) throw bad("that token is too large");
    const tokenId = `ecash:${hash(token)}`;
    if (this.db.prepare(`SELECT 1 FROM topups WHERE invoice_id = ?`).get(tokenId)) {
      throw bad("this token has already been redeemed");
    }

    const { sats: offered } = rail.inspectEcash(token);
    const rate = await rail.btcUsd();
    const worth = satsToCentsFloor(offered, rate);
    if (worth < this.config.maxDonationCents) {
      throw bad(`that token is worth ${worth}¢; the smallest top-up is one swipe (${this.config.maxDonationCents}¢)`);
    }
    if (worth > this.config.maxTopupCents) {
      throw bad(`top-ups are limited to ${formatCents(this.config.maxTopupCents)}; that token is worth ${formatCents(worth)}`);
    }

    const got = await rail.receiveEcash(token);
    const cents = satsToCentsFloor(got.sats, rate);
    const id = randomUUID();
    tx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO topups (id, user_id, cents, sats, invoice_id, bolt11, status, method, created_at, paid_at)
           VALUES (?, ?, ?, ?, ?, '', 'paid', 'ecash', ?, ?)`,
        )
        .run(id, userId, cents, got.sats, tokenId, now(), now());
      this.db.prepare(`UPDATE users SET balance_cents = balance_cents + ? WHERE id = ?`).run(cents, userId);
    });
    return { ...this.topupView(id), feeSats: got.feeSats };
  }

  /** Ask the rail whether the invoice is paid; credit the donor exactly once. */
  async refreshTopup(userId: string, topupId: string) {
    const t: any = this.db.prepare(`SELECT * FROM topups WHERE id = ? AND user_id = ?`).get(topupId, userId);
    if (!t) throw notFound("top-up not found");
    if (t.status === "pending" && (await this.rail.isInvoicePaid(t.invoice_id))) {
      tx(this.db, () => {
        const changed = this.db
          .prepare(`UPDATE topups SET status = 'paid', paid_at = ? WHERE id = ? AND status = 'pending'`)
          .run(now(), t.id).changes;
        if (changed === 1) {
          this.db.prepare(`UPDATE users SET balance_cents = balance_cents + ? WHERE id = ?`).run(t.cents, userId);
        }
      });
    }
    return this.topupView(t.id);
  }

  // ---- donations -----------------------------------------------------------

  /**
   * Record a batch of swipes. The app queues swipes locally and sends them a
   * few at a time; each carries a client-made id, so a retried batch never
   * double-charges. Each item is accepted or rejected on its own.
   */
  donate(userId: string, items: unknown): { results: DonationResult[]; balanceCents: number } {
    if (!Array.isArray(items) || items.length === 0) throw bad("donations must be a non-empty array");
    if (items.length > MAX_BATCH) throw bad(`at most ${MAX_BATCH} donations per request`);

    const approved = new Set(
      (this.db.prepare(`SELECT id FROM charities WHERE status = 'approved'`).all() as any[]).map((r) => r.id),
    );
    const findDonation = this.db.prepare(`SELECT user_id FROM donations WHERE id = ?`);
    const debit = this.db.prepare(
      `UPDATE users SET balance_cents = balance_cents - ? WHERE id = ? AND balance_cents >= ?`,
    );
    const insert = this.db.prepare(
      `INSERT INTO donations (id, user_id, charity_id, cents, created_at) VALUES (?, ?, ?, ?, ?)`,
    );

    return tx(this.db, () => {
      let spent = this.spentLast24h(userId);
      const results: DonationResult[] = [];
      for (const raw of items as DonationInput[]) {
        const id = String(raw?.id ?? "");
        const reject = (reason: string) => results.push({ id, status: "rejected", reason });
        if (!DONATION_ID.test(id)) {
          reject("invalid id");
          continue;
        }
        const existing: any = findDonation.get(id);
        if (existing) {
          if (existing.user_id === userId) results.push({ id, status: "duplicate" });
          else reject("invalid id");
          continue;
        }
        const cents = raw.cents === undefined ? this.config.maxDonationCents : Number(raw.cents);
        if (!Number.isInteger(cents) || cents < 1 || cents > this.config.maxDonationCents) {
          reject(`amount must be 1-${this.config.maxDonationCents} cents`);
          continue;
        }
        if (!approved.has(raw.charityId)) {
          reject("charity is not accepting donations");
          continue;
        }
        if (spent + cents > this.config.dailyCapCents) {
          reject("daily limit reached");
          continue;
        }
        if (debit.run(cents, userId, cents).changes !== 1) {
          reject("insufficient balance");
          continue;
        }
        insert.run(id, userId, raw.charityId, cents, now());
        spent += cents;
        results.push({ id, status: "accepted" });
      }
      const u: any = this.db.prepare(`SELECT balance_cents FROM users WHERE id = ?`).get(userId);
      return { results, balanceCents: u.balance_cents };
    });
  }

  /** Per-charity totals for the donor's history screen. */
  history(userId: string) {
    return this.db
      .prepare(
        `SELECT c.id AS charityId, c.name, COUNT(*) AS swipes, SUM(d.cents) AS cents,
                SUM(CASE WHEN d.status = 'settled' THEN d.cents ELSE 0 END) AS deliveredCents,
                MAX(d.created_at) AS lastAt
         FROM donations d JOIN charities c ON c.id = d.charity_id
         WHERE d.user_id = ? GROUP BY c.id ORDER BY lastAt DESC`,
      )
      .all(userId);
  }

  // ---- settlement ----------------------------------------------------------

  /**
   * Pay every charity whose pending donations have crossed the threshold.
   * Safe to call repeatedly; overlapping calls are skipped.
   */
  async settle() {
    if (this.settling) return { skipped: true, payouts: [] as any[] };
    this.settling = true;
    try {
      const due = this.db
        .prepare(
          `SELECT c.id, c.lightning_address, c.ln_min_sendable_msat, c.ln_max_sendable_msat, SUM(d.cents) AS cents
           FROM donations d JOIN charities c ON c.id = d.charity_id
           WHERE d.status = 'pending' AND c.status = 'approved'
           GROUP BY c.id HAVING SUM(d.cents) >= ?`,
        )
        .all(this.config.payoutMinCents) as any[];

      const payouts: ReturnType<Ledger["payoutView"]>[] = [];
      if (due.length === 0) return { skipped: false, payouts };
      const rate = await this.rail.btcUsd();
      for (const c of due) payouts.push(await this.payCharity(c, rate));
      return { skipped: false, payouts };
    } finally {
      this.settling = false;
    }
  }

  async payCharity(c: any, rate: number) {
    const payoutId = randomUUID();
    // Claim the pending donations for this payout before any money moves.
    const claimed = tx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO payouts (id, charity_id, lightning_address, cents, donation_count, btc_usd, status, created_at)
           VALUES (?, ?, ?, 0, 0, ?, 'sending', ?)`,
        )
        .run(payoutId, c.id, c.lightning_address, rate, now());
      this.db
        .prepare(`UPDATE donations SET status = 'batched', payout_id = ? WHERE charity_id = ? AND status = 'pending'`)
        .run(payoutId, c.id);
      const sum: any = this.db
        .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(cents), 0) AS cents FROM donations WHERE payout_id = ?`)
        .get(payoutId);
      // Floor: never send the charity more than donors actually gave.
      const sats = centsToSatsFloor(sum.cents, rate);
      this.db
        .prepare(`UPDATE payouts SET cents = ?, donation_count = ?, sats = ? WHERE id = ?`)
        .run(sum.cents, sum.n, sats, payoutId);
      return { cents: sum.cents as number, count: sum.n as number, sats };
    });

    const msat = claimed.sats * 1000;
    if (c.ln_min_sendable_msat && msat < c.ln_min_sendable_msat) {
      this.release(payoutId, `below the charity wallet's minimum (${c.ln_min_sendable_msat / 1000} sats)`);
      return this.payoutView(payoutId);
    }
    if (c.ln_max_sendable_msat && msat > c.ln_max_sendable_msat) {
      this.release(payoutId, `above the charity wallet's maximum (${c.ln_max_sendable_msat / 1000} sats)`);
      return this.payoutView(payoutId);
    }

    try {
      const memo = `GiveSwipe: ${claimed.count} donations`;
      const r = await this.rail.payLightningAddress(c.lightning_address, claimed.sats, memo);
      this.markSent(payoutId, r.ref, r.feeSats);
    } catch (e) {
      const definite = e instanceof RailError && e.definite;
      if (definite) this.release(payoutId, (e as Error).message);
      else {
        this.db
          .prepare(`UPDATE payouts SET status = 'unknown', error = ? WHERE id = ?`)
          .run((e as Error).message, payoutId);
      }
    }
    return this.payoutView(payoutId);
  }

  markSent(payoutId: string, ref: string | null, feeSats: number | null) {
    tx(this.db, () => {
      this.db
        .prepare(
          `UPDATE payouts SET status = 'sent', rail_ref = ?, fee_sats = ?, completed_at = ?, error = NULL WHERE id = ?`,
        )
        .run(ref, feeSats, now(), payoutId);
      this.db.prepare(`UPDATE donations SET status = 'settled' WHERE payout_id = ?`).run(payoutId);
    });
  }

  /** The payment definitely did not happen: return its donations to the pending pool. */
  release(payoutId: string, error: string) {
    tx(this.db, () => {
      this.db
        .prepare(`UPDATE payouts SET status = 'failed', error = ?, completed_at = ? WHERE id = ?`)
        .run(error, now(), payoutId);
      this.db
        .prepare(`UPDATE donations SET status = 'pending', payout_id = NULL WHERE payout_id = ?`)
        .run(payoutId);
    });
  }

  /** Admin decision after checking the wallet for a payout stuck in "unknown". */
  resolvePayout(payoutId: string, outcome: unknown, ref?: string) {
    const p: any = this.db.prepare(`SELECT status FROM payouts WHERE id = ?`).get(payoutId);
    if (!p) throw notFound("payout not found");
    if (p.status !== "unknown" && p.status !== "sending") {
      throw new HttpError(409, `payout is already ${p.status}`);
    }
    if (outcome === "sent") this.markSent(payoutId, ref ?? null, null);
    else if (outcome === "failed") this.release(payoutId, "marked failed by admin");
    else throw bad('outcome must be "sent" or "failed"');
    return this.payoutView(payoutId);
  }

  payoutView(id: string) {
    const p: any = this.db
      .prepare(`SELECT p.*, c.name FROM payouts p JOIN charities c ON c.id = p.charity_id WHERE p.id = ?`)
      .get(id);
    return {
      id: p.id,
      charityId: p.charity_id,
      charityName: p.name,
      lightningAddress: p.lightning_address,
      cents: p.cents,
      donationCount: p.donation_count,
      sats: p.sats,
      feeSats: p.fee_sats,
      btcUsd: p.btc_usd,
      status: p.status,
      railRef: p.rail_ref,
      error: p.error,
      createdAt: p.created_at,
      completedAt: p.completed_at,
    };
  }

  listPayouts(limit = 100) {
    return (this.db.prepare(`SELECT id FROM payouts ORDER BY created_at DESC LIMIT ?`).all(limit) as any[]).map((r) =>
      this.payoutView(r.id),
    );
  }

  /**
   * Books must balance: every paid top-up cent is either still in a donor's
   * balance or sitting in a donation. Returns the totals and whether they match.
   */
  reconcile() {
    const one = (sql: string) => (this.db.prepare(sql).get() as any).v as number;
    const toppedUp = one(`SELECT COALESCE(SUM(cents), 0) AS v FROM topups WHERE status = 'paid'`);
    const balances = one(`SELECT COALESCE(SUM(balance_cents), 0) AS v FROM users`);
    const donated = one(`SELECT COALESCE(SUM(cents), 0) AS v FROM donations`);
    const pending = one(`SELECT COALESCE(SUM(cents), 0) AS v FROM donations WHERE status = 'pending'`);
    const inFlight = one(`SELECT COALESCE(SUM(cents), 0) AS v FROM donations WHERE status = 'batched'`);
    const settled = one(`SELECT COALESCE(SUM(cents), 0) AS v FROM donations WHERE status = 'settled'`);
    const satsPaid = one(`SELECT COALESCE(SUM(sats), 0) AS v FROM payouts WHERE status = 'sent'`);
    const feeSats = one(`SELECT COALESCE(SUM(fee_sats), 0) AS v FROM payouts WHERE status = 'sent'`);
    const unknownPayouts = one(`SELECT COUNT(*) AS v FROM payouts WHERE status IN ('unknown', 'sending')`);
    return {
      toppedUpCents: toppedUp,
      donorBalancesCents: balances,
      donatedCents: donated,
      pendingCents: pending,
      inFlightCents: inFlight,
      settledCents: settled,
      satsPaid,
      feeSats,
      unknownPayouts,
      balanced: toppedUp === balances + donated,
    };
  }
}
