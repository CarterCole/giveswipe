import { createHash, randomBytes, randomUUID } from "node:crypto";
import { type DB, now } from "./db.ts";
import { type DomainVerifier, domainOf, instructions, newDomainToken } from "./domains.ts";
import { bad, HttpError, notFound } from "./errors.ts";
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
    /** Set only once the charity has proved it controls this domain. */
    verifiedDomain: r.domain_verified_at ? r.domain : null,
  };
}

function domainView(r: any) {
  return {
    domain: r.domain,
    domainVerified: Boolean(r.domain_verified_at),
    domainMethod: r.domain_method,
    domainVerifiedAt: r.domain_verified_at,
    domainCheckedAt: r.domain_checked_at,
    domainError: r.domain_error,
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
    ...domainView(r),
  };
}

export class Charities {
  db: DB;
  resolve: Resolver;
  verify: DomainVerifier;

  constructor(db: DB, resolve: Resolver, verify: DomainVerifier) {
    this.db = db;
    this.resolve = resolve;
    this.verify = verify;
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
    const domain = domainOf(app.website);
    const taken = this.db
      .prepare(`SELECT id FROM charities WHERE domain = ? AND status = 'approved' AND domain_verified_at IS NOT NULL`)
      .get(domain);
    if (taken) throw bad(`${domain} already belongs to an approved charity`);

    // Prove the address can actually receive before it reaches the queue.
    const ln = await this.resolve(app.lightningAddress);

    const dup = this.db
      .prepare(`SELECT id FROM charities WHERE lightning_address = ? AND status IN ('pending', 'approved')`)
      .get(ln.address);
    if (dup) throw bad("an application with this lightning address is already pending or approved");

    const id = randomUUID();
    const statusToken = randomBytes(24).toString("base64url");
    const domainToken = newDomainToken();
    this.db
      .prepare(
        `INSERT INTO charities (id, name, mission, website, email, tax_id, category, image_url,
           lightning_address, ln_min_sendable_msat, ln_max_sendable_msat, status_token_hash, created_at,
           domain, domain_token)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        domain,
        domainToken,
      );
    return {
      id,
      statusToken,
      status: "pending" as CharityStatus,
      verification: instructions(domain, app.website, domainToken),
    };
  }

  private owned(id: string, token: string) {
    const r: any = this.get(id);
    if (!r || r.status_token_hash !== hash(String(token ?? ""))) throw notFound("application not found");
    return r;
  }

  /** What an applicant sees on their status page. */
  status(id: string, token: string) {
    const r = this.owned(id, token);
    return {
      id: r.id,
      name: r.name,
      website: r.website,
      lightningAddress: r.lightning_address,
      status: r.status as CharityStatus,
      reviewNote: r.review_note,
      createdAt: r.created_at,
      reviewedAt: r.reviewed_at,
      ...domainView(r),
      verification: r.domain_token ? instructions(r.domain, r.website, r.domain_token) : null,
    };
  }

  /** Run the DNS / file / meta-tag checks and record the outcome. */
  async checkDomain(id: string) {
    const r = this.get(id);
    if (!r) throw notFound("charity not found");
    if (!r.domain || !r.domain_token) {
      // Applied before domain verification existed: issue a token now.
      r.domain = domainOf(r.website);
      r.domain_token = newDomainToken();
      this.db.prepare(`UPDATE charities SET domain = ?, domain_token = ? WHERE id = ?`).run(r.domain, r.domain_token, id);
    }
    const check = await this.verify(r.domain, r.website, r.domain_token);
    const t = now();
    if (check.verified) {
      this.db
        .prepare(
          `UPDATE charities SET domain_verified_at = COALESCE(domain_verified_at, ?), domain_method = ?,
             domain_checked_at = ?, domain_error = NULL WHERE id = ?`,
        )
        .run(t, check.method, t, id);
    } else {
      const why = check.attempts.map((a) => `${a.where}: ${a.result}`).join("; ");
      this.db
        .prepare(
          `UPDATE charities SET domain_verified_at = NULL, domain_method = NULL, domain_checked_at = ?, domain_error = ?
           WHERE id = ?`,
        )
        .run(t, why, id);
    }
    return check;
  }

  /** Applicant pressed "Check now" on their status page. */
  async verifyOwned(id: string, token: string) {
    this.owned(id, token);
    const check = await this.checkDomain(id);
    return { check, application: this.status(id, token) };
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
      // Domains change hands; it must still prove control at approval time.
      const check = await this.checkDomain(id);
      if (!check.verified) {
        throw new HttpError(409, `${this.get(id).domain} is not verified yet: ${this.get(id).domain_error}`);
      }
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
