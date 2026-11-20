// Lightning Address (LUD-16) resolution: name@domain -> LNURL-pay endpoint.
import { isIP } from "node:net";
import { bad } from "./errors.ts";

export type LnurlPay = {
  address: string;
  callback: string;
  minSendableMsat: number;
  maxSendableMsat: number;
};

export type Resolver = (address: string) => Promise<LnurlPay>;

const ADDRESS = /^([a-z0-9._+-]{1,64})@((?:[a-z0-9-]{1,63}\.)+[a-z]{2,63})$/;

export function normalizeLightningAddress(raw: string): { user: string; domain: string; address: string } {
  const address = String(raw ?? "").trim().toLowerCase().replace(/^lightning:/, "");
  const m = ADDRESS.exec(address);
  if (!m) throw bad("lightning address must look like name@wallet-domain.com");
  const [, user, domain] = m;
  // The server fetches this domain, so keep it off internal hosts.
  if (isIP(domain) || domain === "localhost" || domain.endsWith(".local") || domain.endsWith(".internal")) {
    throw bad("lightning address must use a public domain");
  }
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
      body = await res.json();
    } catch (e) {
      throw bad(`could not reach ${address}: ${(e as Error).message}`);
    }
    if (body?.status === "ERROR") throw bad(`${address} rejected the lookup: ${body.reason ?? "unknown reason"}`);
    if (body?.tag !== "payRequest" || typeof body.callback !== "string") {
      throw bad(`${address} is not a Lightning Address that can receive payments`);
    }
    if (!body.callback.startsWith("https://")) throw bad(`${address} returned a non-https callback`);
    const minSendableMsat = Number(body.minSendable);
    const maxSendableMsat = Number(body.maxSendable);
    if (!(minSendableMsat > 0) || !(maxSendableMsat >= minSendableMsat)) {
      throw bad(`${address} returned invalid send limits`);
    }
    return { address, callback: body.callback, minSendableMsat, maxSendableMsat };
  };
}
