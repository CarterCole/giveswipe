const out = document.getElementById("out");
const q = new URLSearchParams(location.search);
const id = q.get("id");
const token = q.get("token");

const MESSAGES = {
  pending: ["warn", "Your application is waiting for review."],
  approved: ["ok", "You're approved and listed in the app. Payouts go to your Lightning Address once your donations reach $1."],
  rejected: ["bad", "Your application was not approved."],
  suspended: ["warn", "Your listing is paused. Contact us if you think this is a mistake."],
};
const METHODS = { dns: "a DNS TXT record", file: "the /.well-known file", meta: "the meta tag", dev: "dev mode" };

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

/** A value the applicant has to paste somewhere, with a copy button. */
function copyable(value) {
  const btn = el("button", { class: "btn ghost small", type: "button" }, "Copy");
  btn.onclick = () => navigator.clipboard?.writeText(value).then(() => (btn.textContent = "Copied"));
  return el("p", {}, el("code", {}, value), " ", btn);
}

function domainCard(s, attempts) {
  const v = s.verification;
  const card = el("div", { class: "card stack" });
  if (s.domainVerified) {
    card.append(
      el("h2", {}, "Domain verified"),
      el("div", { class: "notice ok" }, `${s.domain} is verified by ${METHODS[s.domainMethod] ?? s.domainMethod}. Leave it in place: we check it again when we review your application.`),
    );
    return card;
  }
  if (!v) return card;

  const msg = el("div", { class: "small muted", role: "status" });
  const check = el("button", { class: "btn", type: "button" }, "Check now");
  check.onclick = async () => {
    check.disabled = true;
    msg.textContent = "Checking DNS, the file and your home page…";
    try {
      const r = await fetch(`/api/charities/applications/${encodeURIComponent(id)}/verify-domain`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const body = await r.json();
      if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
      render(body.application, body.check.attempts);
    } catch (e) {
      msg.textContent = e.message;
      check.disabled = false;
    }
  };

  card.append(
    el("h2", {}, `Verify ${v.domain}`),
    el("p", {}, "Prove your organization controls this domain. Do any one of these, then press Check now. DNS changes can take a few minutes to show up."),
    el("h3", {}, "Option 1: DNS TXT record"),
    el("p", { class: "small muted" }, `Add a TXT record on ${v.dns.names[0]} (host "@") or on ${v.dns.names[1]} with this value:`),
    copyable(v.dns.value),
    el("h3", {}, "Option 2: a file on your website"),
    el("p", { class: "small muted" }, "Serve this text over https at ", el("code", {}, v.file.url), ":"),
    copyable(v.file.contents),
    el("h3", {}, "Option 3: a meta tag on your home page"),
    el("p", { class: "small muted" }, "Put this in the <head> of ", el("code", {}, v.meta.page), ":"),
    copyable(v.meta.tag),
    check,
    msg,
  );
  if (attempts?.length) {
    card.append(
      el("div", { class: "notice warn" }, "Not verified yet. What we found:"),
      el("ul", { class: "small" }, ...attempts.map((a) => el("li", {}, el("code", {}, a.where), ` ${a.result}`))),
    );
  } else if (s.domainError) {
    card.append(el("p", { class: "small muted" }, `Last check ${new Date(s.domainCheckedAt).toLocaleString()}: ${s.domainError}`));
  }
  return card;
}

function render(s, attempts) {
  const [kind, msg] = MESSAGES[s.status] ?? ["warn", s.status];
  const card = el("div", { class: "card stack" });
  const h = el("h2", {}, s.name, " ", el("span", { class: `pill ${s.status}` }, s.status));
  card.append(
    h,
    el("div", { class: `notice ${kind}` }, msg),
    el("p", { class: "small muted" }, `Payout address: ${s.lightningAddress}`),
    el("p", { class: "small muted" }, `Applied ${new Date(s.createdAt).toLocaleString()}`),
  );
  if (s.reviewNote) card.append(el("p", {}, `Reviewer note: ${s.reviewNote}`));
  out.replaceChildren(card, domainCard(s, attempts));
}

if (id && token) {
  out.replaceChildren(el("p", { class: "muted" }, "Loading…"));
  fetch(`/api/charities/applications/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`)
    .then(async (r) => {
      const s = await r.json();
      if (!r.ok) throw new Error(s.error);
      render(s);
    })
    .catch((e) => out.replaceChildren(el("div", { class: "notice bad" }, e.message || "Could not load status")));
}
