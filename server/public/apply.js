const form = document.getElementById("apply");
const errorBox = document.getElementById("error");
const submit = document.getElementById("submit");

fetch("/api/config")
  .then((r) => r.json())
  .then(({ categories }) => {
    const sel = document.getElementById("category");
    for (const c of categories) {
      const o = document.createElement("option");
      o.value = c;
      o.textContent = c.replace("-", " ").replace(/^./, (x) => x.toUpperCase());
      sel.append(o);
    }
  })
  .catch(() => {});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  errorBox.classList.add("hidden");
  const body = Object.fromEntries(new FormData(form));
  submit.disabled = true;
  submit.textContent = "Checking your Lightning Address…";
  try {
    const res = await fetch("/api/charities/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error || "Something went wrong");
    const link = `${location.origin}/status?id=${encodeURIComponent(out.id)}&token=${encodeURIComponent(out.statusToken)}`;
    const a = document.getElementById("statusLink");
    a.href = link;
    a.textContent = link;
    document.getElementById("copy").onclick = () => navigator.clipboard?.writeText(link);
    form.classList.add("hidden");
    document.getElementById("done").classList.remove("hidden");
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.classList.remove("hidden");
  } finally {
    submit.disabled = false;
    submit.textContent = "Submit application";
  }
});
