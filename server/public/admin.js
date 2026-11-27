const KEY = "giveswipe-admin-token";
let token = "";
try { token = sessionStorage.getItem(KEY) || ""; } catch {}
let tab = "pending";

const $ = (id) => document.getElementById(id);
const money = (c) => `$${(c / 100).toFixed(2)}`;
const when = (t) => (t ? new Date(t).toLocaleString() : "");

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const k of kids) if (k !== null && k !== undefined) n.append(k);
  return n;
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const out = await res.json().catch(() => ({}));
  if (res.status === 401) {
    signOut();
    throw new Error("Wrong admin token");
  }
  if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
  return out;
}

function signOut() {
  token = "";
  try { sessionStorage.removeItem(KEY); } catch {}
  $("main").classList.add("hidden");
  $("signout").classList.add("hidden");
  $("login").classList.remove("hidden");
}

$("signout").onclick = signOut;
$("login").addEventListener("submit", async (e) => {
  e.preventDefault();
  token = $("token").value.trim();
  try {
    await refresh();
    try { sessionStorage.setItem(KEY, token); } catch {}
  } catch (err) {
    $("loginError").textContent = err.message;
    $("loginError").classList.remove("hidden");
  }
});

for (const b of document.querySelectorAll("[data-tab]")) {
  b.onclick = () => {
    tab = b.dataset.tab;
    for (const x of document.querySelectorAll("[data-tab]")) x.setAttribute("aria-selected", String(x === b));
    render();
  };
}

async function refresh() {
  const stats = await api("GET", "/api/admin/stats");
  $("login").classList.add("hidden");
  $("main").classList.remove("hidden");
  $("signout").classList.remove("hidden");
  const L = stats.ledger;
  const c = stats.charities;
  $("stats").replaceChildren(
    ...[
      [c.pending ?? 0, "awaiting review"],
      [c.approved ?? 0, "approved charities"],
      [money(L.donatedCents), "pledged by swipes"],
      [money(L.pendingCents), "waiting for payout"],
      [money(L.settledCents), "delivered"],
      [money(L.donorBalancesCents), "donor balances"],
      ...(stats.pool && !stats.pool.error
        ? [[`${stats.pool.unspentSats.toLocaleString()} sats`, `ecash pool (${stats.pool.proofs} proofs)`]]
        : []),
    ].map(([v, label]) => el("div", { class: "stat" }, el("b", {}, String(v)), el("span", {}, label))),
  );
  const alerts = [];
  if (!L.balanced) alerts.push(el("div", { class: "notice bad" }, "Ledger does not balance: top-ups ≠ balances + donations. Investigate before the next payout."));
  if (stats.pool?.error) alerts.push(el("div", { class: "notice bad" }, `Could not reach the Cashu mint: ${stats.pool.error}`));
  if (stats.pool?.shortSats > 0) alerts.push(el("div", { class: "notice bad" }, `The ecash pool holds ${(stats.pool.unspentSats + stats.pool.pendingSats).toLocaleString()} sats, but donor balances and unpaid donations come to ${stats.pool.owedSats.toLocaleString()} sats at today's price. It is ${stats.pool.shortSats.toLocaleString()} sats short.`));
  if (stats.pool?.pendingSats) alerts.push(el("div", { class: "notice warn" }, `${stats.pool.pendingSats} sats of ecash are still pending in a melt. The mint has not said how it ended.`));
  if (L.unknownPayouts) alerts.push(el("div", { class: "notice warn" }, `${L.unknownPayouts} payout(s) have an unknown outcome. Check the pool wallet, then mark each one sent or failed under Payouts.`));
  $("alerts").replaceChildren(...alerts);
  // Only an ecash pool has anything to restore.
  $("restore").classList.toggle("hidden", !stats.pool || Boolean(stats.pool.error));
  for (const b of document.querySelectorAll("[data-tab]")) {
    const n = b.dataset.tab === "pending" ? c.pending : null;
    b.textContent = b.textContent.replace(/ \(\d+\)$/, "") + (n ? ` (${n})` : "");
  }
  await render();
}

async function render() {
  const isPayouts = tab === "payouts";
  $("list").classList.toggle("hidden", isPayouts);
  $("payouts").classList.toggle("hidden", !isPayouts);
  if (isPayouts) return renderPayouts();

  const { charities } = await api("GET", `/api/admin/charities?status=${tab}`);
  if (!charities.length) {
    $("list").replaceChildren(el("p", { class: "muted" }, tab === "pending" ? "The queue is empty." : "Nothing here."));
    return;
  }
  $("list").replaceChildren(...charities.map(charityCard));
}

