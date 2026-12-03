// Reminder settings, event logging, and 1-click unsubscribe.
// All actions are POST with an { action } discriminator (same pattern as journal.js).
// The "unsubscribe" action is intentionally unauthenticated — it is verified by HMAC.

const { json, preflight, getSupabase, getAuthedEmail } = require("./lib/common");
const crypto = require("crypto");

const ALLOWED_EVENTS = new Set([
  "app_opened", "reminder_sent", "reminder_clicked",
  "reflection_started", "reminder_updated", "reminder_paused",
]);

function unsubToken(email) {
  const secret = process.env.REMINDER_UNSUBSCRIBE_SECRET || "dev-secret-change-in-prod";
  return crypto.createHmac("sha256", secret).update(email).digest("hex").slice(0, 32);
}

exports.handler = async function (event) {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== "POST") return json(405, { error: "Method not allowed" });

  let body;
  try { body = JSON.parse(event.body || "{}"); } catch (e) { return json(400, { error: "Invalid JSON" }); }

  const { action } = body;
  const db = getSupabase();

  // ── unsubscribe — HMAC-verified, no JWT required ───────────────────────────
  if (action === "unsubscribe") {
    const { token, email } = body;
    if (!token || !email) return json(400, { error: "token and email required" });
    const norm = (email || "").trim().toLowerCase();
    if (token !== unsubToken(norm)) return json(403, { error: "Invalid token" });
    await db.from("subscribers").update({ reminder_enabled: false }).eq("email", norm);
    await db.from("user_events").insert({
      user_email: norm, event: "reminder_paused", meta: { source: "email_unsubscribe" },
    });
    return json(200, { ok: true });
  }

  // All other actions require auth ───────────────────────────────────────────
  const email = await getAuthedEmail(event);
  if (!email) return json(401, { error: "Not authenticated" });

  // ── settings_get ───────────────────────────────────────────────────────────
  if (action === "settings_get") {
    const { data: sub } = await db
      .from("subscribers")
      .select("reminder_enabled, reminder_frequency, reminder_hour, reminder_tz")
      .eq("email", email)
      .maybeSingle();
    return json(200, {
      reminder_enabled:   sub?.reminder_enabled   ?? false,
      reminder_frequency: sub?.reminder_frequency ?? "daily",
      reminder_hour:      sub?.reminder_hour      ?? 8,
      reminder_tz:        sub?.reminder_tz        ?? null,
    });
  }

  // ── settings_save ──────────────────────────────────────────────────────────
  if (action === "settings_save") {
    const { reminder_enabled, reminder_frequency, reminder_hour, reminder_tz } = body;
    const updates = {};
    if (reminder_enabled  !== undefined) updates.reminder_enabled   = reminder_enabled;
    if (reminder_frequency !== undefined) updates.reminder_frequency = reminder_frequency;
    if (reminder_hour      !== undefined) updates.reminder_hour      = reminder_hour;
    if (reminder_tz        !== undefined) updates.reminder_tz        = reminder_tz;
    if (Object.keys(updates).length === 0) return json(400, { error: "Nothing to update" });

    const { error } = await db
      .from("subscribers")
      .upsert({ email, ...updates }, { onConflict: "email" });
    if (error) return json(500, { error: error.message });

    const evtName = reminder_enabled === false ? "reminder_paused" : "reminder_updated";
    await db.from("user_events").insert({
      user_email: email, event: evtName,
      meta: { reminder_hour, reminder_frequency, reminder_tz },
    });
    return json(200, { ok: true });
  }

  // ── log_event ──────────────────────────────────────────────────────────────
  if (action === "log_event") {
    const { event: evtName, meta } = body;
    if (!ALLOWED_EVENTS.has(evtName)) return json(400, { error: "Unknown event" });
    await db.from("user_events").insert({ user_email: email, event: evtName, meta: meta || null });
    return json(200, { ok: true });
  }

  return json(400, { error: "Unknown action" });
};
