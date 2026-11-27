# Builds docs/hackathon/tweets.md with a character count beside every X post.
#   python3 docs/hackathon/build-posts.py <number of tests> docs/hackathon/tweets.md
# X counts any link as 23 characters; the limit used here is 270 of 280.
import re, sys, pathlib

SITE = "https://giveswipe.cartercole.net"
REPO = "https://github.com/CarterCole/giveswipe"

thread = [
f"""A 5 cent donation can't survive card fees. So I built GiveSwipe for #NutNovember: swipe right on a charity, give it a nickel.

Top up once with Cashu ecash. A swipe is a ledger entry. Each charity gets one batched payment.

Try it on a test mint: {SITE}""",
"""Why ecash? A card fee is bigger than a 5 cent gift. A Lightning invoice per swipe is slow and fee-heavy.

With ecash, topping up is pasting a token and the pool is proofs in a SQLite table. No Lightning node to run: the mint pays. Money moves twice: in and out.""",
"""The money path:

In: paste a Cashu token. The server swaps it at the mint (NUT-03), so it can't be spent twice.

Swipe: a row in a ledger. No payment.

Out: one melt (NUT-05) pays the charity's Lightning Address for the whole batch. Change comes back (NUT-08).""",
"""The part that worried me: the mint signs, the connection drops, the ecash is gone.

So the pool derives every output from a seed (NUT-13) and saves the counter first. If an answer is lost mid-swap, mid-mint or mid-melt, it asks again (NUT-09). Tests cut the answer off.""",
"""Charities apply with a Lightning Address that has to resolve. Then they prove they control their website's domain: a DNS TXT record, a file under /.well-known, or a meta tag on the home page. No verified domain, no approval. Their card in the app shows the domain.""",
"""Status, in a nutshell: it has never moved real sats, and the demo charities are made up. It runs on test mints: Nutshell in the tests, cdk-mintd on the public testnut. {TESTS} tests, 17 against a real mint. The pool is custodial: you trust the platform and its mint.""",
f"""Built this month with Claude Code as my coding agent. Only the Expo starter template is older. It's my first Cashu project.

Code, tests and a one-command Docker demo, MIT licensed:
{REPO}

It stands on cashu-ts, Nutshell and CDK. Thanks, @CashuBTC.""",
]

standalone = f"""A 5 cent gift can't survive card fees, so GiveSwipe runs on Cashu ecash: paste a token, swipe right to give a charity a nickel, and each charity gets one batched payment.

Live on a test mint, no real sats:
{SITE}
{REPO}
#NutNovember"""

build_logs = [
"""Build log: GiveSwipe's pool is now seeded. Every output it asks the mint to sign comes from a seed and a counter (NUT-13), saved before the request. A swap, mint or melt whose answer is lost gets restored by counter (NUT-09) instead of losing the ecash.

#NutNovember""",
"""Build log: the same server runs against two mint implementations. The tests use Nutshell 0.22.1 in Docker; the live demo uses cdk-mintd at the public testnut. A stock Nutshell allows one address 60 requests a minute, so swipes never touch the mint.

#NutNovember""",
]

