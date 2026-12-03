// Hourly scheduled function: sends daily micro-reflection reminder emails.
// Schedule is set in netlify.toml: [functions."send-reminders"] schedule = "@hourly"
//
// Suppression rules (all must pass to send):
//   1. reminder_frequency = 'weekdays' → skip Sat/Sun in user's local tz
//   2. current local hour in user's tz must match reminder_hour
//   3. last_reminder_at must be > 20 hours ago (duplicate guard)
//   4. no journal_entries row created_at OR updated_at >= local midnight today

const { getSupabase } = require("./lib/common");
const crypto = require("crypto");
const { Resend } = require("resend");

// Identical to the frontend constant — index must stay in sync with ?prompt=N links.
const RITUAL_PROMPTS = [
  "What has been taking up the most space in your head today?",         // 0
  "Is there something you already know but keep second-guessing?",       // 1
  "What would you choose today if nobody else had an opinion?",          // 2
  "What is something you genuinely want today?",                         // 3
  "Have you agreed to anything today that you didn't actually want to do?", // 4
  "Is there something you're avoiding because it might feel uncomfortable?", // 5
  "What are you looking forward to today?",                              // 6
  "What do you realistically have the capacity for today?",              // 7
];

function unsubToken(email) {
  const secret = process.env.REMINDER_UNSUBSCRIBE_SECRET || "dev-secret-change-in-prod";
  return crypto.createHmac("sha256", secret).update(email).digest("hex").slice(0, 32);
}

// Returns the UTC timestamp for midnight of "today" in the given IANA timezone.
// Uses the current moment's offset — accurate within ~1 hr of DST transitions,
// which is acceptable for a daily suppression check.
function localMidnightUTC(tz) {
  const now = new Date();
  // Today's date string in the target tz ("YYYY-MM-DD")
  const localDateStr = now.toLocaleDateString("en-CA", { timeZone: tz });

  // Measure the tz offset right now: difference between local hour and UTC hour.
  const localTimeParts = now
    .toLocaleTimeString("en-US", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false })
    .split(":")
    .map(Number);
  const localHourFrac = localTimeParts[0] + localTimeParts[1] / 60;
  const utcHourFrac   = now.getUTCHours() + now.getUTCMinutes() / 60;

  // Clamp offset to [-12, +12]
  let offset = localHourFrac - utcHourFrac;
  if (offset >  12) offset -= 24;
  if (offset < -12) offset += 24;

  // UTC midnight of that local date, shifted by -offset to get local midnight in UTC.
  // e.g. UTC-8 → offset=-8 → localMidnight = utcMidnight + 8h = 08:00 UTC ✓
  // e.g. UTC+5:30 → offset=5.5 → localMidnight = utcMidnight - 5.5h = prev-day 18:30 UTC ✓
  const utcMidnight = new Date(`${localDateStr}T00:00:00Z`);
  return new Date(utcMidnight.getTime() - offset * 3_600_000);
}

// Returns the current local hour (0–23) in the given IANA timezone.
function localHourNow(tz) {
  const h = parseInt(
    new Date().toLocaleTimeString("en-US", { timeZone: tz, hour: "2-digit", hour12: false }),
    10,
  );
  return isNaN(h) ? new Date().getUTCHours() : h;
}

// Returns "Sat", "Sun", etc. for today in the given timezone.
function localWeekdayNow(tz) {
  return new Date().toLocaleDateString("en-US", { timeZone: tz, weekday: "short" });
}

// Returns day-of-year (1–366) for today in the given timezone (used to pick prompt index).
function localDayOfYear(tz) {
  const localDateStr = new Date().toLocaleDateString("en-CA", { timeZone: tz });
  const yearStart    = new Date(`${localDateStr.slice(0, 4)}-01-01T00:00:00Z`);
  const today        = new Date(`${localDateStr}T00:00:00Z`);
  return Math.floor((today - yearStart) / 86_400_000) + 1;
}

