// Public invoice link: /invoice/?t=<token>
//   GET  /api/invoice?t=<token>      -> the invoice as the client sees it
//   POST /api/invoice  {t}           -> a Stripe Checkout link for the balance due
// The 32-character random token is the only key. Drafts are never shown.
const Stripe = require("stripe");
const { getSupabaseAdmin } = require("./_supabase");
const { json, parseBody, clean } = require("./_util");
const { publicInvoice, balanceDue } = require("./_invoice");

const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;

async function loadByToken(db, token) {
  if (!TOKEN_RE.test(token || "")) return null;
  const r = await db.from("invoices").select("*").eq("public_token", token).limit(1);
  if (r.error) throw new Error(r.error.message);
  const inv = r.data[0];
  if (!inv || inv.status === "draft") return null;
  return inv;
}

async function fullPublic(db, inv) {
  const [items, clients, issuers] = await Promise.all([
    db.from("invoice_items").select("*").eq("invoice_id", inv.id).order("position"),
    db.from("clients").select("*").eq("id", inv.client_id).limit(1),
    db.from("issuers").select("*").eq("id", inv.issuer_id).limit(1),
  ]);
  for (const r of [items, clients, issuers]) if (r.error) throw new Error(r.error.message);
  return publicInvoice(inv, items.data, clients.data[0] || {}, issuers.data[0] || {});
}

exports.handler = async (event) => {
  const headers = { "X-Robots-Tag": "noindex, nofollow" };
  try {
    const db = getSupabaseAdmin();

    if (event.httpMethod === "GET") {
      const inv = await loadByToken(db, (event.queryStringParameters || {}).t);
      if (!inv) return json(404, { error: "not_found" }, headers);
      return json(200, await fullPublic(db, inv), headers);
    }

    if (event.httpMethod === "POST") {
      let body;
      try { body = parseBody(event); } catch (e) { return json(400, { error: "invalid_body" }, headers); }
      const token = clean(body.t, 64);
      const inv = await loadByToken(db, token);
      if (!inv) return json(404, { error: "not_found" }, headers);
      if (inv.status !== "sent") return json(400, { error: "not_payable" }, headers);
      const due = balanceDue(inv);
      if (due < 50) return json(400, { error: "nothing_due" }, headers); // Stripe minimum is $0.50

      const secretKey = process.env.STRIPE_SECRET_KEY;
      if (!secretKey) return json(503, { error: "card_payments_off" }, headers);
      const stripe = new Stripe(secretKey);

      const clientRes = await db.from("clients").select("email").eq("id", inv.client_id).limit(1);
      const clientEmail = clientRes.data && clientRes.data[0] && clientRes.data[0].email;
      const siteUrl = process.env.SITE_URL || "https://woodleysolutions.tech";
      const back = `${siteUrl}/invoice/?t=${encodeURIComponent(token)}`;

      const session = await stripe.checkout.sessions.create(
        {
          mode: "payment",
          line_items: [{
            quantity: 1,
            price_data: {
              currency: "usd",
              unit_amount: due,
              product_data: { name: `Invoice ${inv.number}` },
            },
          }],
          customer_email: clientEmail || undefined,
          metadata: { invoice_id: inv.id, invoice_number: inv.number },
          payment_intent_data: { metadata: { invoice_id: inv.id, invoice_number: inv.number } },
          success_url: `${back}&paid=1`,
          cancel_url: back,
        },
        // Same invoice + same balance within Stripe's 24h window → same session.
        { idempotencyKey: `inv-${inv.id}-${due}-${inv.paid_cents}` }
      );
      return json(200, { url: session.url }, headers);
    }

    return json(405, { error: "method_not_allowed" }, headers);
  } catch (e) {
    console.error("invoice function failed", e && e.message);
    return json(500, { error: "server_error" }, headers);
  }
};
