# GiveSwipe

Swipe right to give a few cents. GiveSwipe is an Expo app and a small Node server that turn a pool of Cashu ecash into nickel-sized donations to verified charities.

A 5 cent gift cannot survive card fees, and paying a Lightning invoice for every swipe is slow and the fees add up. GiveSwipe keeps a ledger on top of a pool of ecash instead. A donor tops up a small balance once, each right swipe is a ledger write that gives up to 5 cents, and each charity gets one batched payment when its unpaid total reaches a dollar. The pool is Cashu proofs in the server's own database, so there is no Lightning node to run: the mint issues the top-up invoices and pays the charities, and a donor who already holds ecash tops up by pasting a token.

**Try it:** [giveswipe.cartercole.net/app](https://giveswipe.cartercole.net/app) is the app in a browser, on a public Cashu test mint. Press "Try it with test ecash", then swipe. The sats are not real and the charities are made up. The site that charities see is at [giveswipe.cartercole.net](https://giveswipe.cartercole.net).

[![The GiveSwipe demo video: a phone showing a charity card, with the words Swipe right to give a nickel](docs/media/poster.jpg)](https://giveswipe.cartercole.net/media/giveswipe-demo.mp4)

The picture links to a 90 second demo with narration and subtitles. The file is in the repo too: [`server/public/media/giveswipe-demo.mp4`](server/public/media/giveswipe-demo.mp4).

<img src="docs/media/app-swipe.jpg" alt="The GiveSwipe app on an iPhone: a charity card with its verified domain, a balance of $1.89, and the pass and give buttons" width="270">

## How it works

For a donor:

1. Open the app. The server creates an anonymous account. There is no sign-up.
2. Add funds on the Giving tab. Paste a Cashu token, or pay a Lightning invoice for $1, $5 or $10.
3. Swipe. Right gives 5 cents to that charity, left passes. Swipes are queued on the phone and sent in batches. Each one carries its own id, so a retried batch is never charged twice.
4. The Giving tab shows the balance, the total given to each charity, and how much of it has been delivered.

For a charity:

1. Apply at `/apply` with a mission, a website and a Lightning Address. The address has to resolve before the application is accepted.
2. Prove control of the website's domain with a DNS TXT record, a file under `/.well-known`, or a meta tag on the home page. The status page shows what to publish and checks it.
3. An admin reviews the application at `/admin`. Approval is refused until the domain verifies. After that the charity's card appears in the app with its verified domain on it.
4. When the charity's unpaid total reaches $1, it gets one Lightning payment at its address for the whole batch. 1.5% of the batch, or 4 sats if that is more, is kept back to pay the mint's fees.

## Where Cashu comes in

Cashu is the primary rail: [`server/src/cashu-rail.ts`](server/src/cashu-rail.ts), built on `@cashu/cashu-ts`. The donation pool is ecash proofs from one mint, stored in SQLite in the `cashu_proofs` table.

| Flow | What happens | NUT | Code |
| --- | --- | --- | --- |
| Top up with ecash | The donor pastes a token. The pool swaps it at the mint for fresh proofs, so it cannot be spent twice, then credits the donor for what arrived. Tokens from any other mint are refused. | [NUT-00], [NUT-03] | `inspectEcash`, `receiveEcash`; `Ledger.redeemEcash` in `ledger.ts` |
| Top up with Lightning | The mint issues the invoice as a mint quote. Once it is paid, the pool mints proofs for it. A quote is minted once, even when polls overlap. | [NUT-04] | `createInvoice`, `isInvoicePaid`, `mintQuote` |
| Swipe | A ledger write. No ecash moves. | none | `Ledger.donate` in `ledger.ts` |
| Pay a charity | The server asks the charity's Lightning Address for an invoice for the exact amount (LNURL-pay), gets a melt quote from the mint, and melts pool proofs to pay it. | [NUT-05] | `payLightningAddress`; `fetchInvoice` in `lnaddress.ts` |
| Fees and change | An allowance is kept back from each batch to pay the mint's fees: 1.5%, or 4 sats if that is more. Proofs are picked to cover the amount, the fee reserve and the mint's input fees. Unused fee reserve comes back as change and goes into the pool. | [NUT-02], [NUT-08] | `payLightningAddress`, `settled`; `Ledger.feeAllowance` in `ledger.ts` |
| Interrupted payout | Proofs are marked pending before the melt. If the melt call fails, the pool asks the mint for the quote state and the proof states before it decides whether to retry. After a crash, it asks the mint about the proofs it left pending. | [NUT-05], [NUT-07] | `recover`, `poolStatus` |
| Lost answers | Every output the pool asks the mint to sign is derived from the pool's seed and a counter, and the counter is saved before the request goes out. If the mint signs and the answer never arrives, the pool asks for those outputs again and keeps the proofs that are unspent. It checks every counter it has used when the server starts. | [NUT-09], [NUT-13] | `restoreRanges`, `restoreFromSeed` |

Functions listed without a file are in `cashu-rail.ts`. Invoices on both sides are BOLT11 ([NUT-23]). The other rails (`mock`, `nwc`, `coinos`) sit behind the same interface in [`server/src/rails.ts`](server/src/rails.ts). [`server/README.md`](server/README.md) covers configuration, failures and restarts.

[NUT-00]: https://github.com/cashubtc/nuts/blob/main/00.md
[NUT-02]: https://github.com/cashubtc/nuts/blob/main/02.md
[NUT-03]: https://github.com/cashubtc/nuts/blob/main/03.md
[NUT-04]: https://github.com/cashubtc/nuts/blob/main/04.md
[NUT-05]: https://github.com/cashubtc/nuts/blob/main/05.md
[NUT-07]: https://github.com/cashubtc/nuts/blob/main/07.md
[NUT-08]: https://github.com/cashubtc/nuts/blob/main/08.md
[NUT-09]: https://github.com/cashubtc/nuts/blob/main/09.md
[NUT-13]: https://github.com/cashubtc/nuts/blob/main/13.md
[NUT-23]: https://github.com/cashubtc/nuts/blob/main/23.md

## How money moves

```mermaid
sequenceDiagram
    participant D as Donor wallet
    participant L as GiveSwipe ledger
    participant P as GiveSwipe ecash pool
    participant M as Cashu mint
    participant C as Charity Lightning Address

    Note over D,M: Top up with ecash
    D->>P: Cashu token
    P->>M: swap (NUT-03)
    M-->>P: fresh proofs
    P->>L: credit the donor in cents

    Note over D,M: Top up with Lightning
    P->>M: mint quote (NUT-04)
    M-->>P: invoice
    P-->>D: invoice, shown in the app
    D->>M: Lightning payment
    M-->>P: proofs, once the invoice is paid
    P->>L: credit the donor in cents

    Note over L,P: A swipe is a ledger write. No money moves.

    Note over L,C: Payout, once a charity has $1 unpaid
    L->>P: pay this charity one batch
    P->>C: LNURL-pay, ask for an invoice
    C-->>P: invoice for the exact amount
    P->>M: melt proofs (NUT-05)
    M->>C: one Lightning payment
    M-->>P: change (NUT-08)
    P->>L: payout sent, donations settled
```

## Run it locally

With Docker, one command starts a throwaway Cashu mint, the server and the web build of the app:

```bash
docker compose up --build
```

Then open:

- http://localhost:8787/app for the app. Press "Try it with test ecash", then swipe.
- http://localhost:8787 for the website charities see. At `/apply`, a website on a `.test` domain and a Lightning Address at one need no real DNS here.
- http://localhost:8787/admin for the admin page. The token is `demo-admin`.

No real money moves. The mint's Lightning backend is fake: its invoices pay themselves, and it stands in for the demo charities' wallets, so a payout is still a real melt at the mint. The demo pays a charity once it has 25 cents and settles every 20 seconds, so five right swipes on one card show as delivered within half a minute. If a port is taken, `GIVESWIPE_PORT=8899 MINT_PORT=3339 docker compose up --build` moves both.

To work on the code (Node 24 or later), start only the mint:

```bash
docker compose -f server/compose.mint.yml up -d
```

Then the server against it, in demo mode:

```bash
cd server && npm install && CASHU_MINT_URL=http://localhost:3338 ADMIN_TOKEN=dev-admin DEV_TEST_DOMAINS=1 DEMO_SEED=1 DEMO_FAUCET=1 PAYOUT_MIN_CENTS=25 SETTLE_INTERVAL_MS=20000 npm run dev
```

And the app, from the repo root:

```bash
npm install && npx expo start --web
```

`npx expo run:ios` builds the iPhone app. It talks to `http://localhost:8787` unless `EXPO_PUBLIC_API_URL` says otherwise. [`deploy/README.md`](deploy/README.md) covers running the same container as a public demo, which is how giveswipe.cartercole.net runs.

## Repository layout

- `app/`: the two screens, the swipe deck and the Giving tab (Expo Router).
- `components/`: `SwipeDeck` and the charity `Card`, which shows the verified domain.
- `lib/`: the API client and the queue that sends swipes in batches.
- `server/src/`: the ledger, the rails, the charity queue, domain verification, demo mode and a small HTTP layer. Start with `cashu-rail.ts` and `ledger.ts`.
- `server/public/`: the website. Landing, apply, status, admin, privacy and support pages.
- `server/test/`: the tests described below.
- `Dockerfile`, `compose.yml`: the whole thing in one container, next to a throwaway mint.
- `deploy/`: what the public demo runs on. See [`deploy/README.md`](deploy/README.md).
- `video/`: the scripts that film the running product and render the demo video. See [`video/README.md`](video/README.md).
- `docs/`: [`NOVEMBER.md`](docs/NOVEMBER.md), what was built this month; [`app-store.md`](docs/app-store.md), notes on shipping the iOS app; `hackathon/`, the submission text and launch posts; `media/`, the pictures on this page.

## Tests

The server needs Node 24 or later. From the repo root:

```bash
docker compose -f server/compose.mint.yml up -d
```

```bash
cd server && npm install && npm test
```

The first command starts a throwaway Nutshell 0.22.1 mint on port 3338 with a fake Lightning backend. With it running, `npm test` runs 89 tests from four files in `server/test/`:

- `platform.test.ts`: the approval queue, top-ups and the server's own check of open ones, the 5 cent ceiling, batched and idempotent swipes, the daily cap, batched settlement with the fee allowance, payout failures, domain verification by DNS, file and meta tag, Lightning Address checks, and cents-to-sats rounding.
- `nwc.test.ts`: the NWC rail against a fake wallet that uses real NIP-04 and NIP-44 encryption over an in-memory relay.
- `cashu.test.ts`: the cashu rail against the mint. A Lightning top-up is minted once. An ecash token is swapped into the pool and refused the second time. Garbage and tokens from another mint are refused. A payout is melted and the change comes back. A payout bigger than the pool fails without touching it. Five tests cover ecash the mint signed but the pool never got. A restart does not reuse a counter. A swap, a Lightning top-up and a payout each lose the mint's answer and are restored from the seed. Ecash that a crash left at the mint is found by the check that runs at start-up. Three tests cover two things asking the mint at once. A lost swap that a restore of everything reached first is still credited to the donor. A payout whose change can't be asked for is booked with no fee, not a guessed one. The pool's status leaves a payout in flight alone. Two more tests run the whole platform over HTTP. In one, a donor pays in ecash, swipes 30 times, and the mint pays the charity. In the other, a Lightning top-up is credited once the mint sees it paid.
- `demo.test.ts`: the demo's seeded charities and test ecash faucet, the spacing of quote checks, client IPs behind proxies, and static file serving. Its last two tests need the mint. One checks the wallet that stands in for a `.test` charity. The other runs the demo: faucet, top-up, swipes, and a payout that leaves the books balanced.

17 of the tests need the mint: all 15 in `cashu.test.ts` and the last 2 in `demo.test.ts`. Without the mint their suites are skipped and the runner says why (`no mint at http://localhost:3338`). The other 72 still run.

## What is real and what is not

- Real: the tests pass, and 17 of them run the top-up, swap, melt and restore code against a real Nutshell mint over its HTTP API.
- Not real: that mint's Lightning backend is fake. Invoices pay themselves and no money moves. GiveSwipe has not moved real sats on a production mint.
- The live demo runs on a test mint too: the public one at `testnut.cashu.space`, which runs cdk-mintd 0.18.1, a different mint implementation from the Nutshell the tests use. The whole flow passes there by hand and in the demo, but no automated test covers it. Its charities are fictional, on `.test` domains, and its ecash is worth nothing.
- A stock Nutshell mint lets one address make 60 requests a minute, 20 of them transactions. Swipes never touch the mint, top-up checks are paced to stay under that, and the faucet waits out a refusal. Under heavy use a single server would still run into it.
- Recovery is tested for one kind of failure: the mint did the work and the pool never stored the result, because the answer was lost or the process died. Not tested yet: a payout the mint is still paying when the call returns, a melt call that fails before the mint pays, and the re-check of proofs that a crash left pending.
- The NWC rail has only run against a fake wallet. The legacy coinos rail has never run against a live server.
- The pool is custodial. Donors trust the platform and the one mint it uses. A donor's balance is a number in GiveSwipe's database. It can be given away but not withdrawn.
- 1.5% of each batch, or 4 sats if that is more, is kept back from the payout to pay the mint's fees. What a payout doesn't use stays in the pool. The pool also carries any BTC/USD move between a top-up and its payout, and nothing is set aside for that.
- The app is not on the App Store. Shipping the iOS app has open App Review policy questions and a known launch crash on iOS 27. Both are in [`docs/app-store.md`](docs/app-store.md).

## Nut November

GiveSwipe is an entry in [Nut November](https://nutnovember.org), the Cashu hackathon that runs November 1 to 27, 2026. All of GiveSwipe was written this month. The only older content is the `create-expo-app` starter template, committed on 2025-11-27, and a 7-line Babel config from the same day. [`docs/NOVEMBER.md`](docs/NOVEMBER.md) lists what was built, by date and commit.

Built by Carter Cole, working with [Claude Code](https://claude.com/claude-code) as a coding agent.

## License

MIT. See [LICENSE](LICENSE). Contact: carter@cartercole.com.
