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

// Proofs left pending by a melt that was interrupted: ask the mint how it ended.
rail
  .poolStatus?.()
  .then((p) => console.log(`[giveswipe] ecash pool at ${p.mint}: ${p.unspentSats} sats in ${p.proofs} proofs, ${p.pendingSats} pending`))
  .catch((e) => console.error("[giveswipe] could not check the ecash pool:", (e as Error).message));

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
