// Nostr Wallet Connect (NIP-47) client.
//
// The platform's pool wallet (Coinos v3, Alby Hub, LNbits, ...) gives out a
// connection string:  nostr+walletconnect://<wallet pubkey>?relay=wss://...&secret=<hex>
// We sign kind-23194 requests with that secret, encrypt them to the wallet,
// and wait on the relay for the wallet's kind-23195 reply.
import * as nip04 from "nostr-tools/nip04";
import * as nip44 from "nostr-tools/nip44";
import { finalizeEvent, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { Relay } from "nostr-tools/relay";

export type NostrEvent = {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
};
export type Filter = Record<string, unknown>;

export const KIND_INFO = 13194;
export const KIND_REQUEST = 23194;
export const KIND_RESPONSE = 23195;

/** How events get to and from the wallet. Swappable so tests need no relay. */
export interface Transport {
  publish(event: NostrEvent): Promise<void>;
  /** Resolves once the subscription is live. Must survive reconnects. */
  subscribe(filter: Filter, onEvent: (e: NostrEvent) => void): Promise<void>;
  /** One-shot fetch of stored events (until EOSE). */
  query(filter: Filter, timeoutMs?: number): Promise<NostrEvent[]>;
  close(): void;
}

/** nostr+walletconnect://<wallet pubkey>?relay=wss://...&relay=...&secret=<hex> */
export function parseConnectionString(s: string) {
  const u = new URL(String(s).trim());
  if (u.protocol !== "nostr+walletconnect:") throw new Error("not a nostr+walletconnect:// URL");
  return {
    pubkey: (u.hostname || u.pathname.replace(/^\/+/, "")).toLowerCase(),
    relays: u.searchParams.getAll("relay"),
    secret: (u.searchParams.get("secret") ?? "").toLowerCase(),
  };
}

/** The wallet answered with an error object. Codes are defined by NIP-47. */
export class NwcError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

/** No answer in time. The request may or may not have been carried out. */
export class NwcTimeout extends Error {}

/** Talks to one relay and re-subscribes after the connection drops. */
export class RelayTransport implements Transport {
  url: string;
  relay: Relay | null = null;
  connecting: Promise<Relay> | null = null;
  subs: { filter: Filter; onEvent: (e: NostrEvent) => void }[] = [];

  constructor(url: string) {
    this.url = url;
  }

  async conn(): Promise<Relay> {
    if (this.relay?.connected) return this.relay;
    if (!this.connecting) {
      this.connecting = (async () => {
        const r = await Relay.connect(this.url, { enablePing: true });
        r.onclose = () => {
          this.relay = null;
        };
        for (const s of this.subs) this.live(r, s.filter, s.onEvent);
        this.relay = r;
        return r;
      })().finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  live(r: Relay, filter: Filter, onEvent: (e: NostrEvent) => void) {
    // On reconnect only ask for recent events, not everything since startup.
    const f = "since" in filter ? { ...filter, since: Math.floor(Date.now() / 1000) - 60 } : filter;
    r.subscribe([f as any], { onevent: (e) => onEvent(e as NostrEvent) });
  }

  async publish(event: NostrEvent) {
    await (await this.conn()).publish(event as any);
  }

  async subscribe(filter: Filter, onEvent: (e: NostrEvent) => void) {
    const open = this.relay?.connected ? this.relay : null;
    this.subs.push({ filter, onEvent });
    // A new connection subscribes everything in this.subs itself.
    if (open) this.live(open, filter, onEvent);
    else await this.conn();
  }

  async query(filter: Filter, timeoutMs = 5000) {
    const r = await this.conn();
    return new Promise<NostrEvent[]>((resolve) => {
      const out: NostrEvent[] = [];
      const sub = r.subscribe([filter as any], {
        onevent: (e) => out.push(e as NostrEvent),
        oneose: () => {
          sub.close();
          resolve(out);
        },
        eoseTimeout: timeoutMs,
      });
    });
  }

  close() {
    this.relay?.close();
    this.relay = null;
  }
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class NwcClient {
  walletPubkey: string;
  relays: string[];
  secret: Uint8Array;
  clientPubkey: string;
  transport: Transport;
  pending = new Map<string, Pending>();
  encryption: "nip44_v2" | "nip04" = "nip04";
  ready: Promise<void> | null = null;

  constructor(connectionString: string, transport?: Transport) {
    let c: ReturnType<typeof parseConnectionString>;
    try {
      c = parseConnectionString(connectionString);
    } catch {
      throw new Error("NWC_URL is not a valid nostr+walletconnect:// connection string");
    }
    if (!/^[0-9a-f]{64}$/.test(c.pubkey) || !/^[0-9a-f]{64}$/.test(c.secret) || !c.relays.length) {
      throw new Error("NWC_URL is missing the wallet pubkey, relay or secret");
    }
    this.walletPubkey = c.pubkey;
    this.relays = c.relays;
    this.secret = Uint8Array.from(Buffer.from(c.secret, "hex"));
    this.clientPubkey = getPublicKey(this.secret);
    this.transport = transport ?? new RelayTransport(c.relays[0]);
  }

  /** Subscribe for replies and learn which encryption the wallet speaks. */
  start() {
    this.ready ??= (async () => {
      await this.transport.subscribe(
        {
          kinds: [KIND_RESPONSE],
          authors: [this.walletPubkey],
          "#p": [this.clientPubkey],
          since: Math.floor(Date.now() / 1000) - 60,
        },
        (e) => this.onResponse(e),
      );
      const info = await this.transport.query({ kinds: [KIND_INFO], authors: [this.walletPubkey], limit: 1 });
      const tag = info[0]?.tags.find((t) => t[0] === "encryption")?.[1] ?? "";
      // Per NIP-47, a wallet that doesn't advertise encryption only speaks NIP-04.
      this.encryption = tag.split(/\s+/).includes("nip44_v2") ? "nip44_v2" : "nip04";
    })().catch((e) => {
      this.ready = null;
      throw e;
    });
    return this.ready;
  }

  encrypt(text: string) {
    return this.encryption === "nip44_v2"
      ? nip44.encrypt(text, nip44.getConversationKey(this.secret, this.walletPubkey))
      : nip04.encrypt(this.secret, this.walletPubkey, text);
  }

  decrypt(payload: string) {
    // Wallets reply in the scheme of the request; NIP-04 payloads contain "?iv=".
    return payload.includes("?iv=")
      ? nip04.decrypt(this.secret, this.walletPubkey, payload)
      : nip44.decrypt(payload, nip44.getConversationKey(this.secret, this.walletPubkey));
  }

  onResponse(e: NostrEvent) {
    if (e.kind !== KIND_RESPONSE || e.pubkey !== this.walletPubkey || !verifyEvent(e as any)) return;
    const requestId = e.tags.find((t) => t[0] === "e")?.[1];
    const p = requestId && this.pending.get(requestId);
    if (!p) return;
    this.pending.delete(requestId);
    clearTimeout(p.timer);
    try {
      const body = JSON.parse(this.decrypt(e.content));
      if (body.error) p.reject(new NwcError(String(body.error.code ?? "OTHER"), String(body.error.message ?? "")));
      else p.resolve(body.result);
    } catch (err) {
      p.reject(new Error(`unreadable NWC response: ${(err as Error).message}`));
    }
  }

  async request<T = any>(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
    await this.start();
    const created = Math.floor(Date.now() / 1000);
    const tags = [
      ["p", this.walletPubkey],
      // Tell the wallet to drop the request if it only sees it after we gave up.
      ["expiration", String(created + Math.ceil(timeoutMs / 1000))],
    ];
    if (this.encryption === "nip44_v2") tags.push(["encryption", "nip44_v2"]);
    const event = finalizeEvent(
      { kind: KIND_REQUEST, created_at: created, tags, content: this.encrypt(JSON.stringify({ method, params })) },
      this.secret,
    ) as NostrEvent;

    const reply = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(event.id);
        reject(new NwcTimeout(`no reply to ${method} within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(event.id, { resolve, reject, timer });
    });
    try {
      await this.transport.publish(event);
    } catch (e) {
      const p = this.pending.get(event.id);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(event.id);
      }
      throw new NwcTimeout(`relay did not accept ${method}: ${(e as Error).message}`);
    }
    return reply;
  }

  close() {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("closed"));
    }
    this.pending.clear();
    this.transport.close();
  }
}

/** Amount encoded in a BOLT11 invoice's prefix, in millisats (null if none). */
export function bolt11AmountMsat(invoice: string): number | null {
  const s = String(invoice).toLowerCase().replace(/^lightning:/, "");
  const hrp = s.slice(0, s.lastIndexOf("1"));
  const m = /^ln(?:bcrt|bc|tbs|tb|sb)(\d+)([munp]?)$/.exec(hrp);
  if (!m) return null;
  const n = Number(m[1]);
  const perUnit: Record<string, number> = { "": 1e11, m: 1e8, u: 1e5, n: 100, p: 0.1 };
  return Math.round(n * perUnit[m[2]]);
}
