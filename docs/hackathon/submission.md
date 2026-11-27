# Nut November submission: GiveSwipe

Text for the Nut November submission form, ready to paste. The form is on CryptPad, linked from https://nutnovember.org/form. It has seven fields. They are below in the form's order, with the form's own labels, as it read on Nov 27, 2026.

Before you submit:

- Submissions close on Nov 27, 2026 at 23:59 UTC. The rules say commits after the deadline don't count, so push first.
- Field 6 has the contact email. Add an X handle or a Nostr npub there if you want to be reached that way.
- Above its Submit button the form asks whether to answer anonymously or under a name. Pick one.
- The hackathon site also lists a Value4Value track with its own sponsor. Nothing here is written for it.

## Form fields

```text
1. Name/pseudonym (optional): Carter Cole
2. Project name (required): GiveSwipe
3. Github repo (required): https://github.com/CarterCole/giveswipe
4. Demo, video, or website (optional): https://giveswipe.cartercole.net (live demo on a test mint; the app is at /app and the demo video is on the page)
5. Did your project exist before Nov. 1? The text in the next section.
6. Contact (required): carter@cartercole.com
7. Are you a first-time Cashu contributor? Yes
```

## Field 5: what existed before Nov 1

**Field 5** (911/1000)

```text
Yes, but only as an empty starter.

Before Nov 1 the repository held one commit: 2172335 (2025-11-27), the create-expo-app starter template, generated under the name giveswipe. It had no swipe screen, no server, no payments and no Cashu. A 7-line babel.config.js from the same day was first committed on Nov 20, 2026. The name and the idea are a year old. The code is not.

Everything else was written in November 2026. Nov 20 (b196275): the swipe app, the Node server, the micro-donation ledger and the charity approval queue. Nov 27 (c95fbe5 and later): Cashu ecash as the primary rail (swap top-ups, mint quotes, melt payouts, seeded outputs with restore), domain verification for charities, the demo mode, the web build, the website, the Docker setup, the live demo and most of the tests.

git log shows every commit with its date. docs/NOVEMBER.md in the repository lists the same history commit by commit.
```

The rest of this page is not asked for by the form. It is here for wherever else the project has to be described.

## One-line description

**One line** (119/120)

```text
Swipe right to give a few cents. Micro-donations to verified charities, pooled as Cashu ecash, paid out over Lightning.
```

## Description

GiveSwipe is a donation app for gifts too small for a card. Donors swipe right on a charity and give up to 5 cents each time. They top up by pasting a Cashu token or paying a Lightning invoice the mint issues. Either way the money becomes ecash proofs in a pool the server keeps in SQLite. A swipe is only a ledger write, so it is free and instant. When a charity's unpaid total reaches one dollar, a settlement job melts proofs from the pool and pays its Lightning Address in one payment.

Charities apply on the website. Each gives a Lightning Address that must resolve, then proves it controls its website's domain before an admin can approve it. The app shows the verified domain on its card.

The pool's outputs come from a seed, so ecash the mint signed but the server never received can be asked for again. 83 tests pass, 14 of them against a real Nutshell mint with a fake Lightning backend, and the live demo runs on the public test mint. It has not moved real sats, and the pool is custodial.

## How it uses Cashu

The server talks to one mint through @cashu/cashu-ts (^4.14). The donation pool is that mint's ecash, stored as proofs in a SQLite table. By NUT:

- NUT-00, tokens. A donor pastes a cashuA or cashuB token. The server reads its mint, unit and amount first, and refuses a token from another mint or in a unit other than sats.
- NUT-02, keysets and fees. The mint's input fees are counted when a token is swapped in and when the pool picks proofs for a payout. Proofs on a keyset the mint no longer lists are left out, and the wallet reloads the keysets when it meets a token on one it has not seen.
- NUT-03, swap. The token's proofs are swapped at the mint for fresh proofs that only the pool holds, so the donor can't spend the token again.
- NUT-04, mint. A Lightning top-up is a mint quote. The mint issues the invoice, and once it is paid the pool mints the proofs, once per quote. The server checks open quotes itself, in turn, so a donor who pays and closes the app is still credited.
- NUT-05, melt. A payout is one melt. The pool pays an invoice fetched from the charity's Lightning Address (LNURL-pay) for the whole batch of swipes.
- NUT-07, state check. If a melt is interrupted, the server checks the melt quote, then asks the mint for the state of the proofs it used and marks them spent or unspent to match.
- NUT-08, fee return. Fee reserve the payment didn't use comes back as change and goes back into the pool.
- NUT-13 and NUT-09, deterministic outputs and restore. Every output the pool asks the mint to sign comes from the pool's seed and a counter that is saved before the request. If the mint signs and the answer is lost, mid-swap, mid-mint or mid-melt, the pool asks for those counters again and keeps what is unspent. It also checks every counter it has used when it starts.

Mints: the tests run against Nutshell 0.22.1 with the FakeWallet Lightning backend (server/compose.mint.yml). The live demo runs on https://testnut.cashu.space, which is cdk-mintd. Neither moves real money. A stock Nutshell allows one address 60 requests a minute, so swipes never touch the mint and top-up checks are paced.

## Status and limits

- 83 tests pass. The 14 that need the mint are skipped when it isn't running.
- It has not moved real sats on a production mint. The demo's charities are made up.
- Recovery is tested for answers that were lost and for a crash before storing. A melt the mint is still paying when the call returns is not tested yet.
- The NWC rail has only run against a fake wallet. The legacy Coinos rail has not run against a live server.
- The pool is custodial. Donors trust the platform and the one mint it uses. A balance can be given away but not withdrawn.
- 1.5% of each payout (4 sats at least) is kept back to pay the mint's fees. The pool carries any BTC/USD move between a top-up and its payout.
- The iOS app has not shipped to the App Store. docs/app-store.md lists the open App Review questions and a known launch crash on iOS 27.

## Tools

Built with Claude Code as the coding agent, which the rules encourage. I worked with it on the code, the tests, the reviews, the demo video and the docs, this page included. I'm responsible for what ships.

Also used: Expo (React Native) for the app. Node 24 for the server, which runs TypeScript directly and has SQLite built in. @cashu/cashu-ts for Cashu. nostr-tools for the NWC rail. Nutshell in Docker as the test mint, and the public testnut for the live demo.

## Prize categories

The rules say every project is considered for every category and can win only one. One honest sentence on each:

- Overall: it is a whole loop on Cashu, from a donor's token to a charity's Lightning wallet, with charity onboarding, an admin page, a live demo and tests around it, but it has only ever run against test mints.
- Technical: the pool is a server-side ecash wallet that plans for the answer that never arrives: seeded outputs, counters saved first, restore by counter, and tests that cut the mint's answer off mid-swap, mid-mint and mid-melt.
- Wildcard: it borrows the swipe from dating apps to give away nickels, which is an odd thing to do with ecash, and it works because a swipe is only a ledger write over a pool of ecash, so five cents never has to move on its own.
- Design: no sign-up, one tap to get test ecash, two actions after that (paste a token, swipe), and a Giving tab that shows in plain numbers what was given and what has been delivered.
- First-time contributor: this is my first project built on Cashu.
