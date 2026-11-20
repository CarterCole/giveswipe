// A deliberately small HTTP layer so the service has no dependencies.
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { bad, HttpError } from "./errors.ts";

export type Req = {
  method: string;
  path: string;
  query: URLSearchParams;
  params: Record<string, string>;
  headers: IncomingMessage["headers"];
  ip: string;
  body: any;
};
export type Handler = (req: Req) => Promise<unknown> | unknown;
type Route = { method: string; parts: string[]; handler: Handler };

const MAX_BODY = 64 * 1024;

export class Router {
  routes: Route[] = [];

  on(method: string, pattern: string, handler: Handler) {
    this.routes.push({ method, parts: pattern.split("/").filter(Boolean), handler });
    return this;
  }
  get(p: string, h: Handler) {
    return this.on("GET", p, h);
  }
  post(p: string, h: Handler) {
    return this.on("POST", p, h);
  }

  match(method: string, path: string) {
    const segs = path.split("/").filter(Boolean);
    for (const r of this.routes) {
      if (r.method !== method || r.parts.length !== segs.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        const p = r.parts[i];
        if (p.startsWith(":")) params[p.slice(1)] = decodeURIComponent(segs[i]);
        else if (p !== segs[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { handler: r.handler, params };
    }
    return null;
  }
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new HttpError(413, "request body too large");
    chunks.push(c as Buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw bad("body must be JSON");
  }
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const PAGE_HEADERS = {
  "content-security-policy":
    "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

export function makeHandler(router: Router, publicDir: string, pages: Record<string, string>) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://local");
    const method = req.method ?? "GET";
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };

    // The mobile app calls the API cross-origin with a bearer token (no cookies).
    if (url.pathname.startsWith("/api/")) {
      res.setHeader("access-control-allow-origin", "*");
      res.setHeader("access-control-allow-headers", "authorization, content-type");
      res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
      if (method === "OPTIONS") {
        res.writeHead(204).end();
        return;
      }
      try {
        const m = router.match(method, url.pathname);
        if (!m) throw new HttpError(404, "not found");
        const body = method === "POST" ? await readJson(req) : {};
        // Behind a reverse proxy, set TRUST_PROXY=1 so rate limits key on the real client.
        const forwarded = process.env.TRUST_PROXY === "1" ? req.headers["x-forwarded-for"] : undefined;
        const ip = String(forwarded ?? req.socket.remoteAddress ?? "").split(",")[0].trim();
        const out = await m.handler({
          method,
          path: url.pathname,
          query: url.searchParams,
          params: m.params,
          headers: req.headers,
          ip,
          body,
        });
        send(200, out ?? { ok: true });
      } catch (e) {
        if (e instanceof HttpError) send(e.status, { error: e.message });
        else {
          console.error("[giveswipe]", method, url.pathname, e);
          send(500, { error: "internal error" });
        }
      }
      return;
    }

    if (method !== "GET") {
      send(405, { error: "method not allowed" });
      return;
    }
    const file = pages[url.pathname] ?? url.pathname;
    const full = normalize(join(publicDir, file));
    if (!full.startsWith(publicDir)) {
      send(404, { error: "not found" });
      return;
    }
    try {
      const data = await readFile(full);
      res.writeHead(200, {
        "content-type": TYPES[extname(full)] ?? "application/octet-stream",
        ...PAGE_HEADERS,
      });
      res.end(data);
    } catch {
      res.writeHead(404, { "content-type": "text/html; charset=utf-8", ...PAGE_HEADERS });
      res.end("<!doctype html><title>Not found</title><p>Not found. <a href=/>GiveSwipe</a></p>");
    }
  };
}

/** Fixed-window in-memory rate limit, keyed by caller. */
export function rateLimit(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (key: string) => {
    const t = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < t) {
      hits.set(key, { n: 1, reset: t + windowMs });
      if (hits.size > 10_000) for (const [k, v] of hits) if (v.reset < t) hits.delete(k);
      return;
    }
    if (++h.n > max) throw new HttpError(429, "too many requests, try again later");
  };
}
