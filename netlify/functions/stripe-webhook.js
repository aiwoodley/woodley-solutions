// POST /api/stripe-webhook -> /.netlify/functions/stripe-webhook
// Verifies Stripe's signature, then records invoice payments. Configure in
// Stripe (Developers > Webhooks): endpoint https://<domain>/api/stripe-webhook,
// event checkout.session.completed. Put the signing secret in STRIPE_WEBHOOK_SECRET.
const Stripe = require("stripe");
const { getSupabaseAdmin } = require("./_supabase");
const { json } = require("./_util");

async function recordInvoicePayment(db, session) {
  const invoiceId = session.metadata && session.metadata.invoice_id;
  if (!invoiceId) return "ignored: no invoice";
  if (session.payment_status !== "paid") return "ignored: not paid yet";

  const inv = await db.from("invoices").select("*").eq("id", invoiceId).limit(1);
  if (inv.error) throw new Error(inv.error.message);
  if (!inv.data.length) return "ignored: unknown invoice";

  // Unique on stripe_checkout_session_id → Stripe retries can't double-count.
  const ins = await db.from("payments").insert({
    invoice_id: invoiceId,
    amount_cents: session.amount_total,
    method: "stripe",
    reference: session.payment_intent || session.id,
    stripe_checkout_session_id: session.id,
    paid_on: new Date().toISOString().slice(0, 10),
    recorded_by: "stripe",
  });
  if (ins.error) {
    if (ins.error.code === "23505") return "duplicate";
    throw new Error(ins.error.message);
  }

  const pays = await db.from("payments").select("amount_cents").eq("invoice_id", invoiceId);
  if (pays.error) throw new Error(pays.error.message);
  const paid = pays.data.reduce((s, p) => s + p.amount_cents, 0);
  const patch = { paid_cents: paid, updated_at: new Date().toISOString() };
  if (paid >= inv.data[0].total_cents && inv.data[0].status === "sent") {
    patch.status = "paid";
    patch.paid_at = new Date().toISOString();
  }
  const up = await db.from("invoices").update(patch).eq("id", invoiceId);
  if (up.error) throw new Error(up.error.message);

  await db.from("audit_log").insert({
    actor: "stripe", action: "payment.stripe", record_type: "invoice", record_id: invoiceId,
    detail: { amount_cents: session.amount_total, session: session.id },
  });
  return "recorded";
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "method_not_allowed" });

  const secretKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secretKey || !webhookSecret) return json(500, { error: "stripe_not_configured" });

  const stripe = new Stripe(secretKey);
  const sig = event.headers["stripe-signature"];
  const raw = event.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString("utf8") : event.body;

  let stripeEvent;
  try {
    stripeEvent = stripe.webhooks.constructEvent(raw, sig, webhookSecret);
  } catch (err) {
    console.error("stripe webhook signature verification failed", err.message);
    return json(400, { error: "invalid_signature" });
  }

  if (stripeEvent.type === "checkout.session.completed" ||
      stripeEvent.type === "checkout.session.async_payment_succeeded") {
    try {
      const result = await recordInvoicePayment(getSupabaseAdmin(), stripeEvent.data.object);
      return json(200, { received: true, result });
    } catch (e) {
      console.error("recording stripe payment failed", e.message);
      return json(500, { error: "record_failed" }); // Stripe will retry
    }
  }

  return json(200, { received: true });
};

exports._test = { recordInvoicePayment };
