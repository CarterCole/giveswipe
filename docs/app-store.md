# Shipping GiveSwipe to the App Store

## Before anything else: App Review policy

The App Review Guidelines say an app that collects money for charities in the app must meet one of these:

- **3.2.1(vi):** every nonprofit listed has gone through Apple's nonprofit approval, and the fundraising offers **Apple Pay**.
- **3.2.2(iv):** otherwise, the app must be free and "may only collect funds outside of the app, such as via Safari or SMS."

GiveSwipe today takes Lightning top-ups inside the app and lists charities that applied on our own site. That meets neither rule, so expect a rejection under 3.2.2(iv) until one of these is done:

1. **Top up outside the app.** The app links to a web page (in Safari, not an in-app browser) where the donor pays. Swiping then only spends a balance that already exists. This is the smallest change and matches 3.2.2(iv).
2. **Apple's nonprofit route.** Require every listed charity to be approved through Apple's nonprofit approval process and add Apple Pay top-ups. This lets the money stay in the app, but Lightning-only charities couldn't be listed.

Also relevant:

- **3.1.5(i):** apps that hold a virtual currency balance must come from a developer **enrolled as an organization**, not an individual. Enroll the Apple Developer account as a company (needs a D-U-N-S number).
- **5.1.1(v):** apps that create accounts must offer account deletion in the app. GiveSwipe makes an anonymous account automatically; adding "Delete my data" on the Giving tab avoids the argument. That needs a server endpoint and a rule for any leftover balance.
- Running a pooled donor balance may need money-transmission licensing. That's a question for a lawyer, not App Review.

## Known build issue: iOS 27 launch crash

Built with Xcode 27 (iOS 27 SDK), the app crashes on launch on iOS 27. UIKit stops apps that haven't adopted the UIScene lifecycle (`_UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption`), and Expo SDK 54's generated app delegate doesn't adopt it. The same build runs normally on iOS 26.5. Fix it by upgrading to a newer Expo SDK (58 is current) before submitting, and test the store build on an iOS 27 device or simulator.

## One-time setup

1. Apple Developer Program, enrolled as an organization ($99/yr).
2. In App Store Connect, create the app with bundle ID `com.cartertech.giveswipe`, primary language English (U.S.), SKU `giveswipe`.
3. Install the EAS CLI and link the project:

   ```bash
   npm install -g eas-cli
   ```

   ```bash
   eas login
   ```

   ```bash
   eas init
   ```

   `eas init` writes the project ID into `app.json`; commit that change.
4. Deploy the server (`server/`) at an https URL with the `cashu` rail: `CASHU_MINT_URL` set to the mint that holds the pool, and `ADMIN_TOKEN` (see `server/README.md`; [`deploy/README.md`](../deploy/README.md) has a container for it). Then give the build that URL:

   ```bash
   eas env:create --name EXPO_PUBLIC_API_URL --value https://YOUR-SERVER --environment production --visibility plaintext
   ```

   A production or preview build stops with an error if this isn't an https URL (`app.config.js`).

## Each release

```bash
eas build --platform ios --profile production
```

```bash
eas submit --platform ios --latest
```

The build number increases on its own (`autoIncrement`, stored on EAS). Raise `version` in `app.json` for each new store version.

## App Store Connect listing

| Field | Value |
| --- | --- |
| Name | GiveSwipe |
| Subtitle | Swipe right to give a few cents |
| Category | Lifestyle |
| Age rating | 4+ (no objectionable content) |
| Price | Free |
| Privacy Policy URL | `https://YOUR-SERVER/privacy` |
| Support URL | `https://YOUR-SERVER/support` |
| Encryption | Already answered in the build (`ITSAppUsesNonExemptEncryption = NO`) |

Screenshots: 6.9" iPhone (1320 × 2868) are required. The app is iPhone-only (`supportsTablet: false`), so iPad screenshots aren't needed.

### App Privacy answers

Based on what `server/src/db.ts` stores:

- **Data used to track you:** none.
- **Data linked to you:** none. The donor account is anonymous, with no name, email or device ID.
- **Data not linked to you:** Purchases (top-up history), Other Usage Data (donations per charity), used for App Functionality.

Check these again if analytics, crash reporting or sign-in are added.

### Notes for App Review

App Review needs a way to see swiping work without paying real bitcoin. Options: a review build against a server on the `mock` rail (it shows "Simulate payment (dev)"), or pre-fund a balance and explain it in the review notes. Explain in the notes how donations reach charities and which policy route above the app follows.
