import { randomBytes } from "node:crypto";

export type RailName = "cashu" | "mock" | "nwc" | "coinos";
const RAILS: RailName[] = ["cashu", "mock", "nwc", "coinos"];

export type Config = {
  port: number;
  dbPath: string;
  adminToken: string;
  /** Hard ceiling on a single swipe donation, in US cents. */
  maxDonationCents: number;
  /** Rolling 24h ceiling per donor, in US cents. Stops runaway swiping. */
  dailyCapCents: number;
  /** A charity is paid once its unpaid pledges reach this many cents. */
  payoutMinCents: number;
  /**
   * What is kept back from each payout to pay the mint's Lightning fee reserve
   * and input fees, in basis points of the payout, with a floor in sats. The
   * pool holds only what donors put in, so the fees have to come out of the batch.
   */
  payoutFeeBps: number;
  payoutFeeMinSats: number;
  /** How often the server checks one open Lightning top-up by itself. */
  topupSweepMs: number;
  minTopupCents: number;
  maxTopupCents: number;
  settleIntervalMs: number;
  /** Charity applications allowed per IP per hour. */
  applyLimitPerHour: number;
  /**
   * New anonymous donor accounts allowed per IP per hour. Raise it where many
   * visitors share an address, e.g. behind a proxy that only passes on its own.
   */
  signupLimitPerHour: number;
  rail: RailName;
  /** The Cashu mint that holds the pool's ecash (cashu rail). */
  cashuMintUrl: string;
  /** nostr+walletconnect:// string for the pool wallet. Secret: env only. */
  nwcUrl: string;
  priceUrl: string;
  /** Legacy custodial Coinos server (coinos-server), not Coinos v3. */
  coinos: { url: string; token: string; pin: string };
  /** *.test charities resolve and verify without the network. Always on for the mock rail. */
  devTestDomains: boolean;
  /** Fill an empty database with the fictional demo charities. */
  demoSeed: boolean;
  /** Let donors ask for test ecash (cashu rail on a mint with a fake Lightning backend). */
  demoFaucet: boolean;
  /** What one faucet request is worth, in US cents. */
  demoFaucetCents: number;
};

const int = (v: string | undefined, fallback: number) => {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) ? n : fallback;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Cashu is the primary rail: setting a mint is enough to select it.
  const rail = (env.GIVESWIPE_RAIL ?? (env.CASHU_MINT_URL ? "cashu" : "mock")) as RailName;
  if (!RAILS.includes(rail)) throw new Error(`GIVESWIPE_RAIL must be one of ${RAILS.join(", ")}, got ${rail}`);

  let adminToken = env.ADMIN_TOKEN ?? "";
  if (!adminToken) {
    if (rail !== "mock") throw new Error("ADMIN_TOKEN is required when moving real money");
    adminToken = randomBytes(18).toString("base64url");
    console.log(`[giveswipe] no ADMIN_TOKEN set; using a throwaway one for this run: ${adminToken}`);
  }

  const config: Config = {
    port: int(env.PORT, 8787),
    dbPath: env.DB_PATH ?? "giveswipe.db",
    adminToken,
    maxDonationCents: int(env.MAX_DONATION_CENTS, 5),
    dailyCapCents: int(env.DAILY_CAP_CENTS, 500),
    payoutMinCents: int(env.PAYOUT_MIN_CENTS, 100),
    payoutFeeBps: int(env.PAYOUT_FEE_BPS, 150),
    payoutFeeMinSats: int(env.PAYOUT_FEE_MIN_SATS, 4),
    topupSweepMs: int(env.TOPUP_SWEEP_MS, 7500), // 60 s / 8, the sweep's share of the mint's quote checks
    minTopupCents: int(env.MIN_TOPUP_CENTS, 100),
    maxTopupCents: int(env.MAX_TOPUP_CENTS, 5000),
    settleIntervalMs: int(env.SETTLE_INTERVAL_MS, 10 * 60 * 1000),
    applyLimitPerHour: int(env.APPLY_LIMIT_PER_HOUR, 5),
    signupLimitPerHour: int(env.SIGNUP_LIMIT_PER_HOUR, 20),
    rail,
    cashuMintUrl: (env.CASHU_MINT_URL ?? "").trim(),
    nwcUrl: env.NWC_URL ?? "",
    priceUrl: env.PRICE_URL ?? "https://mempool.space/api/v1/prices",
    coinos: {
      url: (env.COINOS_URL ?? "http://localhost:3119").replace(/\/$/, ""),
      token: env.COINOS_TOKEN ?? "",
      pin: env.COINOS_PIN ?? "",
    },
    devTestDomains: rail === "mock" || env.DEV_TEST_DOMAINS === "1",
    demoSeed: env.DEMO_SEED === "1",
    demoFaucet: env.DEMO_FAUCET === "1",
    demoFaucetCents: int(env.DEMO_FAUCET_CENTS, 200),
  };

  if (rail === "cashu" && !/^https?:\/\/./.test(config.cashuMintUrl)) {
    throw new Error("CASHU_MINT_URL must be the mint's URL, e.g. https://mint.example.com");
  }
  if (config.demoFaucet && rail !== "cashu") throw new Error("DEMO_FAUCET needs the cashu rail (set CASHU_MINT_URL)");
  if (rail === "nwc" && !config.nwcUrl.startsWith("nostr+walletconnect://")) {
    throw new Error("NWC_URL must be the pool wallet's nostr+walletconnect:// connection string");
  }
  if (rail === "coinos" && !config.coinos.token) {
    throw new Error("COINOS_TOKEN (the platform wallet's JWT) is required for the coinos rail");
  }
  return config;
}
