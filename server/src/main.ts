import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { now, openDb } from "./db.ts";
import { Faucet, seedDemoCharities, testDomainResolver, testDomainVerifier, testWalletFetch } from "./demo.ts";
import { type DomainVerifier, makeDomainVerifier } from "./domains.ts";
import { makeResolver, type Resolver } from "./lnaddress.ts";
import { makeRail } from "./rails.ts";

const config = loadConfig();
const db = openDb(config.dbPath);

// A payout left in "sending" means the process died mid-payment. We can't know
// whether it went out, so park it for an admin instead of retrying.
const stuck = db
  .prepare(`UPDATE payouts SET status = 'unknown', error = 'process restarted mid-payment' WHERE status = 'sending'`)
  .run().changes;
if (stuck) console.warn(`[giveswipe] ${stuck} payout(s) need review in /admin (status unknown)`);

// On the mock rail (or with DEV_TEST_DOMAINS=1, e.g. against a local FakeWallet
// mint), Lightning Addresses and websites at *.test need no network lookup.
const devTestDomains = config.devTestDomains;
const resolve: Resolver = devTestDomains ? testDomainResolver(makeResolver()) : makeResolver();
const verifyDomain: DomainVerifier = devTestDomains ? testDomainVerifier(makeDomainVerifier()) : makeDomainVerifier();

// On the cashu rail the mint also stands in for the wallets of *.test charities,
// so their payouts are real melts (see demo.ts).
const railFetch = devTestDomains && config.rail === "cashu" ? testWalletFetch(config.cashuMintUrl) : undefined;
const rail = makeRail(config, resolve, db, railFetch);

if (config.demoSeed) {
  const added = seedDemoCharities(db);
  if (added) console.log(`[giveswipe] demo: added ${added} fictional charities to an empty database`);
}
const faucet = config.demoFaucet && rail.mintUrl ? new Faucet(rail.mintUrl) : undefined;
if (faucet) console.log(`[giveswipe] demo: the test ecash faucet is on (${faucet.mintUrl})`);

const { server, ledger } = buildApp({ config, db, rail, resolve, verifyDomain, faucet });

// A crash can leave ecash at the mint that was signed for the pool but never
// stored, and proofs pending in a melt that was cut off. Ask the mint about both.
(async () => {
  const back = await rail.restoreFromSeed?.();
  if (back?.proofs) console.warn(`[giveswipe] restored ${back.sats} sats in ${back.proofs} proofs that were never stored`);
  const p = await rail.poolStatus?.();
  if (p) console.log(`[giveswipe] ecash pool at ${p.mint}: ${p.unspentSats} sats in ${p.proofs} proofs, ${p.pendingSats} pending`);
})().catch((e) => console.error("[giveswipe] could not check the ecash pool:", (e as Error).message));

// Open Lightning top-ups are checked here, one per tick and in turn, so a donor
// who pays and closes the app is still credited.
setInterval(() => {
  ledger.sweepTopups().catch((e) => console.error("[giveswipe] top-up check failed:", (e as Error).message));
}, config.topupSweepMs).unref();

setInterval(() => {
  ledger
    .settle()
    .then(({ payouts }) => {
      for (const p of payouts) console.log(`[giveswipe] payout ${p.status} ${p.charityName} ${p.cents}c ${p.sats} sats`);
    })
    .catch((e) => console.error("[giveswipe] settlement failed", e));
}, config.settleIntervalMs).unref();

server.listen(config.port, () => {
  console.log(`[giveswipe] listening on http://localhost:${config.port} (rail: ${rail.name}) at ${new Date(now()).toISOString()}`);
});

// Money may be in flight: a stray rejection is logged, it does not end the process.
process.on("unhandledRejection", (e) => console.error("[giveswipe] unhandled rejection", e));

// Stop when asked to (docker stop, a process manager): finish the requests in
// hand, close the database, and go. A payout that is mid-flight is parked as
// "unknown" by the check at the top of this file on the next start.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    console.log(`[giveswipe] ${signal}: shutting down`);
    server.close(() => {
      db.close();
      process.exit(0);
    });
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
