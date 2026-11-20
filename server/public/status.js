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

function el(tag, attrs = {}, text = "") {
  const n = document.createElement(tag);
  Object.assign(n, attrs);
  if (text) n.textContent = text;
  return n;
}

if (id && token) {
  out.replaceChildren(el("p", { className: "muted" }, "Loading…"));
  fetch(`/api/charities/applications/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`)
    .then(async (r) => {
      const s = await r.json();
      if (!r.ok) throw new Error(s.error);
      const [kind, msg] = MESSAGES[s.status] ?? ["warn", s.status];
      const card = el("div", { className: "card stack" });
      const h = el("h2", {}, s.name);
      h.append(" ", el("span", { className: `pill ${s.status}` }, s.status));
      card.append(
        h,
        el("div", { className: `notice ${kind}` }, msg),
        el("p", { className: "small muted" }, `Payout address: ${s.lightningAddress}`),
        el("p", { className: "small muted" }, `Applied ${new Date(s.createdAt).toLocaleString()}`),
      );
      if (s.reviewNote) card.append(el("p", {}, `Reviewer note: ${s.reviewNote}`));
      out.replaceChildren(card);
    })
    .catch((e) => out.replaceChildren(el("div", { className: "notice bad" }, e.message || "Could not load status")));
}
