// The daily reminder run. It talks to the database through `dao` and to the email service through
// `sendEmail`, both handed in, so the whole flow can be tested without either.
import {
  CATCHUP_DAYS, MAX_ATTEMPTS, RETRY_MAX_AGE_DAYS, STALE_PENDING_MINUTES,
  dayNumber, dayString, todayNumber, dueStages, sendKey, classifySend,
  buildEmails, emailSubject, emailHtml, idempotencyKey, docPath, normalizeRecipients,
} from "./reminder-logic.js";

const PAGE = 1000;
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runReminders({ dao, sendEmail, now = new Date(), dryRun = false, sleep = defaultSleep, throttleMs = 550, budgetMs = 270000 }) {
  const started = Date.now();
  const todayN = todayNumber(now);
  const todayStr = dayString(todayN);
  const nowIso = now.toISOString();
  const staleCutoff = new Date(now.getTime() - STALE_PENDING_MINUTES * 60000).toISOString();
  const tooOldCutoff = new Date(now.getTime() - RETRY_MAX_AGE_DAYS * 86400000).toISOString();

  let liveFromN = todayN;
  let runId = null;
  const summary = {
    dryRun, today: todayStr, liveFrom: todayStr, documentsChecked: 0, newReminders: 0, retries: 0,
    emailsSent: 0, emailsFailed: 0, emailsGaveUp: 0, notAttempted: 0, gaveUpStale: 0, skippedLockedOrOverLimit: 0, note: null,
  };
  const finish = async () => {
    if (!runId) return;
    try {
      await dao.updateRun(runId, {
        finished_at: new Date().toISOString(), documents_checked: summary.documentsChecked,
        emails_sent: summary.emailsSent, emails_failed: summary.emailsFailed, emails_gave_up: summary.emailsGaveUp,
        not_attempted: summary.notAttempted, note: summary.note,
      });
    } catch (e) { summary.note = `${summary.note ? summary.note + "; " : ""}could not save the run summary: ${e.message}`; }
  };

  try {
    // Catch-up only reaches back to the first real run, so switching this on never re-sends old reminders.
    const firstReal = await dao.firstRealRunDate();
    if (firstReal) liveFromN = dayNumber(firstReal);
    summary.liveFrom = dayString(liveFromN);
    if (!dryRun) runId = await dao.insertRun({ started_at: nowIso, dry_run: false });

    // 1. Read every document with an expiry date, a thousand at a time, and see which stages are due.
    const candidates = [];
    for (let from = 0; ; from += PAGE) {
      const page = await dao.fetchDocumentsPage(from, from + PAGE - 1);
      summary.documentsChecked += page.length;
      for (const doc of page) {
        for (const s of dueStages(doc.expiry_date, todayN, liveFromN)) candidates.push({ doc, ...s });
      }
      if (page.length < PAGE) break;
    }

    // 2. Reminders that failed earlier and are due another try.
    const retryRows = await dao.fetchRetryable(staleCutoff);
    const retryDocs = new Map((await dao.fetchDocumentsByIds([...new Set(retryRows.map((r) => r.document_id))])).map((d) => [d.id, d]));

    // 3. Which customers are active, and who gets each category's reminders.
    const orgIds = [...new Set([...candidates.map((c) => c.doc.org_id), ...[...retryDocs.values()].map((d) => d.org_id)])];
    const orgStatus = await dao.fetchOrgStatuses(orgIds);
    const isLive = (orgId) => { const s = orgStatus.get(orgId); return !!(s && s.active && !s.over); };
    const categoryIds = [...new Set([...candidates.map((c) => c.doc.category_id), ...[...retryDocs.values()].map((d) => d.category_id)])];
    const recipients = normalizeRecipients(await dao.fetchRecipients(categoryIds));

    // 4. New reminders: one per document stage per recipient, skipping any already recorded.
    const existing = new Set((await dao.fetchSendRows([...new Set(candidates.map((c) => c.doc.id))])).map((r) => sendKey(r.document_id, r.expiry_date, r.threshold_days, r.recipient_email)));
    const newItems = [];
    for (const c of candidates) {
      if (!isLive(c.doc.org_id)) { summary.skippedLockedOrOverLimit++; continue; }
      for (const email of recipients.get(c.doc.category_id) || []) {
        if (existing.has(sendKey(c.doc.id, c.doc.expiry_date, c.threshold, email))) continue;
        newItems.push({ documentId: c.doc.id, expiry: String(c.doc.expiry_date).slice(0, 10), threshold: c.threshold, email, categoryId: c.doc.category_id, name: c.doc.name, path: docPath(c.doc), daysLeft: c.daysLeft, attempts: 0, rowId: null });
      }
    }

    // 5. Retries: drop the ones that no longer make sense, keep the rest.
    const retryItems = [];
    const giveUp = new Map(); // reason -> row ids
    const noteGiveUp = (reason, row) => { if (!giveUp.has(reason)) giveUp.set(reason, []); giveUp.get(reason).push(row.id); };
    for (const row of retryRows) {
      const doc = retryDocs.get(row.document_id);
      if (!doc) { noteGiveUp("document no longer exists", row); continue; }
      if (String(doc.expiry_date).slice(0, 10) !== String(row.expiry_date).slice(0, 10)) { noteGiveUp("document's expiry date changed since", row); continue; }
      if (new Date(row.created_at) < new Date(tooOldCutoff)) { noteGiveUp("still failing after 7 days", row); continue; }
      if (dayNumber(doc.expiry_date) < todayN) { noteGiveUp("document has already expired", row); continue; }
      if (!(recipients.get(doc.category_id) || []).includes(row.recipient_email)) { noteGiveUp("recipient was removed", row); continue; }
      if (!isLive(doc.org_id)) continue; // locked or over its limit: leave it for a later run
      retryItems.push({ documentId: doc.id, expiry: String(doc.expiry_date).slice(0, 10), threshold: row.threshold_days, email: row.recipient_email, categoryId: doc.category_id, name: doc.name, path: docPath(doc), daysLeft: dayNumber(doc.expiry_date) - todayN, attempts: row.attempts, rowId: row.id });
    }
    for (const [reason, ids] of giveUp) {
      summary.gaveUpStale += ids.length;
      if (!dryRun) await dao.markRows(ids, { status: "gave_up", last_error: reason });
    }
    summary.newReminders = newItems.length;
    summary.retries = retryItems.length;

    // Dry run: report what would be sent, change nothing.
    if (dryRun) {
      const groups = buildEmails([...newItems, ...retryItems]);
      summary.emailsWouldSend = groups.length;
      summary.preview = groups.slice(0, 50).map((g) => ({ to: g.email, documents: g.items.map((i) => ({ name: i.name, stage: i.threshold, daysLeft: i.daysLeft, retry: i.rowId !== null })) }));
      return summary;
    }

    // 6. Claim what we are about to send, so a second run at the same moment cannot send it too.
    let toSend = [];
    if (newItems.length) {
      const claimed = await dao.claimNew(newItems.map((i) => ({ document_id: i.documentId, expiry_date: i.expiry, threshold_days: i.threshold, recipient_email: i.email, status: "pending", attempts: 0, last_attempt_at: nowIso })));
      const byKey = new Map(newItems.map((i) => [sendKey(i.documentId, i.expiry, i.threshold, i.email), i]));
      for (const row of claimed) {
        const item = byKey.get(sendKey(row.document_id, row.expiry_date, row.threshold_days, row.recipient_email));
        if (item) { item.rowId = row.id; toSend.push(item); }
      }
    }
    if (retryItems.length) {
      const claimed = await dao.claimRetries(retryItems.map((i) => i.rowId), nowIso, staleCutoff);
      const ok = new Set(claimed.map((r) => r.id));
      toSend.push(...retryItems.filter((i) => ok.has(i.rowId)));
    }

    // 7. Send one digest email per person (most urgent first), checking the answer to every one.
    let stopReason = null;
    let sentAny = false;
    const mark = async (items, fields, bump) => {
      const byAttempts = new Map();
      for (const i of items) { const a = bump ? i.attempts + 1 : i.attempts; if (!byAttempts.has(a)) byAttempts.set(a, []); byAttempts.get(a).push(i.rowId); }
      for (const [attempts, ids] of byAttempts) await dao.markRows(ids, { ...fields, attempts });
    };

    for (const group of buildEmails(toSend)) {
      if (stopReason || Date.now() - started > budgetMs) {
        const why = stopReason || "run time limit reached";
        await mark(group.items, { status: "failed", last_error: `not sent: ${why}; will be tried again`, last_attempt_at: new Date().toISOString() }, false);
        summary.notAttempted += 1;
        continue;
      }
      if (sentAny) await sleep(throttleMs);
      sentAny = true;

      const payload = { to: group.email, subject: emailSubject(group.items, group.part, group.parts), html: emailHtml(group.items, group.part, group.parts), idempotencyKey: idempotencyKey(todayStr, group) };
      let result = classifySend(await sendEmail(payload));
      if (result.kind === "retry") {
        await sleep(Math.min((result.retryAfter || 2) * 1000, 5000));
        result = classifySend(await sendEmail(payload));
      }

      const at = new Date().toISOString();
      if (result.kind === "ok") {
        await mark(group.items, { status: "sent", provider_id: result.providerId, last_error: null, last_attempt_at: at }, true);
        summary.emailsSent += 1;
      } else if (result.kind === "permanent") {
        await mark(group.items, { status: "gave_up", last_error: result.message, last_attempt_at: at }, true);
        summary.emailsGaveUp += 1;
      } else if (result.kind === "systemic") {
        await mark(group.items, { status: "failed", last_error: result.message, last_attempt_at: at }, false);
        summary.emailsFailed += 1;
        stopReason = `the email service refused us (${result.message})`;
      } else { // still failing after the quick retry, or our sending limit is used up
        const last = group.items.filter((i) => i.attempts + 1 >= MAX_ATTEMPTS);
        const more = group.items.filter((i) => i.attempts + 1 < MAX_ATTEMPTS);
        if (last.length) await mark(last, { status: "gave_up", last_error: result.message, last_attempt_at: at }, true);
        if (more.length) await mark(more, { status: "failed", last_error: result.message, last_attempt_at: at }, true);
        if (more.length) summary.emailsFailed += 1; else summary.emailsGaveUp += 1;
        if (result.kind === "quota") stopReason = `email sending limit reached (${result.message})`;
      }
    }
    if (stopReason) summary.note = stopReason;
    return summary;
  } catch (e) {
    summary.note = `run stopped by an error: ${e.message}`;
    summary.error = true;
    return summary;
  } finally {
    await finish();
  }
}
