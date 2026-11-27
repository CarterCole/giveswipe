// Demo mode: what lets a fresh checkout, or the public demo, show the whole
// money flow without real charities or real sats. Nothing here is on by
// default; each piece has its own switch (see config.ts).
//
//   DEV_TEST_DOMAINS=1  *.test charities resolve and verify without any lookup.
//                       On the cashu rail their "wallet" is the mint itself: the
//                       payout invoice is a mint quote, so the melt is a real one.
//   DEMO_SEED=1         an empty database gets a set of fictional charities.
//   DEMO_FAUCET=1       donors can ask for a little test ecash. Only useful on a
//                       mint whose Lightning backend is fake, where invoices pay
//                       themselves; on a real mint the request just times out.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { getEncodedToken, MintQuoteState, Wallet } from "@cashu/cashu-ts";
import { type DB, now, tx } from "./db.ts";
import { type DomainVerifier, newDomainToken } from "./domains.ts";
import { HttpError } from "./errors.ts";
import { normalizeLightningAddress, type Resolver } from "./lnaddress.ts";

/** Lightning Addresses at *.test resolve without touching the network; the rest go to `real`. */
export function testDomainResolver(real: Resolver): Resolver {
  return async (raw) => {
    const { address, domain } = normalizeLightningAddress(raw);
    if (!domain.endsWith(".test")) return real(raw);
    return { address, callback: `https://${domain}/cb`, minSendableMsat: 1000, maxSendableMsat: 1e11 };
  };
}

/** Websites at *.test verify without any lookup; the rest go to `real`. */
export function testDomainVerifier(real: DomainVerifier): DomainVerifier {
  return async (domain, website, token) =>
    domain.endsWith(".test")
      ? { verified: true, method: "dev", attempts: [{ method: "dev", where: domain, result: "*.test verifies in dev mode" }] }
      : real(domain, website, token);
}

/** A wallet at `mintUrl` that loads the mint's keysets on first use. */
function lazyWallet(mintUrl: string) {
  let p: Promise<Wallet> | null = null;
  return () => {
    if (!p) {
      const w = new Wallet(mintUrl, { unit: "sat" });
      p = w.loadMint().then(
        () => w,
        (e) => {
          p = null;
          throw e;
        },
      );
    }
    return p;
  };
}

/**
 * fetch() for the cashu rail when DEV_TEST_DOMAINS is on. An LNURL-pay callback
 * on a *.test host never leaves the machine: a stand-in charity wallet asks the
 * mint for an invoice (a mint quote), so paying it is a real melt that the mint
 * settles against its own quote. Every other request goes to the network.
 */
export function testWalletFetch(mintUrl: string, realFetch: typeof fetch = fetch): typeof fetch {
  const wallet = lazyWallet(mintUrl);
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    if (!url.hostname.endsWith(".test")) return realFetch(input, init);
    const msat = Number(url.searchParams.get("amount"));
    if (!Number.isInteger(msat) || msat < 1000 || msat % 1000 !== 0) {
      return Response.json({ status: "ERROR", reason: "amount must be a whole number of sats" });
    }
    const quote = await (await wallet()).createMintQuoteBolt11(msat / 1000);
    return Response.json({ pr: quote.request, routes: [] });
  }) as typeof fetch;
}

