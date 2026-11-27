# GiveSwipe server

This service records micro-donations, runs the charity approval queue and the charity website, takes top-ups into a pool of Cashu ecash, and sends each charity one batched Lightning payout. It needs Node 24 or later, which runs TypeScript directly and includes SQLite. It has two dependencies: `@cashu/cashu-ts` for the cashu rail and `nostr-tools` for NWC.

```bash
cd server && npm install && ADMIN_TOKEN=dev-admin npm run dev
```

With no other settings this starts the `mock` rail on port 8787, which moves no money. [Rails](#rails) shows how to run on ecash against a local mint.

| URL | What |
| --- | --- |
| `/` | Landing page |
| `/apply` | Application form. The Lightning Address must resolve before the application is accepted. |
| `/status?id=…&token=…` | Applicant's private status link. It shows how to verify the domain and has a button to check it. |
| `/admin` | Approval queue, approved, rejected and suspended lists, payouts, settlement, ledger health and the ecash pool. Sign in with `ADMIN_TOKEN`. |
| `/privacy` | Privacy policy |
| `/support` | Support page |
| `/app` | The web build of the app, when one has been copied to `public/app`. The `Dockerfile` at the repo root does that. |

The app and these pages use a JSON API under `/api`. Donor routes take the donor's token as a bearer token. Admin routes take `ADMIN_TOKEN` the same way.

| Route | What |
| --- | --- |
| `GET /api/health`, `GET /api/config` | Rail name, limits, the payout fee allowance and categories. `ecash` in the config is `{ "mint": … }` when donors can top up with ecash, and `null` otherwise. `demo` is set on a demo server. |
| `GET /api/charities` | Approved charities as the app shows them, each with its `verifiedDomain`. |
| `POST /api/charities/apply` | Apply. Returns the status token and what to publish to verify the domain. |
| `GET /api/charities/applications/:id?token=…` | An application's status. |
| `POST /api/charities/applications/:id/verify-domain` | Run the domain check now. Body: `{ "token": … }`, the status token. |
| `POST /api/users` | Create an anonymous donor. Returns its token, once. |
| `GET /api/me` | Balance, totals and what is left of today's cap. |
| `POST /api/topups`, `GET /api/topups/:id` | Lightning top-up: create the invoice, then poll until it is paid. A donor can create 20 an hour and have 3 unpaid ones open at once. |
| `POST /api/topups/ecash` | Ecash top-up. Body: `{ "token": "cashuB…" }`. Cashu rail only. |
| `POST /api/donations`, `GET /api/donations` | Record a batch of swipes, up to 200. Read the donor's totals per charity. |
| `GET /api/admin/charities?status=…`, `POST /api/admin/charities/:id/review` | The queue, and a decision: `approve`, `reject` or `suspend`. |
| `POST /api/admin/charities/:id/verify-domain` | Re-check a charity's domain. |
| `GET /api/admin/payouts`, `POST /api/admin/payouts/:id/resolve` | The payout list. Mark an `unknown` payout `sent` or `failed`. |
| `POST /api/admin/settle` | Run settlement now. |
| `POST /api/admin/pool/restore` | Cashu rail only. Ask the mint again for ecash it signed for the pool that was never stored. Returns the sats and the number of proofs added. |
| `GET /api/admin/stats` | Charity counts, ledger totals, the balance check, the ecash pool and whether it covers what is owed. |
| `GET /api/admin/whoami` | The address the server takes the caller to have. Use it to set `TRUST_PROXY` correctly. |
| `POST /api/demo/faucet` | Demo servers only (`DEMO_FAUCET=1`). Hands the donor a token of test ecash to paste. |
| `POST /api/dev/topups/:id/pay` | Mock rail only. Mark a top-up invoice paid. |

## How the money moves

1. **Top-up.** A donor adds funds in one of two ways. Either way the balance is credited in cents.
   - **Ecash** (cashu rail). The donor pastes a Cashu token from the pool's mint. The server swaps it at the mint for fresh proofs, so it can't be spent twice, and credits what arrived, rounded down to the cent.
   - **Lightning.** The donor adds $1, $5 or $10 by paying a Lightning invoice into the platform's pool. The sats amount is rounded up, so the pool always receives at least what it credits. The app polls until the invoice is paid. The server checks open top-ups by itself too, so a donor who pays and closes the app is still credited.
2. **Swipe.** Each right swipe debits 1–5¢ (`MAX_DONATION_CENTS`) and records a donation. This is only a ledger write, so it's free and instant. The app queues swipes and sends them in batches. Each swipe carries its own client-generated id, so a retried batch is never charged twice. A rolling 24-hour cap per donor (`DAILY_CAP_CENTS`) limits runaway swiping.
3. **Settle.** Every `SETTLE_INTERVAL_MS`, each approved charity whose unpaid total is at least `PAYOUT_MIN_CENTS` ($1 by default) gets **one** Lightning payment to its Lightning Address for the whole batch. The batch is turned into sats, rounded down, and a fee allowance is kept back from it: `PAYOUT_FEE_BPS` of the batch (1.5% by default) or `PAYOUT_FEE_MIN_SATS` (4), whichever is more. The charity is sent the rest, so it is never sent more than donors gave.

Failure handling on payouts:
- **Definite failure** (the rail is sure nothing was sent): the donations go back to the pending pool and are retried on the next run.
- **Ambiguous failure** (timeout, crash mid-send): the payout is parked as `unknown` and is **never** retried automatically. An admin checks the wallet and marks it *paid* or *failed* in `/admin`. Only an `unknown` payout can be marked by hand; one that is still `sending` can't. A process restart moves any payout still marked `sending` to `unknown`.
- `/api/admin/stats` checks that paid top-ups = donor balances + donations. The admin page warns if they don't match. On the cashu rail it also compares the pool with what donor balances and unpaid donations come to at today's price, and the admin page warns when the pool is short.

The fee allowance pays the fees on the payout. On the cashu rail those are the mint's Lightning fee reserve and its input fees. The pool holds only what donors put in, so the fees have to come out of the batch. What a payout doesn't use stays in the pool. There is no other fee. The pool carries any change in the BTC/USD rate between a top-up and the payout it funds. Rounding always favors the pool, by less than one sat or one cent each time.

## Charities and domain verification

A charity is listed after two checks and an admin's approval.

1. **Lightning Address.** Applying resolves the address (LNURL-pay). It has to answer over https with a pay request and usable limits, and the callback it names has to be an https URL on a public host. It is resolved again at approval, and the wallet's minimum and maximum are saved. A payout outside them is not attempted.
2. **Domain.** Applying issues a token. The charity proves it controls its website's domain (the host, without a leading `www.`) in any one of three ways:
   - a DNS TXT record `giveswipe-verification=<token>` on the domain or on `_giveswipe.<domain>`
   - a file at `https://<domain>/.well-known/giveswipe-verification.txt` containing `giveswipe-verification=<token>`
   - a `<meta name="giveswipe-verification" content="<token>">` tag on the website's home page. Only the home page counts, whatever path the application gave.

The check runs when the applicant presses "Check now" on the status page, when an admin presses "Re-check domain", and again at approval. Approval is refused with a 409 until it passes. A check that fails clears an earlier pass. A domain that already belongs to an approved charity can't be applied for again. The app shows the verified domain on the charity's card.

The server fetches charity websites, so the HTTP checks are strict. They use https only, follow at most three redirects and only to the domain itself or its `www.` host, refuse hosts that resolve to private or loopback addresses, and read at most 512 KB. Websites on IP addresses or internal names are refused at apply time.

## Rails

Set `GIVESWIPE_RAIL` to choose how money moves: `cashu`, `mock`, `nwc` or `coinos`. If it is unset, the rail is `cashu` when `CASHU_MINT_URL` is set and `mock` when it isn't.

### `cashu`: Cashu ecash (primary)

The pool wallet is a set of ecash proofs from one mint, kept in this server's SQLite database. The mint does the Lightning work: it issues the invoices donors pay and pays the invoices charities hand out. The server needs the mint's URL and nothing else, no Lightning node and no wallet account. The code is `src/cashu-rail.ts`.

| Env | |
| --- | --- |
| `CASHU_MINT_URL` | The mint, as an http or https URL. Setting it is enough to select this rail. |
| `ADMIN_TOKEN` | Required. The server won't start on any rail but `mock` without it. |
| `PRICE_URL` | BTC/USD source, default `https://mempool.space/api/v1/prices`. Any URL that answers `{"USD": n}`, `{"data": {"amount": n}}`, `{"rate": n}` or a bare number works. The rate is cached for a minute. |
| `DEV_TEST_DOMAINS` | Development only. Set it to `1` and Lightning Addresses and websites on `*.test` pass their checks with no network lookup, as they always do on the `mock` rail. See [Demo mode](#demo-mode). |

To try it, start the throwaway mint in `compose.mint.yml`, then the server. Run both commands from `server/`. The mint is Nutshell 0.22.1 with a FakeWallet Lightning backend: invoices pay themselves and no money moves. It charges input fees, so fee handling is exercised. Its rate limit is turned off, because the test suite needs more than a stock mint allows.

```bash
docker compose -f compose.mint.yml up -d
```

```bash
CASHU_MINT_URL=http://localhost:3338 DEV_TEST_DOMAINS=1 ADMIN_TOKEN=dev-admin npm run dev
```

A `*.test` charity has no wallet behind its Lightning Address. With `DEV_TEST_DOMAINS=1` on this rail the mint stands in for it: the payout invoice is a mint quote from the same mint, so the payout is a real melt that the mint settles against its own quote. No payment leaves the mint. The stand-in never claims that quote, so the sats stop there. On a real mint that would throw real sats away, so leave the switch off outside development.

- **The pool.** `cashu_proofs` has one row per proof: its secret, keyset id, amount in sats, the mint's signature, the DLEQ proof if the mint sent one, a `source` (`ecash`, `mint:<quote>`, `change:<quote>` or `restored`) and a `state`. `unspent` proofs are the pool's to spend. `pending` proofs have been handed to the mint in a melt that has not finished. `spent` proofs are gone, and their rows are kept as a record. `cashu_mint_quotes` lists the mint quotes already turned into proofs, so a quote is never minted twice. `cashu_wallet` holds the pool's seed, and `cashu_counters` holds how far the pool has counted for each keyset. Every output the pool asks the mint to sign is derived from the seed and a counter (NUT-13), and the counter is saved before the request goes out, so a restart never reuses one. These rows are the money: anyone who can read the database file can spend the pool, and losing the file loses the pool.
- **Ecash top-ups.** The donor sends a `cashuA…` or `cashuB…` token. The server refuses it without contacting the mint if it isn't a Cashu token, comes from another mint, isn't in sats, is empty, or was redeemed here before. It values the token at the current rate and refuses one worth less than a single swipe (`MAX_DONATION_CENTS`) or more than `MAX_TOPUP_CENTS`. Then it swaps the token at the mint for fresh proofs (NUT-03), stores them, and credits the donor for the sats that arrived after the mint's fee. A donor gets 30 attempts an hour.
- **Lightning top-ups.** Creating a top-up asks the mint for a mint quote (NUT-04) and returns its invoice. The app polls the top-up. The server also checks open top-ups by itself: one every `TOPUP_SWEEP_MS` (7.5 seconds by default, which is the sweep's 8 checks a minute), the one that has waited longest first, for two hours after the invoice was made. On the first check after the mint reports the quote paid, the server mints proofs for it, stores them and credits the donor. Overlapping checks share one call to the mint. Every check reaches the mint from this one server, and a stock Nutshell mint allows one address 60 requests a minute. So the server asks the mint about a quote at growing gaps, up to 6 seconds, and about all quotes together at most 24 times a minute. 8 of those 24 are kept for the server's own checks, so one app polling hard can't use them all. A poll that comes sooner is answered "not paid yet" without asking the mint.
- **Payouts.** The server asks the charity's Lightning Address for an invoice for the exact amount and refuses one for any other amount. It gets a melt quote from the mint (NUT-05) and checks that it quotes the same amount. It picks unspent proofs that cover the amount, the quote's fee reserve and the mint's input fees, marks them `pending` under that quote, and melts them. When the mint reports the invoice paid, the proofs become `spent`, the change for unused fee reserve (NUT-08) is stored as new proofs, and the payout records the fee that was actually paid.
- **Failures.** These count as definite, and the payout is retried on the next run: the address lookup, the invoice or the melt quote fails; the invoice or the quote is for a different amount; the pool is too small; or the melt call fails and the mint then says the quote is unpaid and every picked proof is still unspent (NUT-07), in which case the proofs go back to `unspent`. If the melt call fails but the mint says the quote is paid, the payout counts as sent, and the server asks the mint for that melt's change again (NUT-09). Anything else is ambiguous: the mint is still paying, or the server can't establish what happened. The payout is held for an admin and the proofs stay `pending`, so they can't be picked again.
- **Lost answers.** A swap, a mint or a melt can fail after the mint has signed: the connection drops and the answer never arrives. The outputs came from the seed, so the server asks the mint for them again (NUT-09) and keeps the proofs that are unspent and not already stored. A swap restored this way still credits the donor, once. A Lightning top-up restored this way still lands in the pool.
- **Restarts.** At startup the server asks the mint again about every counter the pool has used (NUT-09) and stores any unspent proof it doesn't already have. That picks up ecash a crash left at the mint: signed for the pool, never stored. `POST /api/admin/pool/restore` runs the same check on request. Then, at startup and each time the admin page loads its stats, the server asks the mint about every `pending` proof (NUT-07) and marks it `spent` or `unspent`. That settles the pool's side of a melt that was interrupted. If any of those proofs turn out spent, the restore runs again to pick up the melt's change. The payout itself stays `unknown` until an admin marks it paid or failed.
- **One gap.** If the server dies between swapping an ecash token and recording the top-up, the proofs reach the pool, at the next start if not before, but the donor has no credit. The token is spent, so sending it again is refused. Nothing repairs that automatically. A Lightning top-up does not have this gap: if its proofs were issued and never stored, the next start restores them and the next check of that top-up credits the donor.
- **Keysets.** Only proofs on keysets the mint still lists are picked for a payout. After a mint is reset, or the database is pointed at another mint, the old proofs stay in the table and are left alone, and a payout that can't pick its proofs fails as definite. A token on a keyset the wallet has not seen (the mint rotated its keys) makes the wallet load the mint's keysets again before the swap.
- **A busy mint.** A request the mint refuses with 429 did nothing, so the server sends it again a few times for an invoice, a swap and the faucet. If the mint stays busy, the donor is told so. A 429 while checking a quote counts as "not paid yet". Nutshell also limits requests per URL, 20 a minute, and every request restarts that minute, so a quote that stays unpaid rests for a little over a minute after every 15 checks.
- **Admin page.** `/admin` shows the pool as its own figure: unspent sats and the number of proofs. It warns when the mint can't be reached, when ecash is still pending in a melt, and when the pool holds less than donor balances and unpaid donations come to at today's price. The numbers are the `pool` field of `GET /api/admin/stats`. On the Payouts tab, "Restore pool from seed" calls `POST /api/admin/pool/restore`.

The rail uses one mint and sat-denominated ecash only. The cashu rail's tests run against the Nutshell mint above. The public demo runs it against cdk-mintd 0.18.1 on `testnut.cashu.space`, another mint implementation, where the whole flow passes by hand. It has **not yet run against a production mint with a real Lightning backend**.

### `mock` (default when no mint is set)
Moves no money. You can mark top-up invoices paid with the app's "Simulate payment" button or `POST /api/dev/topups/:id/pay`. Lightning Addresses and websites on `*.test` domains pass their checks without any network lookup.

### `nwc`: any Nostr Wallet Connect wallet (Coinos v3, Alby Hub, LNbits, ...)
Coinos v3 is a self-custody wallet with no account API, so the platform connects to its pool wallet over [NIP-47](https://github.com/nostr-protocol/nips/blob/master/47.md):

| Env | |
| --- | --- |
| `NWC_URL` | the pool wallet's `nostr+walletconnect://...` connection string. It contains a spending key, so keep it in the environment or a secret store, never in git. |
| `PRICE_URL` | BTC/USD source, default `https://mempool.space/api/v1/prices`. Coinbase's spot URL also works. |
| `ADMIN_TOKEN` | required |

The connection needs `make_invoice`, `lookup_invoice` and `pay_invoice`. In the wallet, give it a **budget**, such as a daily spending cap a little above expected payouts, so a leaked `NWC_URL` can't drain the pool.

- **Top-ups:** `make_invoice`, then `lookup_invoice` by payment hash.
- **Payouts:** the server resolves the charity's Lightning Address, requests an invoice for the exact amount from the charity's LNURL-pay callback, and **refuses it if the bolt11 amount differs**. It then calls `pay_invoice`.
- **Encryption:** NIP-44 is used if the wallet's info event advertises `nip44_v2`, otherwise NIP-04.
- **Failures:** wallet refusals that happen before paying (`INSUFFICIENT_BALANCE`, `QUOTA_EXCEEDED`, `RESTRICTED`, `UNAUTHORIZED`, ...) count as definite. For anything else (a timeout, `PAYMENT_FAILED`, `INTERNAL`), the server asks the wallet with `lookup_invoice`:
  - `settled`: paid
  - `failed` or `expired`, or `NOT_FOUND` after a wallet-reported error: retried on the next run
  - anything else: held for admin review

The NWC code is tested against a fake wallet that uses real NIP-04/NIP-44 encryption and real signed events, linked through an in-memory relay. It has **not yet run against a live relay or wallet**. Try it with a small budget first.

### `coinos`: legacy custodial Coinos server
This is for running your own [`coinos-server`](https://github.com/coinos/coinos-server). It is not for Coinos v3. During development a clone of it sat in `../backend`. That folder is gitignored and is not part of this repository.

| Env | |
| --- | --- |
| `COINOS_URL` | e.g. `http://localhost:3119` |
| `COINOS_TOKEN` | JWT of the platform's Coinos account (`POST /login`) |
| `COINOS_PIN` | that account's PIN, if it has one |

This adapter has not run against a live server either. Coinos returns HTTP 500 for every error. The adapter treats only known pre-send errors as definite failures; every other error sends the payout to admin review.

## Demo mode

Three switches let a fresh checkout show the whole money flow with no real charities and no real sats. All of them are off by default. The code is `src/demo.ts`.

| Env | |
| --- | --- |
| `DEV_TEST_DOMAINS` | Set to `1`: Lightning Addresses and websites on `*.test` pass their checks with no network lookup. On the cashu rail the mint also stands in for those charities' wallets, so their payouts are real melts. Always on for the `mock` rail. |
| `DEMO_SEED` | Set to `1`: an empty database gets eight fictional charities on `.test` domains, already approved and verified. It does nothing once any charity exists. |
| `DEMO_FAUCET` | Set to `1`, cashu rail only: `POST /api/demo/faucet` mints a token of test ecash for a donor to paste into the app. It only works on a mint whose invoices pay themselves. On any other mint the request gives up after 15 seconds with a 503. A donor gets 6 tokens an hour and the server hands out 300 an hour in all. |
| `DEMO_FAUCET_CENTS` | What one faucet token is worth. Default 200. |

When `DEMO_SEED` or the faucet is on, `GET /api/config` says so in `demo`, and the app shows a notice that the sats are not real and the charities are made up. The `compose.yml` at the repo root turns all three switches on next to a throwaway mint.

## Other env

| Env | Default | |
| --- | --- | --- |
| `PORT` | 8787 | |
| `DB_PATH` | `giveswipe.db` | The SQLite file. On the cashu rail it holds the pool. |
| `MAX_DONATION_CENTS` | 5 | Ceiling on one swipe. |
| `DAILY_CAP_CENTS` | 500 | Rolling 24-hour ceiling per donor. |
| `PAYOUT_MIN_CENTS` | 100 | A charity is paid once its unpaid total reaches this. |
| `PAYOUT_FEE_BPS` | 150 | Kept back from each payout to pay its fees, in basis points of the batch. 150 is 1.5%. The mint wants its whole fee reserve at melt time, so unless the pool holds other money this has to cover it: 150 suits Nutshell's default 1% reserve, and `deploy/compose.live.yml` uses 250 for cdk-mintd's 2%. |
| `PAYOUT_FEE_MIN_SATS` | 4 | The least that is kept back from a payout, in sats. |
| `TOPUP_SWEEP_MS` | 7500 | How often the server checks one open Lightning top-up by itself: 7.5 seconds, its 8 checks a minute. |
| `MIN_TOPUP_CENTS`, `MAX_TOPUP_CENTS` | 100, 5000 | Bounds on a Lightning top-up. The upper bound also applies to ecash. |
| `SETTLE_INTERVAL_MS` | 600000 | How often settlement runs: ten minutes. |
| `APPLY_LIMIT_PER_HOUR` | 5 | Charity applications per IP per hour. |
| `SIGNUP_LIMIT_PER_HOUR` | 20 | New donor accounts per IP per hour. Raise it where many visitors share one address. |
| `TRUST_PROXY` | unset | How many reverse proxies sit in front of the server, so rate limits use the real client IP. Leave it unset when clients connect directly. |

## Tests

```bash
npm test
```

```bash
npm run typecheck
```

`npm test` runs 89 tests from four files:

- `test/platform.test.ts`, on the mock rail: the approval queue, the ledger, payout failures, domain verification, the Lightning Address resolver and cents-to-sats rounding.
- `test/nwc.test.ts`: the NWC rail against a fake wallet over an in-memory relay.
- `test/cashu.test.ts`: the cashu rail, restoring ecash after a lost answer or a crash, and the whole platform on the rail, all against a real mint.
- `test/demo.test.ts`: demo seeding, the faucet endpoint, the spacing of quote checks, client IPs behind proxies and static file serving. Its last suite runs demo mode against a real mint: faucet, top-up, swipes and a payout.

17 of the tests need the mint from `compose.mint.yml` on port 3338: all 15 in `cashu.test.ts` and the last 2 in `demo.test.ts`. If no mint answers there, their suites are skipped, the runner prints `no mint at http://localhost:3338`, and the other 72 still run. `CASHU_TEST_MINT_URL` points them at a different mint. It has to be one whose invoices pay themselves, like the FakeWallet mint, because the tests wait for their own invoices to be paid.

`compose.mint.yml` turns the mint's rate limit off. A stock Nutshell mint allows one address 60 requests a minute, and the suite plays donors, charities and the pool at once. Against a stock mint the mint-backed tests can fail with `429 Too Many Requests`.

`npm run typecheck` uses the TypeScript installed at the repo root, so run `npm install` there first.
