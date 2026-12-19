// Run: node --test tests/
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { createFakeDb } = require("./fake-db");

const FN = path.join(__dirname, "..", "netlify", "functions");
let db;
const sent = [];

// Stub Supabase and Resend before loading the functions.
require.cache[require.resolve(path.join(FN, "_supabase.js"))] = {
  exports: { getSupabaseAdmin: () => db }, loaded: true, id: "supabase-stub",
};
require.cache[require.resolve(path.join(FN, "_resend.js"))] = {
  exports: { getResend: () => ({ emails: { send: async (m) => { sent.push(m); return { id: "x" }; } } }), FROM_ADDRESS: "Test <from@example.test>" },
  loaded: true, id: "resend-stub",
};

const intake = require(path.join(FN, "intake.js"));
const admin = require(path.join(FN, "admin.js"));
const invoiceFn = require(path.join(FN, "invoice.js"));
const webhook = require(path.join(FN, "stripe-webhook.js"));

const ISSUER = { id: "11111111-1111-4111-8111-111111111111", name: "Woodley Web Services LLC", invoice_prefix: "WWS", next_number: 1, default_terms_days: 14, is_default: true, zelle_contact: "pay@example.test" };

function freshDb() {
  db = createFakeDb({ issuers: [{ ...ISSUER }] });
  db.defineRpc("next_invoice_number", ({ p_issuer, p_year }, t) => {
    const iss = t.issuers.find((i) => i.id === p_issuer);
    const n = iss.next_number++;
    return `${iss.invoice_prefix}-${p_year}-${String(n).padStart(4, "0")}`;
  });
  sent.length = 0;
}

const ADMIN_CTX = { clientContext: { user: { email: "owner@example.test", sub: "u1" } } };
function call(method, p, body, ctx) {
  return admin.handler({
    httpMethod: method, path: "/api/admin" + p, headers: { "content-type": "application/json" },
    body: body === undefined ? "" : JSON.stringify(body), queryStringParameters: {},
  }, ctx === undefined ? ADMIN_CTX : ctx).then((r) => ({ status: r.statusCode, body: JSON.parse(r.body) }));
}

process.env.ADMIN_EMAILS = "owner@example.test, partner@example.test";
process.env.TURNSTILE_SECRET_KEY = "secret";
process.env.TURNSTILE_SITE_KEY = "sitekey";
process.env.INQUIRY_NOTIFY_EMAIL = "team@example.test";

// Fake Cloudflare siteverify: token "good" passes, anything else fails.
const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  if (String(url).includes("siteverify")) {
    const token = opts.body.get("response");
    return { json: async () => (token === "good" ? { success: true, hostname: "woodleysolutions.tech" } : { success: false, "error-codes": ["invalid-input-response"] }) };
  }
  return realFetch(url, opts);
};

function form(fields) {
  return { httpMethod: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() };
}
const INQ = { "form-name": "inquiry", need: "Free audit", name: "Pat Example", email: "pat@example.test", business: "Example Cafe", consent: "yes", company_website: "" };

// ------------------------------------------------------------ intake
test("intake GET returns the public site key only", async () => {
  freshDb();
  const r = await intake.handler({ httpMethod: "GET", headers: {} });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(JSON.parse(r.body), { siteKey: "sitekey" });
});

test("intake rejects a missing or bad Turnstile token and saves nothing", async () => {
  freshDb();
  let r = await intake.handler(form(INQ));
  assert.equal(r.statusCode, 403);
  r = await intake.handler(form({ ...INQ, "cf-turnstile-response": "forged" }));
  assert.equal(r.statusCode, 403);
  assert.equal((db.tables.inquiries || []).length, 0);
  assert.equal(sent.length, 0);
});

test("intake treats a filled honeypot as spam: ok response, nothing saved", async () => {
  freshDb();
  const r = await intake.handler(form({ ...INQ, company_website: "spam.example", "cf-turnstile-response": "good" }));
  assert.equal(r.statusCode, 200);
  assert.equal((db.tables.inquiries || []).length, 0);
});

test("intake fails closed when no Turnstile secret is set", async () => {
  freshDb();
  const keep = process.env.TURNSTILE_SECRET_KEY; delete process.env.TURNSTILE_SECRET_KEY;
  const r = await intake.handler(form({ ...INQ, "cf-turnstile-response": "good" }));
  process.env.TURNSTILE_SECRET_KEY = keep;
  assert.equal(r.statusCode, 403);
});

