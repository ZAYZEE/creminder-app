// Reads and writes the database for the reminder run, using the server-side (service) connection.
import { dayNumber } from "./reminder-logic.js";

const DOC_COLUMNS = "id, name, expiry_date, category_id, org_id, document_categories ( name, records ( name, record_types ( name ) ) )";
const ROW_COLUMNS = "id, document_id, expiry_date, threshold_days, recipient_email, status, attempts, created_at";
const CHUNK = 150;

const chunks = (list) => { const out = []; for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK)); return out; };
const must = ({ data, error }, what) => { if (error) throw new Error(`${what}: ${error.message}`); return data || []; };

export function supabaseDao(supabase) {
  return {
    async firstRealRunDate() {
      const rows = must(await supabase.from("reminder_runs").select("started_at").eq("dry_run", false).order("started_at", { ascending: true }).limit(1), "reading earlier runs");
      return rows[0] ? rows[0].started_at : null;
    },
    async insertRun(row) {
      const { data, error } = await supabase.from("reminder_runs").insert(row).select("id").single();
      if (error) throw new Error(`starting the run record: ${error.message}`);
      return data.id;
    },
    async updateRun(id, fields) {
      must(await supabase.from("reminder_runs").update(fields).eq("id", id).select("id"), "saving the run record");
    },
    async fetchDocumentsPage(from, to) {
      return must(await supabase.from("documents").select(DOC_COLUMNS).not("expiry_date", "is", null).order("id", { ascending: true }).range(from, to), "reading documents");
    },
    async fetchDocumentsByIds(ids) {
      const out = [];
      for (const c of chunks(ids)) out.push(...must(await supabase.from("documents").select(DOC_COLUMNS).in("id", c), "reading documents to retry"));
      return out;
    },
    async fetchOrgStatuses(orgIds) {
      const map = new Map();
      for (const id of orgIds) {
        const a = await supabase.rpc("org_is_active", { check_org_id: id });
        const o = await supabase.rpc("org_over_limit", { check_org_id: id });
        if (a.error) throw new Error(`checking account status: ${a.error.message}`);
        if (o.error) throw new Error(`checking account limit: ${o.error.message}`);
        map.set(id, { active: !!a.data, over: !!o.data });
      }
      return map;
    },
    async fetchRecipients(categoryIds) {
      const map = new Map();
      for (const c of chunks(categoryIds)) {
        for (const r of must(await supabase.from("category_recipients").select("category_id, email").in("category_id", c), "reading recipients")) {
          const email = String(r.email || "").trim().toLowerCase();
          if (!email) continue;
          if (!map.has(r.category_id)) map.set(r.category_id, []);
          if (!map.get(r.category_id).includes(email)) map.get(r.category_id).push(email);
        }
      }
      return map;
    },
    async fetchSendRows(documentIds) {
      const out = [];
      for (const c of chunks(documentIds)) out.push(...must(await supabase.from("reminder_sends").select(ROW_COLUMNS).in("document_id", c), "reading sent reminders"));
      return out;
    },
    async fetchRetryable(staleCutoff) {
      const failed = must(await supabase.from("reminder_sends").select(ROW_COLUMNS).eq("status", "failed").lt("attempts", 3).range(0, 999), "reading reminders to retry");
      const stale = must(await supabase.from("reminder_sends").select(ROW_COLUMNS).eq("status", "pending").lt("attempts", 3).lt("last_attempt_at", staleCutoff).range(0, 999), "reading stuck reminders");
      return [...failed, ...stale];
    },
    // Inserts new "pending" rows and returns only the ones this run actually created.
    async claimNew(rows) {
      const out = [];
      for (let i = 0; i < rows.length; i += 500) {
        out.push(...must(await supabase.from("reminder_sends").upsert(rows.slice(i, i + 500), { onConflict: "document_id,expiry_date,threshold_days,recipient_email", ignoreDuplicates: true }).select(ROW_COLUMNS), "recording reminders to send"));
      }
      return out;
    },
    // Takes a failed (or stuck) row back for another try, returning only the ones this run took.
    async claimRetries(ids, nowIso, staleCutoff) {
      const out = [];
      for (const c of chunks(ids)) {
        out.push(...must(await supabase.from("reminder_sends").update({ status: "pending", last_attempt_at: nowIso }).in("id", c).eq("status", "failed").select("id"), "claiming retries"));
        out.push(...must(await supabase.from("reminder_sends").update({ status: "pending", last_attempt_at: nowIso }).in("id", c).eq("status", "pending").lt("last_attempt_at", staleCutoff).select("id"), "claiming stuck reminders"));
      }
      return out;
    },
    async markRows(ids, fields) {
      for (const c of chunks(ids)) must(await supabase.from("reminder_sends").update(fields).in("id", c).select("id"), "saving reminder results");
    },
  };
}
