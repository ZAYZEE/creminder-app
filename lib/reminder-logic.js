// Reminder rules and helpers. No database or network calls in this file, so it can be tested on its own.
import { createHash } from "node:crypto";

export const THRESHOLDS = [90, 60, 45, 30, 15, 7, 1]; // days before expiry
export const CATCHUP_DAYS = 3;         // a reminder missed on its day is still sent for up to this many days
export const MAX_ATTEMPTS = 3;         // tries per reminder before we give up and flag it
export const RETRY_MAX_AGE_DAYS = 7;   // a reminder still failing after this long is given up
export const STALE_PENDING_MINUTES = 30; // a claimed reminder with no result after this long is treated as failed

const DAY = 86400000;

// "2027-03-01" (or a timestamp starting with it) -> whole day number since 1970
export function dayNumber(value) {
  const [y, m, d] = String(value).slice(0, 10).split("-").map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / DAY);
}
export function dayString(n) {
  return new Date(n * DAY).toISOString().slice(0, 10);
}
export function todayNumber(now = new Date()) {
  return dayNumber(now.toISOString());
}

// Which reminder stages are due today for a document expiring on `expiry`?
// A stage is due on its own day, and for CATCHUP_DAYS afterwards if it was missed.
// `liveFrom` stops the very first run from sending stages that fell due before it started.
export function dueStages(expiry, today, liveFrom) {
  const e = dayNumber(expiry);
  const daysLeft = e - today;
  if (daysLeft < 0) return []; // already expired: no reminders (decision pending)
  const earliest = Math.max(today - CATCHUP_DAYS, liveFrom);
  const stages = [];
  for (const t of THRESHOLDS) {
    const dueDay = e - t;
    if (dueDay <= today && dueDay >= earliest) stages.push({ threshold: t, daysLeft });
  }
  return stages;
}

export function sendKey(documentId, expiry, threshold, email) {
  return `${documentId}|${String(expiry).slice(0, 10)}|${threshold}|${email}`;
}

// What did the email service say? Turns its answer into one of:
//  ok         the email was accepted
//  retry      a temporary problem (busy, down, network): try again
//  permanent  this email can never work as sent (bad address and similar)
//  quota      our daily or monthly sending allowance is used up: stop for now
//  systemic   our key or sending domain is refused: stop for now
export function classifySend({ networkError, status, body, retryAfter }) {
  if (networkError) return { kind: "retry", message: `network error: ${networkError}` };
  const name = body && body.name ? body.name : "";
  const message = (body && body.message) || "";
  const label = `${status}${name ? " " + name : ""}${message ? ": " + message : ""}`;
  if (status >= 200 && status < 300) return { kind: "ok", providerId: body && body.id ? body.id : null };
  if (status === 429) {
    if (name === "daily_quota_exceeded" || name === "monthly_quota_exceeded") return { kind: "quota", message: label };
    return { kind: "retry", message: label, retryAfter };
  }
  if (status >= 500 || status === 409) return { kind: "retry", message: label, retryAfter };
  if (status === 401 || status === 403) return { kind: "systemic", message: label };
  return { kind: "permanent", message: label };
}

export function groupByRecipient(items) {
  const groups = new Map();
  for (const it of items) {
    const key = `${it.categoryId}|${it.email}`;
    if (!groups.has(key)) groups.set(key, { categoryId: it.categoryId, email: it.email, items: [] });
    groups.get(key).items.push(it);
  }
  return [...groups.values()];
}

export function emailSubject(items) {
  return `${items.length} document${items.length !== 1 ? "s" : ""} expiring soon`;
}

export function emailHtml(items) {
  const rows = items
    .map((d) => {
      const label = d.daysLeft <= 0 ? "expires today" : `expires in ${d.daysLeft} day${d.daysLeft !== 1 ? "s" : ""}`;
      return `<tr><td style="padding:8px 12px;border-bottom:1px solid #E4E2D8;">${d.name}</td><td style="padding:8px 12px;border-bottom:1px solid #E4E2D8;color:#6B7280;font-size:13px;">${d.path}</td><td style="padding:8px 12px;border-bottom:1px solid #E4E2D8;color:#B5750A;font-weight:600;">${label}</td></tr>`;
    })
    .join("");
  return `
      <div style="font-family:sans-serif;max-width:600px;">
        <h2 style="color:#16232E;">Documents needing attention</h2>
        <p style="color:#6B7280;">The following ${items.length} document${items.length !== 1 ? "s" : ""} ${items.length !== 1 ? "are" : "is"} approaching expiry:</p>
        <table style="width:100%;border-collapse:collapse;margin-top:12px;">
          <thead><tr style="text-align:left;background:#FAFAF7;"><th style="padding:8px 12px;">Document</th><th style="padding:8px 12px;">Where</th><th style="padding:8px 12px;">Status</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
}

// Same email sent twice (for example if a run is repeated) is delivered once.
export function idempotencyKey(todayStr, group) {
  const body = group.items.map((i) => `${i.documentId}:${i.expiry}:${i.threshold}`).sort().join(",");
  const hash = createHash("sha256").update(`${todayStr}|${group.categoryId}|${group.email}|${body}`).digest("hex").slice(0, 40);
  return `rw-${todayStr}-${hash}`;
}

export function docPath(doc) {
  const cat = doc.document_categories;
  const rec = cat && cat.records;
  const type = rec && rec.record_types;
  return `${(type && type.name) || ""} → ${(rec && rec.name) || ""} → ${(cat && cat.name) || ""}`;
}

// Recipient lists: trimmed, lower-case, no blanks, no repeats.
export function normalizeRecipients(map) {
  const out = new Map();
  for (const [category, list] of map) {
    const clean = [...new Set((list || []).map((e) => String(e || "").trim().toLowerCase()).filter(Boolean))];
    if (clean.length) out.set(category, clean);
  }
  return out;
}