test("intake saves a verified inquiry and sends confirmation + team alert", async () => {
  freshDb();
  const r = await intake.handler(form({ ...INQ, "cf-turnstile-response": "good" }));
  assert.equal(r.statusCode, 200);
  const rows = db.tables.inquiries;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].form_name, "inquiry");
  assert.equal(rows[0].business, "Example Cafe");
  assert.equal(rows[0].data["cf-turnstile-response"], undefined);
  assert.equal(rows[0].data.company_website, undefined);
  assert.deepEqual(sent.map((m) => m.to).sort(), ["pat@example.test", "team@example.test"]);
});

test("intake saves onboarding (all fields) with a team alert only", async () => {
  freshDb();
  const r = await intake.handler(form({ "form-name": "client-onboarding", name: "Pat", email: "pat@example.test", business_name: "Example Cafe", hours: "Mon-Fri 9-5", domain: "examplecafe.test", "cf-turnstile-response": "good" }));
  assert.equal(r.statusCode, 200);
  assert.equal(db.tables.inquiries[0].business, "Example Cafe");
  assert.equal(db.tables.inquiries[0].data.hours, "Mon-Fri 9-5");
  assert.deepEqual(sent.map((m) => m.to), ["team@example.test"]);
});

test("intake rejects unknown forms and bad emails", async () => {
  freshDb();
  assert.equal((await intake.handler(form({ ...INQ, "form-name": "other", "cf-turnstile-response": "good" }))).statusCode, 400);
  assert.equal((await intake.handler(form({ ...INQ, email: "nope", "cf-turnstile-response": "good" }))).statusCode, 400);
});

// ------------------------------------------------------------ admin auth
test("admin refuses requests without a login or from emails not on the list", async () => {
  freshDb();
  assert.equal((await call("GET", "/dashboard", undefined, {})).status, 401);
  assert.equal((await call("GET", "/dashboard", undefined, { clientContext: { user: { email: "stranger@example.test" } } })).status, 401);
  assert.equal((await call("GET", "/dashboard", undefined, { clientContext: { user: { email: "owner@example.test", exp: 1 } } })).status, 401);
  assert.equal((await call("GET", "/dashboard", undefined, { clientContext: { user: { email: "PARTNER@example.test" } } })).status, 200);
});

