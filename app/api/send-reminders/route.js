import { createClient } from "@supabase/supabase-js";
import { runReminders } from "@/lib/reminder-run";
import { supabaseDao } from "@/lib/reminder-dao";

// This route runs server-side only, once a day, triggered by Vercel Cron (see vercel.json).
// It uses the SERVICE ROLE key, not the public anon key, because it needs to read across every
// organization's documents, which normal RLS policies deliberately block.
//
// The client is created INSIDE the handler (not at module load time) so the app can still build and
// deploy before SUPABASE_SERVICE_ROLE_KEY is configured in Vercel. Reminders simply won't send until
// that env variable is added, but nothing else breaks in the meantime.
//
// Add ?dry=1 to the address to see what WOULD be sent, without sending or saving anything.

export const maxDuration = 300;

// Hands one email to Resend and reports exactly what it answered, so the run can act on it.
async function sendEmail({ to, subject, html, idempotencyKey }) {
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        from: "Rule Watch Reminders <reminders@rulewatch.in>",
        to,
        subject,
        html,
      }),
    });
    let body = null;
    try { body = await res.json(); } catch (e) { body = null; }
    const ra = parseInt(res.headers.get("retry-after") || "", 10);
    return { status: res.status, body, retryAfter: Number.isFinite(ra) ? ra : undefined };
  } catch (e) {
    return { networkError: e.message };
  }
}

export async function GET(request) {
  const authHeader = request.headers.get("authorization");
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  if (!process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.RESEND_API_KEY) {
    return Response.json({ skipped: true, reason: "Reminder env variables not configured yet — see DEPLOYMENT_GUIDE.md section 8." });
  }

  const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY
  );

  const dryRun = new URL(request.url).searchParams.get("dry") === "1";
  const summary = await runReminders({ dao: supabaseDao(supabaseAdmin), sendEmail, dryRun });
  return Response.json(summary, { status: summary.error ? 500 : 200 });
}