function charityCard(ch) {
  const note = el("textarea", { placeholder: "Note to applicant (shown on their status page)", "aria-label": "Review note" });
  if (ch.reviewNote) note.value = ch.reviewNote;
  const msg = el("div", { class: "small muted" });
  const act = (decision) => async (e) => {
    e.target.disabled = true;
    msg.textContent = decision === "approve" ? "Re-checking domain and Lightning Address…" : "Saving…";
    try {
      await api("POST", `/api/admin/charities/${ch.id}/review`, { decision, note: note.value });
      await refresh();
    } catch (err) {
      msg.textContent = err.message;
      e.target.disabled = false;
    }
  };
  const recheck = async (e) => {
    e.target.disabled = true;
    msg.textContent = "Checking DNS, /.well-known and the home page…";
    try {
      const r = await api("POST", `/api/admin/charities/${ch.id}/verify-domain`);
      msg.textContent = r.check.verified ? `Verified by ${r.check.method}.` : "Not verified.";
      await render();
    } catch (err) {
      msg.textContent = err.message;
      e.target.disabled = false;
    }
  };
  const buttons = [];
  if (ch.status !== "approved") {
    const approve = el("button", { class: "btn ok small", type: "button", onclick: act("approve") }, "Approve");
    if (!ch.domainVerified) {
      approve.disabled = true;
      approve.title = "The charity has to verify its domain first";
    }
    buttons.push(approve);
  }
  buttons.push(el("button", { class: "btn ghost small", type: "button", onclick: recheck }, "Re-check domain"));
  if (ch.status === "pending") buttons.push(el("button", { class: "btn bad small", type: "button", onclick: act("reject") }, "Reject"));
  if (ch.status === "approved") buttons.push(el("button", { class: "btn bad small", type: "button", onclick: act("suspend") }, "Suspend"));

  const sats = (m) => (m ? `${Math.ceil(m / 1000).toLocaleString()} sats` : "?");
  const website = el("a", { href: ch.website, target: "_blank", rel: "noopener noreferrer" }, ch.website);
  const METHODS = { dns: "DNS TXT record", file: "/.well-known file", meta: "meta tag", dev: "dev (*.test)" };
  const domain = ch.domainVerified
    ? el("span", {}, el("span", { class: "pill approved" }, "verified"), ` ${ch.domain} by ${METHODS[ch.domainMethod] ?? ch.domainMethod}, ${when(ch.domainVerifiedAt)}`)
    : el("span", {}, el("span", { class: "pill pending" }, "unverified"), ` ${ch.domain ?? "?"}`, ch.domainError ? el("div", { class: "small muted" }, ch.domainError) : null);
  const rows = [
    ["Domain", domain],
    ["Lightning", ch.lightningAddress],
    ["Wallet limits", `${sats(ch.lnMinSendableMsat)} to ${sats(ch.lnMaxSendableMsat)}`],
    ["Website", website],
    ["Email", ch.email],
    ["Tax ID", ch.taxId || "none given"],
    ["Category", ch.category || "none"],
    ["Applied", when(ch.createdAt)],
  ];
  if (ch.reviewedAt) rows.push(["Reviewed", when(ch.reviewedAt)]);
  const dl = el("dl", {}, ...rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]));

  return el(
    "article",
    { class: "card app-item" },
    el(
      "div",
      {},
      el("h3", {}, ch.name, el("span", { class: `pill ${ch.status}` }, ch.status)),
      el("p", {}, ch.mission),
      dl,
      ch.imageUrl ? el("p", { class: "small" }, el("a", { href: ch.imageUrl, target: "_blank", rel: "noopener noreferrer" }, "View card image")) : null,
    ),
    el("div", { class: "actions" }, note, ...buttons, msg),
  );
}

async function renderPayouts() {
  const { payouts } = await api("GET", "/api/admin/payouts");
  const rows = payouts.map((p) => {
    const resolve = (outcome) => async () => {
      const verb = outcome === "sent" ? "arrived (mark as sent)" : "did NOT leave the wallet (return donations to the pool)";
      if (!confirm(`Confirm that this payment ${verb}?`)) return;
      await api("POST", `/api/admin/payouts/${p.id}/resolve`, { outcome });
      await refresh();
    };
    const fix =
      p.status === "unknown"
        ? el("div", { class: "actions" },
            el("button", { class: "btn ok small", type: "button", onclick: resolve("sent") }, "It was paid"),
            el("button", { class: "btn bad small", type: "button", onclick: resolve("failed") }, "It failed"))
        : null;
    return el(
      "tr",
      {},
      el("td", {}, when(p.createdAt)),
      el("td", {}, p.charityName, el("div", { class: "small muted" }, p.lightningAddress)),
      el("td", {}, String(p.donationCount)),
      el("td", {}, money(p.cents)),
      el("td", {}, `${(p.sats ?? 0).toLocaleString()}${p.feeSats != null ? ` (${p.feeSats})` : ""}`),
      el("td", {}, el("span", { class: `pill ${p.status}` }, p.status), p.error ? el("div", { class: "small muted" }, p.error) : null),
      el("td", {}, fix),
    );
  });
  $("payoutRows").replaceChildren(...(rows.length ? rows : [el("tr", {}, el("td", { colspan: "7", class: "muted" }, "No payouts yet."))]));
}

$("settle").onclick = async (e) => {
  e.target.disabled = true;
  $("settleMsg").textContent = "Settling…";
  try {
    const r = await api("POST", "/api/admin/settle", {});
    $("settleMsg").textContent = r.skipped ? "A settlement run is already in progress." : `${r.payouts.length} payout(s) attempted.`;
    await refresh();
  } catch (err) {
    $("settleMsg").textContent = err.message;
  } finally {
    e.target.disabled = false;
  }
};

$("restore").onclick = async (e) => {
  e.target.disabled = true;
  $("settleMsg").textContent = "Asking the mint…";
  try {
    const r = await api("POST", "/api/admin/pool/restore", {});
    $("settleMsg").textContent = r.proofs
      ? `Restored ${r.sats.toLocaleString()} sats in ${r.proofs} proof(s) that were never stored.`
      : "Nothing to restore: the pool holds everything the mint signed for it.";
    await refresh();
  } catch (err) {
    $("settleMsg").textContent = err.message;
  } finally {
    e.target.disabled = false;
  }
};

if (token) refresh().catch(() => signOut());
