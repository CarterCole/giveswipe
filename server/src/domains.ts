// Charities prove they control their website's domain in the same ways search
// consoles and certificate authorities ask for. Any one of these passes:
//
//   dns   TXT record  giveswipe-verification=<token>  on the domain itself or
//         on _giveswipe.<domain>
//   file  https://<domain>/.well-known/giveswipe-verification.txt containing
//         giveswipe-verification=<token>
//   meta  <meta name="giveswipe-verification" content="<token>"> in the <head>
//         of the website's home page
//
// The server fetches charity websites, so every HTTP check refuses hosts that
// resolve to private or loopback addresses, and redirects must stay on the
// charity's own domain over https.
import { randomBytes } from "node:crypto";
import { promises as dnsp } from "node:dns";
import { BlockList, isIP } from "node:net";
import { bad } from "./errors.ts";

export type DomainMethod = "dns" | "file" | "meta" | "dev";
export type DomainAttempt = { method: DomainMethod; where: string; result: string };
export type DomainCheck = { verified: boolean; method: DomainMethod | null; attempts: DomainAttempt[] };
export type DomainVerifier = (domain: string, website: string, token: string) => Promise<DomainCheck>;

export const RECORD_PREFIX = "giveswipe-verification=";
export const WELL_KNOWN_PATH = "/.well-known/giveswipe-verification.txt";
export const META_NAME = "giveswipe-verification";
const MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export const newDomainToken = () => randomBytes(16).toString("hex");

/** The domain a charity verifies: its website's host, without a leading www. */
export function domainOf(website: string): string {
  const host = new URL(website).hostname.toLowerCase().replace(/\.$/, "");
  const domain = host.startsWith("www.") ? host.slice(4) : host;
  if (isIP(domain) || !HOSTNAME.test(domain)) throw bad("website must be on a domain name, not an IP address");
  if (/(^|\.)(localhost|local|internal|lan|home\.arpa)$/.test(domain)) throw bad("website must be on a public domain");
  return domain;
}

/** What the applicant has to publish, for the status page. */
export function instructions(domain: string, website: string, token: string) {
  const value = `${RECORD_PREFIX}${token}`;
  return {
    domain,
    token,
    dns: { type: "TXT", names: [domain, `_giveswipe.${domain}`], value },
    file: { url: `https://${domain}${WELL_KNOWN_PATH}`, contents: value },
    // The home page only: one URL that serves someone's text doesn't prove the domain.
    meta: { page: new URL("/", website).href, tag: `<meta name="${META_NAME}" content="${token}">` },
  };
}

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  PRIVATE.addSubnet(net, bits, "ipv4");
}
for (const [net, bits] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  PRIVATE.addSubnet(net, bits, "ipv6");
}

export function isPrivateAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return PRIVATE.check(mapped[1], "ipv4");
  return PRIVATE.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");
}

/** Pull the tokens out of every <meta name="giveswipe-verification"> tag. */
export function metaTokens(html: string): string[] {
  const out: string[] = [];
  // [^<>] and not [^>]: a tag ends at the next angle bracket either way, so a
  // page of unclosed "<meta " can't make this scan to the end again and again.
  for (const m of html.matchAll(/<meta\b[^<>]*>/gi)) {
    const tag = m[0];
    const name = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
    if ((name?.[1] ?? name?.[2] ?? name?.[3] ?? "").trim().toLowerCase() !== META_NAME) continue;
    const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
    const v = (content?.[1] ?? content?.[2] ?? content?.[3] ?? "").trim();
    if (v) out.push(v);
  }
  return out;
}

type Lookup = (host: string) => Promise<string[]>;
const systemLookup: Lookup = async (host) => (await dnsp.lookup(host, { all: true })).map((a) => a.address);

export function makeDomainVerifier(
  opts: {
    resolveTxt?: (name: string) => Promise<string[][]>;
    fetchImpl?: typeof fetch;
    lookup?: Lookup;
    timeoutMs?: number;
  } = {},
): DomainVerifier {
  const resolveTxt = opts.resolveTxt ?? ((name: string) => dnsp.resolveTxt(name));
  const fetchImpl = opts.fetchImpl ?? fetch;
  const lookup = opts.lookup ?? systemLookup;
  const timeoutMs = opts.timeoutMs ?? 8000;

  /** GET an https URL on `domain`, following redirects that stay on it. */
  async function get(url: string, domain: string): Promise<string> {
    let next = new URL(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (next.protocol !== "https:") throw new Error("redirected off https");
      const host = next.hostname.toLowerCase();
      if (host !== domain && host !== `www.${domain}`) throw new Error(`redirected to another host (${host})`);
      const addrs = await lookup(host);
      if (addrs.length === 0) throw new Error(`${host} does not resolve`);
      if (addrs.some(isPrivateAddress)) throw new Error(`${host} resolves to a private address`);

      const res = await fetchImpl(next, {
        redirect: "manual",
        headers: { accept: "text/html,text/plain;q=0.9,*/*;q=0.5", "user-agent": "GiveSwipe-DomainVerify/1.0" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) throw new Error(`HTTP ${res.status} without a location`);
        next = new URL(loc, next);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return readCapped(res);
    }
    throw new Error("too many redirects");
  }

  return async (domain, website, token) => {
    const value = `${RECORD_PREFIX}${token}`;
    const attempts: DomainAttempt[] = [];
    const done = (method: DomainMethod, where: string) => {
      attempts.push({ method, where, result: "found" });
      return { verified: true, method, attempts };
    };

    for (const name of [domain, `_giveswipe.${domain}`]) {
      try {
        const records = (await resolveTxt(name)).map((chunks) => chunks.join("").trim());
        if (records.includes(value)) return done("dns", `TXT ${name}`);
        const ours = records.filter((r) => r.startsWith(RECORD_PREFIX));
        attempts.push({
          method: "dns",
          where: `TXT ${name}`,
          result: ours.length ? "a giveswipe-verification record is there, but with a different token" : "no matching TXT record",
        });
      } catch (e: any) {
        const result = e?.code === "ENODATA" || e?.code === "ENOTFOUND" ? "no TXT records" : `lookup failed (${e?.code ?? e?.message})`;
        attempts.push({ method: "dns", where: `TXT ${name}`, result });
      }
    }

    const fileUrl = `https://${domain}${WELL_KNOWN_PATH}`;
    try {
      const body = await get(fileUrl, domain);
      const lines = body.split(/\r?\n/).map((l) => l.trim());
      if (lines.includes(value) || lines.includes(token)) return done("file", fileUrl);
      attempts.push({ method: "file", where: fileUrl, result: "file found, but it does not contain the token" });
    } catch (e) {
      attempts.push({ method: "file", where: fileUrl, result: (e as Error).message });
    }

    // Only ever the home page. A path chosen by the applicant could be a page
    // that serves anyone's text (a wiki's raw view, an upload, a paste).
    const home = new URL("/", website).href;
    try {
      const html = await get(home, domain);
      if (metaTokens(html).includes(token)) return done("meta", home);
      attempts.push({ method: "meta", where: home, result: "no matching meta tag on the page" });
    } catch (e) {
      attempts.push({ method: "meta", where: home, result: (e as Error).message });
    }

    return { verified: false, method: null, attempts };
  };
}

/** The start of a response body, at most 512 KB of it, whatever the server sends. */
export async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(chunks).subarray(0, MAX_BYTES).toString("utf8");
}
