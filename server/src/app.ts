import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { CATEGORIES, Charities } from "./charities.ts";
import type { Config } from "./config.ts";
import type { DB } from "./db.ts";
import type { Faucet } from "./demo.ts";
import { type DomainVerifier, makeDomainVerifier } from "./domains.ts";
import { HttpError, notFound, unauthorized } from "./errors.ts";
import { makeHandler, type Req, Router, rateLimit } from "./http.ts";
import type { Resolver } from "./lnaddress.ts";
import { Ledger } from "./ledger.ts";
import { centsToSatsCeil } from "./money.ts";
import { MockRail, type Rail } from "./rails.ts";

const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
const PAGES = {
  "/": "index.html",
  "/apply": "apply.html",
  "/status": "status.html",
  "/admin": "admin.html",
  "/privacy": "privacy.html",
  "/support": "support.html",
};

const bearer = (req: Req) => {
  const h = String(req.headers.authorization ?? "");
  return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
};

export function buildApp(opts: {
  config: Config;
  db: DB;
  rail: Rail;
  resolve: Resolver;
  verifyDomain?: DomainVerifier;
  /** Demo only: hands donors test ecash. See demo.ts. */
  faucet?: Pick<Faucet, "drip">;
}) {
  const { config, db, rail, resolve, faucet } = opts;
  const ledger = new Ledger(db, rail, config);
  const charities = new Charities(db, resolve, opts.verifyDomain ?? makeDomainVerifier());
  const r = new Router();

  const applyLimit = rateLimit(config.applyLimitPerHour, 60 * 60 * 1000);
  const signupLimit = rateLimit(config.signupLimitPerHour, 60 * 60 * 1000);
  const verifyLimit = rateLimit(30, 60 * 60 * 1000);
  const ecashLimit = rateLimit(30, 60 * 60 * 1000);
  // Every Lightning top-up is a quote at the mint that then has to be watched.
  const topupLimit = rateLimit(20, 60 * 60 * 1000);
  const topupAddressLimit = rateLimit(300, 60 * 60 * 1000);
  const adminKey = Buffer.from(config.adminToken);

  const donor = (req: Req) => {
    const u = ledger.userForToken(bearer(req));
    if (!u) throw unauthorized();
    return u;
  };
  const admin = (req: Req) => {
    const got = Buffer.from(bearer(req));
    if (got.length !== adminKey.length || !timingSafeEqual(got, adminKey)) throw unauthorized();
  };

  // ---- public ----
  r.get("/api/health", () => ({ ok: true, rail: rail.name }));
  r.get("/api/config", () => ({
    rail: rail.name,
    // Present when donors can top up by pasting a Cashu token from this mint.
    ecash: rail.receiveEcash && rail.mintUrl ? { mint: rail.mintUrl } : null,
    maxDonationCents: config.maxDonationCents,
    dailyCapCents: config.dailyCapCents,
    payoutMinCents: config.payoutMinCents,
    payoutFeeBps: config.payoutFeeBps,
    payoutFeeMinSats: config.payoutFeeMinSats,
    minTopupCents: config.minTopupCents,
    maxTopupCents: config.maxTopupCents,
    settleIntervalMs: config.settleIntervalMs,
    categories: CATEGORIES,
    // Set when this server is a demo: fictional charities, or ecash that isn't worth anything.
    demo: config.demoSeed || faucet ? { faucet: Boolean(faucet) } : null,
  }));
  r.get("/api/charities", () => ({ charities: charities.listApproved() }));

  // ---- charity applications ----
  r.post("/api/charities/apply", async (req) => {
    applyLimit(req.ip);
    return charities.apply(req.body);
  });
  r.get("/api/charities/applications/:id", (req) =>
    charities.status(req.params.id, req.query.get("token") ?? ""),
  );
  r.post("/api/charities/applications/:id/verify-domain", (req) => {
    verifyLimit(req.ip);
    return charities.verifyOwned(req.params.id, String(req.body?.token ?? ""));
  });

  // ---- donors ----
  r.post("/api/users", (req) => {
    signupLimit(req.ip);
    return ledger.createUser();
  });
  r.get("/api/me", (req) => ledger.summary(donor(req).id));
  r.post("/api/topups", (req) => {
    const u = donor(req);
    topupLimit(u.id);
    topupAddressLimit(req.ip);
    return ledger.createTopup(u.id, req.body?.cents);
  });
  r.get("/api/topups/:id", (req) => ledger.refreshTopup(donor(req).id, req.params.id));
  r.post("/api/topups/ecash", (req) => {
    const u = donor(req);
    ecashLimit(u.id);
    return ledger.redeemEcash(u.id, req.body?.token);
  });
  r.post("/api/donations", (req) => ledger.donate(donor(req).id, req.body?.donations));
  r.get("/api/donations", (req) => ({ charities: ledger.history(donor(req).id) }));

  // ---- admin ----
  r.get("/api/admin/charities", (req) => {
    admin(req);
    return { charities: charities.listForAdmin(req.query.get("status") ?? "pending") };
  });
  r.post("/api/admin/charities/:id/verify-domain", async (req) => {
    admin(req);
    const check = await charities.checkDomain(req.params.id);
    return { check, charity: charities.listForAdmin("all").find((c) => c.id === req.params.id) };
  });
  r.post("/api/admin/charities/:id/review", (req) => {
    admin(req);
    return charities.review(req.params.id, req.body?.decision, req.body?.note);
  });
  r.get("/api/admin/payouts", (req) => {
    admin(req);
    return { payouts: ledger.listPayouts() };
  });
  r.post("/api/admin/payouts/:id/resolve", (req) => {
    admin(req);
    return ledger.resolvePayout(req.params.id, req.body?.outcome, req.body?.ref);
  });
  r.post("/api/admin/settle", async (req) => {
    admin(req);
    return ledger.settle();
  });
  // Ask the mint again for anything it signed for the pool that was never stored.
  r.post("/api/admin/pool/restore", async (req) => {
    admin(req);
    if (!rail.restoreFromSeed) throw notFound("this rail has no ecash pool");
    return rail.restoreFromSeed();
  });
  // What the server takes the caller's address to be: for setting TRUST_PROXY right.
  r.get("/api/admin/whoami", (req) => {
    admin(req);
    return { ip: req.ip, forwardedFor: req.headers["x-forwarded-for"] ?? null };
  });
  r.get("/api/admin/stats", async (req) => {
    admin(req);
    const books = ledger.reconcile();
    let pool: any = null;
    if (rail.poolStatus) pool = await rail.poolStatus().catch((e) => ({ error: (e as Error).message }));
    // The books always add up in cents. What can go wrong is the pool not
    // holding enough ecash to back them, so compare the two at today's price.
    if (pool && !pool.error) {
      const rate = await rail.btcUsd().catch(() => 0);
      if (rate > 0) {
        pool.owedSats = centsToSatsCeil(books.donorBalancesCents + books.pendingCents + books.inFlightCents, rate);
        pool.shortSats = Math.max(0, pool.owedSats - pool.unspentSats - pool.pendingSats);
      }
    }
    const counts = Object.fromEntries(
      (db.prepare(`SELECT status, COUNT(*) AS n FROM charities GROUP BY status`).all() as any[]).map((x) => [
        x.status,
        x.n,
      ]),
    );
    return { rail: rail.name, charities: counts, ledger: books, pool };
  });

  // ---- demo only: a little test ecash to paste into the app ----
  if (faucet) {
    const faucetLimit = rateLimit(6, 60 * 60 * 1000);
    const faucetTotal = rateLimit(300, 60 * 60 * 1000);
    r.post("/api/demo/faucet", async (req) => {
      const u = donor(req);
      faucetLimit(u.id);
      faucetTotal("everyone");
      return faucet.drip(centsToSatsCeil(config.demoFaucetCents, await rail.btcUsd()));
    });
  }

  // ---- dev only: pretend a top-up invoice was paid ----
  if (rail instanceof MockRail) {
    r.post("/api/dev/topups/:id/pay", (req) => {
      const t: any = db.prepare(`SELECT invoice_id FROM topups WHERE id = ?`).get(req.params.id);
      if (!t || !rail.markPaid(t.invoice_id)) throw notFound("top-up not found");
      return { ok: true };
    });
  }

  // Whatever a request does, it must not be able to stop the process.
  const handle = makeHandler(r, PUBLIC_DIR, PAGES);
  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error("[giveswipe] request failed", req.method, req.url, e);
      res.destroy();
    });
  });
  return { server, ledger, charities, router: r };
}

export { HttpError };
