import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { now, openDb } from "./db.ts";
import { makeResolver, normalizeLightningAddress, type Resolver } from "./lnaddress.ts";
import { makeRail } from "./rails.ts";

const config = loadConfig();
const db = openDb(config.dbPath);

// A payout left in "sending" means the process died mid-payment. We can't know
// whether it went out, so park it for an admin instead of retrying.
const stuck = db
  .prepare(`UPDATE payouts SET status = 'unknown', error = 'process restarted mid-payment' WHERE status = 'sending'`)
  .run().changes;
if (stuck) console.warn(`[giveswipe] ${stuck} payout(s) need review in /admin (status unknown)`);

const realResolver = makeResolver();
// On the mock rail, addresses at *.test resolve without touching the network.
const resolve: Resolver =
  config.rail === "mock"
    ? async (raw) => {
        const { address, domain } = normalizeLightningAddress(raw);
        if (!domain.endsWith(".test")) return realResolver(raw);
        return { address, callback: `https://${domain}/cb`, minSendableMsat: 1000, maxSendableMsat: 1e11 };
      }
    : realResolver;

const rail = makeRail(config, resolve);
const { server, ledger } = buildApp({ config, db, rail, resolve });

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