exports.handler = async function () {
  const db     = getSupabase();
  const resend = new Resend(process.env.RESEND_API_KEY);
  const appUrl = (process.env.URL || "https://she-already-knows.netlify.app").replace(/\/$/, "");
  const fromDomain = process.env.RESEND_FROM_DOMAIN || "mail.shealreadyknows.com";

  const { data: subs, error } = await db
    .from("subscribers")
    .select("email, name, reminder_enabled, reminder_frequency, reminder_hour, reminder_tz, last_reminder_at")
    .eq("reminder_enabled", true);

  if (error) {
    console.error("send-reminders: fetch error", error.message);
    return { statusCode: 500 };
  }

  let sent = 0, skipped = 0;

  for (const row of subs || []) {
    try {
      const tz = row.reminder_tz || "UTC";

      // 1. Skip weekends when frequency is weekdays-only
      if (row.reminder_frequency === "weekdays") {
        const wd = localWeekdayNow(tz);
        if (wd === "Sat" || wd === "Sun") { skipped++; continue; }
      }

      // 2. Only send during the user's chosen local hour
      if (localHourNow(tz) !== row.reminder_hour) { skipped++; continue; }

      // 3. Duplicate guard: skip if already sent within the last 20 hours
      if (row.last_reminder_at) {
        const hoursSinceLast = (Date.now() - new Date(row.last_reminder_at).getTime()) / 3_600_000;
        if (hoursSinceLast < 20) { skipped++; continue; }
      }

      // 4. Skip if the user already reflected today (created_at OR updated_at >= local midnight)
      const todayMidnight = localMidnightUTC(tz);
      const { data: todayEntry } = await db
        .from("journal_entries")
        .select("id")
        .eq("user_email", row.email)
        .is("deleted_at", null)
        .or(`created_at.gte.${todayMidnight.toISOString()},updated_at.gte.${todayMidnight.toISOString()}`)
        .limit(1)
        .maybeSingle();

      if (todayEntry) { skipped++; continue; }

      // 5. Pick today's rotating prompt
      const idx        = localDayOfYear(tz) % RITUAL_PROMPTS.length;
      const prompt     = RITUAL_PROMPTS[idx];
      const deepLink   = `${appUrl}/?prompt=${idx}&utm_source=reminder`;
      const unsubLink  = `${appUrl}/?unsubscribe=${unsubToken(row.email)}&email=${encodeURIComponent(row.email)}`;
      const firstName  = (row.name || "").split(" ")[0] || "Hey";

      // 6. Send via Resend
      await resend.emails.send({
        from:    `She Already Knows <reminders@${fromDomain}>`,
        to:      row.email,
        subject: prompt,
        html:    buildEmailHtml(firstName, prompt, deepLink, unsubLink),
      });

      // 7. Record send
      await db.from("subscribers")
        .update({ last_reminder_at: new Date().toISOString() })
        .eq("email", row.email);
      await db.from("user_events").insert({
        user_email: row.email, event: "reminder_sent", meta: { prompt_index: idx },
      });

      sent++;
    } catch (err) {
      console.error(`send-reminders: failed for ${row.email}:`, err.message);
    }
  }

  console.log(`send-reminders complete — sent: ${sent}, skipped: ${skipped}`);
  return { statusCode: 200 };
};

function buildEmailHtml(firstName, prompt, deepLink, unsubLink) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
</head>
<body style="margin:0;padding:0;background:#0E0B08;font-family:Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0">
    <tr><td align="center" style="padding:48px 24px;">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;">
        <tr><td>
          <p style="font-size:22px;text-align:center;color:#C8A882;margin:0 0 28px;">✦</p>
          <p style="font-size:11px;color:rgba(200,168,130,0.6);letter-spacing:2.5px;text-transform:uppercase;margin:0 0 20px;">A moment for you, ${firstName}</p>
          <p style="font-size:21px;color:#F5EFE6;line-height:1.55;font-style:italic;margin:0 0 36px;border-left:2px solid rgba(200,168,130,0.3);padding-left:20px;">"${prompt}"</p>
          <table cellpadding="0" cellspacing="0" width="100%">
            <tr><td align="center" style="padding-bottom:40px;">
              <a href="${deepLink}" style="display:inline-block;background:#C8A882;color:#1A1510;text-decoration:none;font-size:12px;letter-spacing:2.5px;text-transform:uppercase;font-weight:700;padding:14px 32px;border-radius:100px;">She's ready to listen →</a>
            </td></tr>
          </table>
          <p style="font-size:11px;color:rgba(245,239,230,0.25);text-align:center;margin:0;line-height:2;">
            You asked for a daily nudge to come back to yourself.<br>
            <a href="${unsubLink}" style="color:rgba(200,168,130,0.4);text-decoration:underline;">Pause reminders</a>
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}