nostr = f"""I built GiveSwipe for Nut November. You swipe right on a charity and give it 5 cents.

A 5 cent gift can't survive card fees, and paying a Lightning invoice for every swipe is slow and fee-heavy. So GiveSwipe keeps a ledger on top of a pool of Cashu ecash and only moves money in batches.

How the money moves:

In. You paste a Cashu token. The server swaps it at the mint for fresh proofs (NUT-03), so it can't be spent twice. You can also pay a Lightning invoice: the mint issues it (NUT-04) and the pool mints proofs once it's paid.

Swipe. One row in a ledger. Free and instant, because no payment happens.

Out. When a charity is owed enough, the pool melts proofs (NUT-05) to pay an invoice from its Lightning Address. One payment for the whole batch. A small part of it (1.5%) is kept back to pay the mint's fees, and unused fee reserve comes back as change (NUT-08).

The pool can't lose ecash to a dropped connection. Every output it asks the mint to sign comes from a seed and a counter (NUT-13), and the counter is saved first. If the mint signs and the answer never arrives, mid-swap, mid-mint or mid-melt, the pool asks again by counter (NUT-09). The tests cut the answer off on purpose.

Charities apply on the website with a Lightning Address that has to resolve. Then they prove they control their website's domain with a DNS TXT record, a file under /.well-known, or a meta tag on the home page. An admin can't approve a charity until its domain verifies, and the app shows the verified domain on the charity's card.

Honest status: it has never moved real sats, and the charities in the demo are made up. It runs on test mints: Nutshell in the tests and cdk-mintd on the public testnut. {{TESTS}} tests pass, 17 of them against a real mint. The pool is custodial, so donors trust the platform and the one mint it uses. Getting the iOS app through App Review is an open question.

Only the Expo starter template is older than this month. Everything else was written in November, working with Claude Code as my coding agent. It's my first Cashu project. MIT licensed.

Try it (test mint): {SITE}
Code: {REPO}

#NutNovember"""

alt = """A narrated screen recording of GiveSwipe, about 90 seconds. It opens on a phone showing a charity card for a made-up animal rescue; the card is dragged right, a green GIVE 5 cents stamp appears and the balance drops by a nickel. Two graphics follow: a 5 cent gift beside a card fee of about 30 cents, and a grid of a thousand Lightning payments for a thousand swipes. Then the app's Giving tab: a Cashu token lands in a box, Add ecash is pressed, and a line confirms the sats added. A Lightning invoice issued by the mint is shown being paid. Several cards are swiped while ledger rows appear beside the phone. A browser shows the page where a charity verifies its domain by DNS record, file or meta tag, then the admin page where Run settlement sends one payout. The Giving tab lists what was delivered. It ends on the GitHub address and giveswipe.cartercole.net. A label says throughout: demo, test mint, fictional charities."""

OVER = []
def count(text):
    return len(re.sub(r"https?://\S+", "x" * 23, text))

def block(label, text, limit=270):
    n = count(text)
    if n > limit: OVER.append((label, n))
    return f"**{label}** ({n}/{limit})\n\n```text\n{text}\n```\n"

tests = sys.argv[1]
out = ["# GiveSwipe launch posts", "",
"Launch posts for X and Nostr, in the first person. Each block is the exact text to paste.", "",
"- The number beside each X post is its length out of 270, counted the way X counts: every link is 23 characters.",
"- Attach the demo video to the first post of the thread (and to the standalone post): `server/public/media/giveswipe-demo.mp4` in this repo (85 seconds, 15 MB, under X's limits). Paste the alt text from the last section into the video's description field.",
"- The thread tags @CashuBTC once, in the last post.",
"- `build-posts.py` in this folder writes this file and checks every count; edit the wording there or here before posting.", "",
"## Launch thread for X", ""]
for i, t in enumerate(thread, 1):
    out.append(block(f"Post {i} of {len(thread)}", t.replace("{TESTS}", tests)))
out += ["## Standalone post for X", "", "For people who will only see one post.", "", block("Standalone", standalone)]
out += ["## Nostr note", "", "One plain-text note. No length limit.", "", f"```text\n{nostr.replace('{TESTS}', tests)}\n```", ""]
out += ["## Build-log posts for X", "", "Two short posts about things that were done. Either works alone.", ""]
for i, t in enumerate(build_logs, 1):
    out.append(block(f"Build log {i}", t))
out += ["## Alt text for the demo video", "", block("Alt text", alt, 1000)]
assert not OVER, OVER
pathlib.Path(sys.argv[2]).write_text("\n".join(out))
print("posts:", [count(t.replace("{TESTS}", tests)) for t in thread], "standalone:", count(standalone), "logs:", [count(t) for t in build_logs], "alt:", len(alt))
