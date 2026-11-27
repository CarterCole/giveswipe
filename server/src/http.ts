// A deliberately small HTTP layer so the service has no dependencies.
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream";
import { stat } from "node:fs/promises";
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
        if (p.startsWith(":")) {
          // "%" or "%ZZ" is not a value any route can mean: no match, so a 404.
          try {
            params[p.slice(1)] = decodeURIComponent(segs[i]);
          } catch {
            ok = false;
            break;
          }
        } else if (p !== segs[i]) {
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
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".vtt": "text/vtt; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

const PAGE_HEADERS = {
  "content-security-policy":
    "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

// The web build of the app (expo export), when it has been copied to
// public/app, is served under /app. Its pages carry their own inline bootstrap
// scripts and styles, and the landing page may show it in a frame.
const APP_HEADERS = {
  "content-security-policy":
    "default-src 'self'; img-src 'self' https: data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; frame-ancestors 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

/** Map a request path to a file under the public folder. */
export function locateStatic(pathname: string, pages: Record<string, string>): { rel: string; app: boolean } {
  if (pathname === "/app" || pathname.startsWith("/app/")) {
    // expo-router's static export writes one .html per route: /app/giving -> app/giving.html
    const rest = pathname.slice(4).replace(/\/+$/, "");
    if (rest === "") return { rel: "app/index.html", app: true };
    return { rel: extname(rest) ? `app${rest}` : `app${rest}.html`, app: true };
  }
  return { rel: pages[pathname] ?? pathname, app: false };
}

/** One byte range, as browsers ask for when they play video. Null: send the whole file. */
export function parseRange(header: string | undefined, size: number): [number, number] | "unsatisfiable" | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header ?? "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0) return "unsatisfiable";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "unsatisfiable";
  return [start, end];
}

/**
 * Who is calling, for rate limits. Directly connected: the socket's address.
 * Behind reverse proxies set TRUST_PROXY to how many there are; each appends the
 * address it saw to X-Forwarded-For, so the client is that many entries from the
 * right. Entries further left were sent by the client and can't be trusted.
 */
export function clientIp(forwardedFor: string | string[] | undefined, socketAddress: string | undefined, trustProxy: string | undefined): string {
  const hops = Number.parseInt(trustProxy ?? "", 10);
  if (hops > 0) {
    const chain = String(forwardedFor ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (chain.length) return chain[Math.max(0, chain.length - hops)];
  }
  return socketAddress ?? "";
}

const cacheFor = (rel: string) =>
  rel.startsWith("app/_expo/") || rel.startsWith("app/assets/")
    ? "public, max-age=31536000, immutable" // file names carry a content hash
    : /\.(?:jpg|jpeg|png|webp|gif|svg|ico|mp4|webm|woff2?|ttf)$/i.test(rel)
      ? "public, max-age=3600"
      : "no-cache";

export function makeHandler(router: Router, publicDir: string, pages: Record<string, string>) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    // Node accepts request targets the URL parser refuses ("//", "/\\[").
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://local");
    } catch {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("bad request");
      return;
    }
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
        const ip = clientIp(req.headers["x-forwarded-for"], req.socket.remoteAddress, process.env.TRUST_PROXY);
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

    if (method !== "GET" && method !== "HEAD") {
      send(405, { error: "method not allowed" });
      return;
    }
    let pathname = url.pathname;
    try {
      pathname = decodeURIComponent(pathname);
    } catch {}
    const { rel, app } = locateStatic(pathname, pages);
    const base = app ? APP_HEADERS : PAGE_HEADERS;
    const full = normalize(join(publicDir, rel));
    let size = -1;
    if (full.startsWith(publicDir) && !full.includes("\0")) {
      const info = await stat(full).catch(() => null);
      if (info?.isFile()) size = info.size;
    }
    if (size < 0) {
      res.writeHead(404, { "content-type": "text/html; charset=utf-8", ...base });
      res.end(method === "HEAD" ? undefined : "<!doctype html><title>Not found</title><p>Not found. <a href=/>GiveSwipe</a></p>");
      return;
    }
    const headers = {
      "content-type": TYPES[extname(full).toLowerCase()] ?? "application/octet-stream",
      "cache-control": cacheFor(rel),
      "accept-ranges": "bytes",
      ...base,
    };
    const range = parseRange(req.headers.range, size);
    if (range === "unsatisfiable") {
      res.writeHead(416, { ...headers, "content-range": `bytes */${size}` }).end();
      return;
    }
    const [start, end] = range ?? [0, size - 1];
    res.writeHead(range ? 206 : 200, {
      ...headers,
      "content-length": String(size === 0 ? 0 : end - start + 1),
      ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
    });
    if (method === "HEAD" || size === 0) {
      res.end();
      return;
    }
    // pipeline() closes the file when the client goes away mid-download; pipe() would not.
    pipeline(createReadStream(full, { start, end }), res, () => {});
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
