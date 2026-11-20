import { createHash, randomBytes, randomUUID } from "node:crypto";
import { type DB, now } from "./db.ts";
import { bad, notFound } from "./errors.ts";
import type { Resolver } from "./lnaddress.ts";

export const CATEGORIES = [
  "animals",
  "arts",
  "education",
  "environment",
  "health",
  "hunger",
  "housing",
  "human-rights",
  "disaster-relief",
  "community",
  "other",
] as const;

export type CharityStatus = "pending" | "approved" | "rejected" | "suspended";

export type Application = {
  name: string;
  mission: string;
  website: string;
  email: string;
  lightningAddress: string;
  taxId?: string;
  category?: string;
  imageUrl?: string;
};

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

function text(v: unknown, field: string, min: number, max: number): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (s.length < min) throw bad(`${field} is required${min > 1 ? ` (at least ${min} characters)` : ""}`);
  if (s.length > max) throw bad(`${field} must be at most ${max} characters`);
  return s;
}

function optionalText(v: unknown, field: string, max: number): string | null {
  if (v === undefined || v === null || v === "") return null;
  return text(v, field, 1, max);
}

function httpsUrl(v: unknown, field: string, required: boolean): string | null {
  const s = required ? text(v, field, 1, 500) : optionalText(v, field, 500);
  if (s === null) return null;
  let u: URL;
  try {
    u = new URL(s.includes("://") ? s : `https://${s}`);
  } catch {
    throw bad(`${field} must be a valid URL`);
  }
  if (u.protocol !== "https:") throw bad(`${field} must use https`);
  return u.toString();
}

/** Public view of an approved charity, as the app shows it on a card. */
export function publicCharity(r: any) {
  return {
    id: r.id,
    name: r.name,
    mission: r.mission,
    website: r.website,
    category: r.category,
    imageUrl: r.image_url,
  };
}

/** Full view for admins reviewing the queue. */
export function adminCharity(r: any) {
  return {
    ...publicCharity(r),
    email: r.email,
    taxId: r.tax_id,
    lightningAddress: r.lightning_address,
    lnMinSendableMsat: r.ln_min_sendable_msat,
    lnMaxSendableMsat: r.ln_max_sendable_msat,
    status: r.status,
    reviewNote: r.review_note,
    createdAt: r.created_at,
    reviewedAt: r.reviewed_at,
  };
}

export class Charities {
  db: DB;
  resolve: Resolver;

  constructor(db: DB, resolve: Resolver) {
    this.db = db;
    this.resolve = resolve;
  }

  async apply(input: any) {
    const app: Application = {
      name: text(input?.name, "name", 2, 120),
      mission: text(input?.mission, "mission", 20, 600),
      website: httpsUrl(input?.website, "website", true) as string,
      email: text(input?.email, "email", 3, 200),
      lightningAddress: text(input?.lightningAddress, "lightning address", 3, 200),
      taxId: optionalText(input?.taxId, "tax ID", 40) ?? undefined,
      category: optionalText(input?.category, "category", 40) ?? undefined,
      imageUrl: httpsUrl(input?.imageUrl, "image URL", false) ?? undefined,
    };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(app.email)) throw bad("email must be a valid address");
    if (app.category && !(CATEGORIES as readonly string[]).includes(app.category)) throw bad("unknown category");

    // Prove the address can actually receive before it reaches the queue.
    const ln = await this.resolve(app.lightningAddress);

    const dup = this.db
      .prepare(`SELECT id FROM charities WHERE lightning_address = ? AND status IN ('pending', 'approved')`)
      .get(ln.address);
    if (dup) throw bad("an application with this lightning address is already pending or approved");

    const id = randomUUID();
    const statusToken = randomBytes(24).toString("base64url");
    this.db
      .prepare(
        `INSERT INTO charities (id, name, mission, website, email, tax_id, category, image_url,
           lightning_address, ln_min_sendable_msat, ln_max_sendable_msat, status_token_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        app.name,
        app.mission,
        app.website,
        app.email,
        app.taxId ?? null,
        app.category ?? null,
        app.imageUrl ?? null,
        ln.address,
        ln.minSendableMsat,
        ln.maxSendableMsat,
        hash(statusToken),
        now(),
      );
    return { id, statusToken, status: "pending" as CharityStatus };
  }

  /** What an applicant sees on their status page. */
  status(id: string, token: string) {
    const r: any = this.db.prepare(`SELECT * FROM charities WHERE id = ?`).get(id);
    if (!r || r.status_token_hash !== hash(String(token ?? ""))) throw notFound("application not found");
    return {
      id: r.id,
      name: r.name,
      lightningAddress: r.lightning_address,
      status: r.status as CharityStatus,
      reviewNote: r.review_note,
      createdAt: r.created_at,
      reviewedAt: r.reviewed_at,
    };
  }

  get(id: string) {
    return this.db.prepare(`SELECT * FROM charities WHERE id = ?`).get(id) as any;
  }

  listApproved() {
    return this.db
      .prepare(`SELECT * FROM charities WHERE status = 'approved' ORDER BY reviewed_at DESC`)
      .all()
      .map(publicCharity);
  }

  listForAdmin(status: string) {
    const rows =
      status === "all"
        ? this.db.prepare(`SELECT * FROM charities ORDER BY created_at DESC`).all()
        : this.db.prepare(`SELECT * FROM charities WHERE status = ? ORDER BY created_at ASC`).all(status);
    return rows.map(adminCharity);
  }

  async review(id: string, decision: unknown, note: unknown) {
    const r = this.get(id);
    if (!r) throw notFound("charity not found");
    const next: Record<string, CharityStatus> = { approve: "approved", reject: "rejected", suspend: "suspended" };
    const status = next[String(decision)];
    if (!status) throw bad('decision must be "approve", "reject" or "suspend"');
    const reviewNote = optionalText(note, "note", 1000);

    let min = r.ln_min_sendable_msat;
    let max = r.ln_max_sendable_msat;
    if (status === "approved") {
      // Addresses go stale; check it still resolves before money can flow to it.
      const ln = await this.resolve(r.lightning_address);
      min = ln.minSendableMsat;
      max = ln.maxSendableMsat;
    }
    this.db
      .prepare(
        `UPDATE charities SET status = ?, review_note = ?, reviewed_at = ?,
           ln_min_sendable_msat = ?, ln_max_sendable_msat = ? WHERE id = ?`,
      )
      .run(status, reviewNote, now(), min, max, id);
    return adminCharity(this.get(id));
  }
}