// ------------------------------------------------------------ invoice lifecycle
test("full invoice lifecycle: lead → client → draft → sent → Zelle partial → paid", async () => {
  freshDb();
  await intake.handler(form({ ...INQ, "cf-turnstile-response": "good" }));
  const lead = db.tables.inquiries[0];

  const conv = await call("POST", `/inquiries/${lead.id}/convert`);
  assert.equal(conv.status, 200);
  const clientId = conv.body.client_id;
  assert.equal(db.tables.inquiries[0].status, "won");

  const bad = await call("POST", "/invoices", { client_id: clientId, items: [] });
  assert.equal(bad.status, 400);

  const created = await call("POST", "/invoices", {
    client_id: clientId, issue_date: "2026-12-19", discount_cents: 5000,
    items: [{ description: "Website build", quantity: 1, unit_price_cents: 50000 }, { description: "Domain setup", quantity: 2, unit_price_cents: 1250 }],
  });
  assert.equal(created.status, 200);
  const inv = created.body;
  assert.equal(inv.number, "WWS-2026-0001");
  assert.equal(inv.subtotal_cents, 52500);
  assert.equal(inv.total_cents, 47500);
  assert.equal(inv.due_date, "2027-01-02");
  assert.equal(inv.status, "draft");
  assert.match(inv.public_token, /^[A-Za-z0-9_-]{32}$/);

  const second = await call("POST", "/invoices", { client_id: clientId, issue_date: "2026-12-20", items: [{ description: "x", quantity: 1, unit_price_cents: 100 }] });
  assert.equal(second.body.number, "WWS-2026-0002");

  // Drafts aren't visible on the public link.
  let pub = await invoiceFn.handler({ httpMethod: "GET", queryStringParameters: { t: inv.public_token } });
  assert.equal(pub.statusCode, 404);

  const edited = await call("PATCH", `/invoices/${inv.id}`, { discount_cents: 0 });
  assert.equal(edited.body.total_cents, 52500);

  assert.equal((await call("POST", `/invoices/${inv.id}/payments`, { amount_cents: 100 })).status, 400); // not sent yet
  const sentInv = await call("POST", `/invoices/${inv.id}/send`);
  assert.equal(sentInv.body.status, "sent");
  assert.equal((await call("PATCH", `/invoices/${inv.id}`, { notes: "x" })).status, 400); // locked

  pub = await invoiceFn.handler({ httpMethod: "GET", queryStringParameters: { t: inv.public_token } });
  assert.equal(pub.statusCode, 200);
  const shown = JSON.parse(pub.body);
  assert.equal(shown.number, "WWS-2026-0001");
  assert.equal(shown.balance_cents, 52500);
  assert.equal(shown.issuer.zelle_contact, "pay@example.test");
  assert.equal(shown.id, undefined);
  assert.equal(shown.public_token, undefined);
  assert.equal(pub.headers["X-Robots-Tag"], "noindex, nofollow");

  assert.equal((await call("POST", `/invoices/${inv.id}/payments`, { amount_cents: 99999999 })).status, 400); // over balance
  assert.equal((await call("POST", `/invoices/${inv.id}/payments`, { amount_cents: 12.5 })).status, 400); // not cents
  let pay = await call("POST", `/invoices/${inv.id}/payments`, { amount_cents: 20000, method: "zelle", reference: "Z123" });
  assert.equal(pay.body.invoice.status, "sent");
  assert.equal(pay.body.invoice.balance_cents, 32500);
  assert.equal((await call("POST", `/invoices/${inv.id}/void`)).status, 400); // has payments

  pay = await call("POST", `/invoices/${inv.id}/payments`, { amount_cents: 32500, method: "zelle" });
  assert.equal(pay.body.invoice.status, "paid");
  assert.equal(pay.body.invoice.balance_cents, 0);

  const dash = await call("GET", "/dashboard");
  assert.equal(dash.body.paid_this_month_cents, 52500);
  assert.equal(dash.body.new_inquiries, 0);

  assert.ok(db.tables.audit_log.some((a) => a.action === "invoice.send" && a.actor === "owner@example.test"));
});

test("voiding an unpaid invoice works and hides the pay button", async () => {
  freshDb();
  const c = await call("POST", "/clients", { name: "Pat", email: "pat@example.test" });
  const inv = (await call("POST", "/invoices", { client_id: c.body.id, items: [{ description: "x", quantity: 1, unit_price_cents: 5000 }] })).body;
  await call("POST", `/invoices/${inv.id}/send`);
  const v = await call("POST", `/invoices/${inv.id}/void`, { reason: "duplicate" });
  assert.equal(v.body.status, "void");
  const pay = await invoiceFn.handler({ httpMethod: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ t: inv.public_token }) });
  assert.equal(pay.statusCode, 400);
});

test("issuer settings refuse a bank account number as the Zelle contact", async () => {
  freshDb();
  assert.equal((await call("PATCH", "/issuer", { zelle_contact: "021000021 123456789012" })).status, 400);
  assert.equal((await call("PATCH", "/issuer", { zelle_contact: "(954) 555-0100" })).status, 200);
  assert.equal((await call("PATCH", "/issuer", { zelle_contact: "billing@example.test" })).status, 200);
});

test("Stripe webhook records a payment once, even if Stripe retries", async () => {
  freshDb();
  const c = await call("POST", "/clients", { name: "Pat" });
  const inv = (await call("POST", "/invoices", { client_id: c.body.id, items: [{ description: "x", quantity: 1, unit_price_cents: 75000 }] })).body;
  await call("POST", `/invoices/${inv.id}/send`);
  const session = { id: "cs_test_1", payment_status: "paid", amount_total: 75000, payment_intent: "pi_1", metadata: { invoice_id: inv.id } };
  assert.equal(await webhook._test.recordInvoicePayment(db, session), "recorded");
  assert.equal(await webhook._test.recordInvoicePayment(db, session), "duplicate");
  const after = (await call("GET", `/invoices/${inv.id}`)).body;
  assert.equal(after.status, "paid");
  assert.equal(after.payments.length, 1);
});

test("public invoice link rejects malformed tokens", async () => {
  freshDb();
  for (const t of ["", "short", "../../etc", "x".repeat(33)]) {
    const r = await invoiceFn.handler({ httpMethod: "GET", queryStringParameters: { t } });
    assert.equal(r.statusCode, 404);
  }
});