export type Drip = { token: string; sats: number; mint: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rateLimited = (e: unknown) =>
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

/** Hands out test ecash by minting it against invoices the fake backend pays itself. */
export class Faucet {
  mintUrl: string;
  waitMs: number;
  private wallet: () => Promise<Wallet>;

  constructor(mintUrl: string, waitMs = 15_000) {
    this.mintUrl = mintUrl;
    this.waitMs = waitMs;
    this.wallet = lazyWallet(mintUrl);
  }

  async drip(sats: number): Promise<Drip> {
    if (!Number.isInteger(sats) || sats < 1) throw new HttpError(400, "bad faucet amount");
    let w: Wallet;
    let quote: Awaited<ReturnType<Wallet["createMintQuoteBolt11"]>>;
    try {
      w = await patiently(() => this.wallet());
      quote = await patiently(() => w.createMintQuoteBolt11(sats));
      // The fake backend pays the invoice by itself a moment later. Ask sparingly:
      // every question counts against the mint's rate limit.
      const deadline = Date.now() + this.waitMs;
      for (let wait = 700; ; wait = Math.min(wait * 1.5, 3000)) {
        await sleep(wait);
        const state = (await patiently(() => w.checkMintQuoteBolt11(quote.quote))).state;
        if (state === MintQuoteState.PAID) break;
        if (Date.now() > deadline) {
          throw new HttpError(503, "this mint does not hand out test ecash: its invoices have to be paid for real");
        }
      }
      const proofs = await patiently(() => w.mintProofsBolt11(sats, quote.quote));
      return { token: getEncodedToken({ mint: this.mintUrl, proofs, unit: "sat" }), sats, mint: this.mintUrl };
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (rateLimited(e)) throw new HttpError(503, "the mint is busy (rate limited); try again in a minute");
      throw new HttpError(502, `the mint did not answer: ${(e as Error).message}`);
    }
  }
}

/** Fictional charities on reserved .test domains. The card art is in public/demo. */
export const DEMO_CHARITIES = [
  {
    slug: "riverbend-rescue",
    name: "Riverbend Animal Rescue",
    category: "animals",
    mission: "Vet care, foster homes and second chances for the dogs and cats nobody came back for.",
  },
  {
    slug: "openshelf",
    name: "Open Shelf Book Van",
    category: "education",
    mission: "Free books and reading tutors for kids in towns that don't have a public library.",
  },
  {
    slug: "tidewater-cleanup",
    name: "Tidewater Cleanup Crew",
    category: "environment",
    mission: "Volunteers pulling plastic out of rivers and marshes before it reaches the sea.",
  },
  {
    slug: "secondhelping",
    name: "Second Helping Kitchen",
    category: "hunger",
    mission: "A hot meal every night, cooked from food that grocery stores were about to throw away.",
  },
  {
    slug: "nightbus-clinic",
    name: "Night Bus Clinic",
    category: "health",
    mission: "A clinic on wheels that brings nurses and basic medicine to people sleeping outside.",
  },
  {
    slug: "keysfirst",
    name: "Keys First Fund",
    category: "housing",
    mission: "First month's rent and a deposit, so a family can move out of a shelter and into a home.",
  },
  {
    slug: "signalfire-relief",
    name: "Signal Fire Relief",
    category: "disaster-relief",
    mission: "Clean water, generators and satellite internet in the first days after a storm or a wildfire.",
  },
  {
    slug: "porchlight-music",
    name: "Porchlight Music Club",
    category: "arts",
    mission: "Instruments and free lessons for any kid who wants to learn to play.",
  },
] as const;

/**
 * Put the demo charities into an empty database, already approved and verified
 * (the way a *.test domain verifies in dev). Does nothing once any charity
 * exists, so it never mixes demo entries into real data. Returns how many it added.
 */
export function seedDemoCharities(db: DB): number {
  const existing = (db.prepare(`SELECT COUNT(*) AS n FROM charities`).get() as { n: number }).n;
  if (existing > 0) return 0;
  const insert = db.prepare(
    `INSERT INTO charities (id, name, mission, website, email, category, image_url, lightning_address,
       ln_min_sendable_msat, ln_max_sendable_msat, status, review_note, status_token_hash, created_at, reviewed_at,
       domain, domain_token, domain_verified_at, domain_method, domain_checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1000, 100000000000, 'approved', 'Demo charity (fictional)', ?, ?, ?, ?, ?, ?, 'dev', ?)`,
  );
  const t = now();
  tx(db, () => {
    DEMO_CHARITIES.forEach((c, i) => {
      const domain = `${c.slug}.test`;
      // Nobody holds the status token: these entries are managed from /admin only.
      const tokenHash = createHash("sha256").update(randomBytes(24)).digest("hex");
      // The app lists the most recently reviewed first; keep the order above.
      const at = t - i * 1000;
      insert.run(
        randomUUID(),
        c.name,
        c.mission,
        `https://${domain}/`,
        "demo@example.com",
        c.category,
        `/demo/${c.slug}.jpg`,
        `give@${domain}`,
        tokenHash,
        at,
        at,
        domain,
        newDomainToken(),
        at,
        at,
      );
    });
  });
  return DEMO_CHARITIES.length;
}
