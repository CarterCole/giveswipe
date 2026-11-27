// Lightning Address (LUD-16) resolution: name@domain -> LNURL-pay endpoint.
import { isIP } from "node:net";
import { readCapped } from "./domains.ts";
import { bad } from "./errors.ts";
import { bolt11AmountMsat } from "./nwc.ts";

export type LnurlPay = {
  address: string;
  callback: string;
  minSendableMsat: number;
  maxSendableMsat: number;
};

export type Resolver = (address: string) => Promise<LnurlPay>;

const ADDRESS = /^([a-z0-9._+-]{1,64})@((?:[a-z0-9-]{1,63}\.)+[a-z]{2,63})$/;

/** The server fetches these hosts, so IP addresses and internal names are out. */
function isPublicHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return !(isIP(h) || h === "localhost" || /\.(localhost|local|internal|lan|home\.arpa)$/.test(h));
}

export function normalizeLightningAddress(raw: string): { user: string; domain: string; address: string } {
  const address = String(raw ?? "").trim().toLowerCase().replace(/^lightning:/, "");
  const m = ADDRESS.exec(address);
  if (!m) throw bad("lightning address must look like name@wallet-domain.com");
  const [, user, domain] = m;
  // The server fetches this domain, so keep it off internal hosts.
  if (!isPublicHost(domain)) throw bad("lightning address must use a public domain");
  return { user, domain, address };
}

export function makeResolver(fetchImpl: typeof fetch = fetch): Resolver {
  return async (raw) => {
    const { user, domain, address } = normalizeLightningAddress(raw);
    let body: any;
    try {
      const res = await fetchImpl(`https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // Never res.json(): the other side decides how much that buffers.
      body = JSON.parse(await readCapped(res));
    } catch (e) {
      throw bad(`could not reach ${address}: ${(e as Error).message}`);
    }
    if (body?.status === "ERROR") throw bad(`${address} rejected the lookup: ${body.reason ?? "unknown reason"}`);
    if (body?.tag !== "payRequest" || typeof body.callback !== "string") {
      throw bad(`${address} is not a Lightning Address that can receive payments`);
    }
    if (!body.callback.startsWith("https://")) throw bad(`${address} returned a non-https callback`);
    // The wallet's server picks this URL and we fetch it at every payout, so it
    // gets the same rule as the address itself.
    let callbackHost = "";
    try {
      callbackHost = new URL(body.callback).hostname;
    } catch {}
    if (!callbackHost || !isPublicHost(callbackHost)) throw bad(`${address} returned a callback on a private host`);
    const minSendableMsat = Number(body.minSendable);
    // Wallets report limits like 21M BTC in msat, beyond what a JS number or
    // SQLite's reader holds exactly. Anything that large just means "no limit".
    const maxSendableMsat = Math.min(Math.floor(Number(body.maxSendable)), Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(minSendableMsat) || !(minSendableMsat > 0) || !(maxSendableMsat >= minSendableMsat)) {
      throw bad(`${address} returned invalid send limits`);
    }
    return { address, callback: body.callback, minSendableMsat, maxSendableMsat };
  };
}

/**
 * Ask a Lightning Address for an invoice for exactly `sats` (LNURL-pay), and
 * refuse one for any other amount. Every rail pays charities through this.
 */
export async function fetchInvoice(
  resolve: Resolver,
  fetchImpl: typeof fetch,
  address: string,
  sats: number,
): Promise<string> {
  const ln = await resolve(address);
  const msat = sats * 1000;
  if (msat < ln.minSendableMsat || msat > ln.maxSendableMsat) {
    throw new Error(`${sats} sats is outside what ${address} accepts`);
  }
  const url = new URL(ln.callback);
  url.searchParams.set("amount", String(msat));
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000), redirect: "error" });
  const body: any = await readCapped(res)
    .then(JSON.parse)
    .catch(() => ({}));
  if (!res.ok || body?.status === "ERROR" || typeof body?.pr !== "string") {
    throw new Error(`${address} did not return an invoice: ${body?.reason ?? `HTTP ${res.status}`}`);
  }
  // Never pay an invoice for a different amount than we asked for.
  const got = bolt11AmountMsat(body.pr);
  if (got !== msat) throw new Error(`${address} returned an invoice for ${got} msat, expected ${msat}`);
  return body.pr;
}
