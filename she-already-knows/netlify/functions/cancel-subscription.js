// Cancels a subscription through our own survey flow (reason + required
// feedback + follow-up consent) instead of Stripe's hosted portal, so every
// cancellation is captured. A paid/card-on-file subscription is cancelled at
// period end — they keep access through what they already paid for.
//
// Not everyone who reaches this screen has a live Stripe subscription, so the
// survey is always saved and the outcome depends on what Stripe actually says:
//   paid     live subscription -> set to cancel at period end
//   already  Stripe already shows it cancelled -> just sync our record
//   nocard   no live subscription (card-less guide trial, abandoned checkout)
//            -> nothing to cancel; keep any remaining trial access, no charge

const Stripe = require("stripe");
const { json, preflight, getSupabase, getAuthedEmail, addToFlodesk, removeFromFlodeskSegment } = require("./lib/common");

const SUBSCRIBERS_SEGMENT = "6a4d53b57abe5072c2a61df1"; // paid subscribers
// Flodesk segment for cancelled subscribers (set once Kayla creates it and sends the ID).
const CANCELLED_SEGMENT = process.env.FLODESK_CANCELLED_SEGMENT || null;

exports.handler = async function (event) {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== "POST") return json(405, { error: "Method not allowed" });

  try {
    const email = await getAuthedEmail(event);
    if (!email) return json(401, { error: "Not authenticated" });

    const { reason, feedback, followupOk, handle } = JSON.parse(event.body || "{}");
    if (!reason || !feedback || !feedback.trim()) {
      return json(400, { error: "Reason and feedback are required" });
    }

    const secret = process.env.STRIPE_SECRET_KEY;
    if (!secret) return json(500, { error: "Stripe not configured" });
    const stripe = new Stripe(secret);

    const db = getSupabase();
    const { data: sub } = await db
      .from("subscribers").select("name, status, trial_end, stripe_subscription_id").eq("email", email).maybeSingle();
    if (!sub) return json(400, { error: "No account found to cancel" });

    let stripeSub = null;
    if (sub.stripe_subscription_id) {
      try {
        stripeSub = await stripe.subscriptions.retrieve(sub.stripe_subscription_id);
      } catch (e) {
        // A stored id that doesn't exist in this Stripe mode counts as "no live subscription".
        if (e.code !== "resource_missing") throw e;
      }
    }

    const stripeEnded = stripeSub && (stripeSub.status === "canceled" || stripeSub.status === "incomplete_expired");
    const updates = {
      cancel_reason: reason,
      cancel_feedback: feedback.trim(),
      cancel_followup_ok: !!followupOk,
      cancel_handle: handle || null,
    };

    let mode, accessUntil = null;
    if (stripeSub && !stripeEnded) {
      mode = "paid";
      if (!stripeSub.cancel_at_period_end) {
        await stripe.subscriptions.update(sub.stripe_subscription_id, { cancel_at_period_end: true });
      }
      accessUntil = stripeSub.current_period_end ? new Date(stripeSub.current_period_end * 1000).toISOString() : null;
    } else if (stripeEnded) {
      mode = "already";
      updates.status = "canceled"; // our record had drifted from Stripe
    } else {
      mode = "nocard";
      if (sub.trial_end && new Date(sub.trial_end) > new Date()) accessUntil = sub.trial_end;
    }

    await db.from("subscribers").update(updates).eq("email", email);

    // Only people who actually had a paid subscription move between Flodesk segments.
    if (mode !== "nocard") {
      const firstName = sub.name ? sub.name.split(" ")[0] : "";
      await removeFromFlodeskSegment(email, SUBSCRIBERS_SEGMENT);
      if (CANCELLED_SEGMENT) await addToFlodesk(email, firstName, CANCELLED_SEGMENT);
    }

    return json(200, { success: true, mode, accessUntil });
  } catch (err) {
    console.error("cancel-subscription error:", err.message);
    return json(500, { error: err.message });
  }
};
