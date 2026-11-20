# GiveSwipe server

This service records micro-donations, runs the charity approval queue and the charity website, and sends Lightning payouts. It needs Node 24 or later, which runs TypeScript directly and includes SQLite. Its only dependency is `nostr-tools`, used for NWC.

```bash
cd server && npm install && ADMIN_TOKEN=dev-admin npm run dev
```

| URL | What |
| --- | --- |
| `/` | Charity landing page |
| `/apply` | Application form. The Lightning Address must resolve before the application is accepted. |
| `/status?id=…&token=…` | Applicant's private status link |
| `/admin` | Approval queue, approved, rejected and suspended lists, payouts, settlement, ledger health. Sign in with `ADMIN_TOKEN`. |

## How the money moves

1. **Top-up.** A donor adds $1, $5 or $10 by paying a Lightning invoice into the platform's pool wallet. Their balance is credited in cents. The sats amount is rounded up, so the pool always receives at least what it credits.
2. **Swipe.** Each right swipe debits 1–5¢ (`MAX_DONATION_CENTS`) and records a donation. This is only a ledger write, so it's free and instant. The app queues swipes and sends them in batches. Each swipe carries its own client-generated id, so a retried batch is never charged twice. A rolling 24-hour cap per donor (`DAILY_CAP_CENTS`) limits runaway swiping.
3. **Settle.** Every `SETTLE_INTERVAL_MS`, each approved charity whose unpaid total is at least `PAYOUT_MIN_CENTS` ($1 by default) gets **one** Lightning payment to its Lightning Address for the whole batch. The sats amount is rounded down, so a charity is never sent more than donors gave.

Failure handling on payouts:
- **Definite failure** (the rail is sure nothing was sent): the donations go back to the pending pool and are retried on the next run.
- **Ambiguous failure** (timeout, crash mid-send): the payout is parked as `unknown` and is **never** retried automatically. An admin checks the wallet and marks it *paid* or *failed* in `/admin`. A process restart moves any payout still marked `sending` to `unknown`.
- `/api/admin/stats` checks that paid top-ups = donor balances + donations. The admin page warns if they don't match.

## Rails

Set `GIVESWIPE_RAIL` to choose how money moves.

### `mock` (default)
Moves no money. You can mark top-up invoices paid with the app's "Simulate payment" button or `POST /api/dev/topups/:id/pay`. Lightning Addresses on `*.test` domains resolve without any network lookup.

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
This is for running your own `coinos-server` (the clone in `../backend`). It is not for Coinos v3.

| Env | |
| --- | --- |
| `COINOS_URL` | e.g. `http://localhost:3119` |
| `COINOS_TOKEN` | JWT of the platform's Coinos account (`POST /login`) |
| `COINOS_PIN` | that account's PIN, if it has one |

This adapter has not run against a live server either. Coinos returns HTTP 500 for every error. The adapter treats only known pre-send errors as definite failures; every other error sends the payout to admin review.

## Other env

`PORT` (8787), `DB_PATH` (giveswipe.db), `MIN_TOPUP_CENTS` (100), `MAX_TOPUP_CENTS` (5000). Set `TRUST_PROXY=1` behind a reverse proxy so rate limits use the real client IP.

## Tests

```bash
npm test
```

```bash
npm run typecheck
```
