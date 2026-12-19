// /api/admin/* -> /.netlify/functions/admin/:splat
// Admin API for the /admin page. Every request must carry a Netlify Identity
// token for an email listed in ADMIN_EMAILS (see _auth.js). Every change is
// written to audit_log.
const { getSupabaseAdmin } = require("./_supabase");
const { getAdmin } = require("./_auth");
const { json, parseBody, clean, isValidEmail, randomToken } = require("./_util");
const {
  normalizeItems, computeTotals, balanceDue, displayStatus, addDays, isIsoDate,
} = require("./_invoice");

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg) => new HttpError(400, msg);
const notFound = () => new HttpError(404, "not_found");

const UUID = "([0-9a-f-]{36})";
const INQUIRY_STATUSES = ["new", "contacted", "won", "closed"];
const SITE_STATUSES = ["building", "active", "paused", "cancelled"];

// Whole cents from user input, or a 400 error.
function cents(v) {
  const n = Number(v);
  if (!Number.isInteger(n)) throw bad("amounts must be whole cents");
  return n;
}

function today() { return new Date().toISOString().slice(0, 10); }

function must(result) {
  if (result.error) {
    console.error("db error", result.error.message);
    throw new HttpError(500, "db_error");
  }
  return result.data;
}

async function audit(db, actor, action, recordType, recordId, detail) {
  const r = await db.from("audit_log").insert({
    actor, action, record_type: recordType, record_id: recordId ? String(recordId) : null, detail: detail || null,
  });
  if (r.error) console.error("audit insert failed", r.error.message);
}

function pick(body, fields, max) {
  const out = {};
  for (const f of fields) {
    if (f in body) out[f] = body[f] === null ? null : clean(body[f], max || 1000) || null;
  }
  return out;
}

async function defaultIssuer(db) {
  const rows = must(await db.from("issuers").select("*").eq("is_default", true).limit(1));
  if (!rows.length) throw new HttpError(500, "no_default_issuer");
  return rows[0];
}

async function loadInvoice(db, id) {
  const rows = must(await db.from("invoices").select("*").eq("id", id).limit(1));
  if (!rows.length) throw notFound();
  return rows[0];
}

async function invoiceDetail(db, id) {
  const inv = await loadInvoice(db, id);
  const [items, payments, clients] = await Promise.all([
    db.from("invoice_items").select("*").eq("invoice_id", id).order("position"),
    db.from("payments").select("*").eq("invoice_id", id).order("created_at"),
    db.from("clients").select("*").eq("id", inv.client_id).limit(1),
  ]);
  return {
    ...inv,
    display_status: displayStatus(inv),
    balance_cents: balanceDue(inv),
    items: must(items),
    payments: must(payments),
    client: must(clients)[0] || null,
  };
}

// Re-adds up payments and sets paid / sent status. Used after any payment.
async function refreshPaid(db, invoiceId) {
  const inv = await loadInvoice(db, invoiceId);
  const pays = must(await db.from("payments").select("amount_cents").eq("invoice_id", invoiceId));
  const paid = pays.reduce((s, p) => s + p.amount_cents, 0);
  const patch = { paid_cents: paid, updated_at: new Date().toISOString() };
  if (inv.status !== "void") {
    if (paid >= inv.total_cents && inv.total_cents > 0) {
      patch.status = "paid";
      patch.paid_at = inv.paid_at || new Date().toISOString();
    } else if (inv.status === "paid") {
      patch.status = "sent";
      patch.paid_at = null;
    }
  }
  must(await db.from("invoices").update(patch).eq("id", invoiceId));
}

// ---------------------------------------------------------------- routes
const routes = [];
const route = (method, pattern, fn) => routes.push({ method, re: new RegExp("^" + pattern + "$"), fn });

route("GET", "/me", async ({ admin }) => ({ email: admin.email }));

route("GET", "/dashboard", async ({ db }) => {
  const monthStart = today().slice(0, 8) + "01";
  const [newInq, open, paidMonth] = await Promise.all([
    db.from("inquiries").select("id", { count: "exact", head: true }).eq("status", "new"),
    db.from("invoices").select("total_cents,paid_cents,due_date,status").eq("status", "sent"),
    db.from("payments").select("amount_cents").gte("paid_on", monthStart),
  ]);
  if (newInq.error) must(newInq);
  const openRows = must(open);
  const t = today();
  let outstanding = 0; let overdue = 0;
  for (const inv of openRows) {
    const bal = balanceDue(inv);
    outstanding += bal;
    if (inv.due_date < t) overdue += bal;
  }
  return {
    new_inquiries: newInq.count || 0,
    outstanding_cents: outstanding,
    overdue_cents: overdue,
    paid_this_month_cents: must(paidMonth).reduce((s, p) => s + p.amount_cents, 0),
    open_invoices: openRows.length,
  };
});

// ---- inquiries
route("GET", "/inquiries", async ({ db, query }) => {
  let q = db.from("inquiries").select("*").order("submitted_at", { ascending: false }).limit(200);
  if (INQUIRY_STATUSES.includes(query.status)) q = q.eq("status", query.status);
  return must(await q);
});

route("PATCH", "/inquiries/" + UUID, async ({ db, admin, body, params }) => {
  const patch = { updated_at: new Date().toISOString() };
  if ("status" in body) {
    if (!INQUIRY_STATUSES.includes(body.status)) throw bad("invalid status");
    patch.status = body.status;
  }
  if ("admin_notes" in body) patch.admin_notes = clean(body.admin_notes, 4000) || null;
  const rows = must(await db.from("inquiries").update(patch).eq("id", params[0]).select());
  if (!rows.length) throw notFound();
  await audit(db, admin.email, "inquiry.update", "inquiry", params[0], patch);
  return rows[0];
});

route("POST", "/inquiries/" + UUID + "/convert", async ({ db, admin, params }) => {
  const rows = must(await db.from("inquiries").select("*").eq("id", params[0]).limit(1));
  if (!rows.length) throw notFound();
  const inq = rows[0];
  if (inq.client_id) return { client_id: inq.client_id, existing: true };
  const d = inq.data || {};
  const client = must(await db.from("clients").insert({
    name: inq.name || inq.email,
    business: inq.business,
    email: inq.email,
    phone: inq.phone,
    billing_address: d.address || null,
    notes: d.notes || d.description || null,
  }).select())[0];
  if (d.domain) await db.from("sites").insert({ client_id: client.id, domain: clean(d.domain, 255), status: "building" });
  must(await db.from("inquiries").update({ client_id: client.id, status: "won", updated_at: new Date().toISOString() }).eq("id", inq.id));
  await audit(db, admin.email, "inquiry.convert", "client", client.id, { inquiry_id: inq.id });
  return { client_id: client.id };
});

// ---- clients
const CLIENT_FIELDS = ["name", "business", "email", "phone", "billing_address", "notes"];

function checkClient(c, creating) {
  if (creating && !c.name) throw bad("client name is required");
  if ("name" in c && !c.name) throw bad("client name is required");
  if (c.email && !isValidEmail(c.email)) throw bad("email looks wrong");
}

route("GET", "/clients", async ({ db }) =>
  must(await db.from("clients").select("*").order("name").limit(500)));

route("POST", "/clients", async ({ db, admin, body }) => {
  const c = pick(body, CLIENT_FIELDS);
  checkClient(c, true);
  const row = must(await db.from("clients").insert(c).select())[0];
  await audit(db, admin.email, "client.create", "client", row.id, null);
  return row;
});

route("GET", "/clients/" + UUID, async ({ db, params }) => {
  const rows = must(await db.from("clients").select("*").eq("id", params[0]).limit(1));
  if (!rows.length) throw notFound();
  const [sites, invoices] = await Promise.all([
    db.from("sites").select("*").eq("client_id", params[0]).order("created_at"),
    db.from("invoices").select("*").eq("client_id", params[0]).order("created_at", { ascending: false }),
  ]);
  return {
    ...rows[0],
    sites: must(sites),
    invoices: must(invoices).map((i) => ({ ...i, display_status: displayStatus(i), balance_cents: balanceDue(i) })),
  };
});

route("PATCH", "/clients/" + UUID, async ({ db, admin, body, params }) => {
  const c = pick(body, CLIENT_FIELDS);
  checkClient(c, false);
  c.updated_at = new Date().toISOString();
  const rows = must(await db.from("clients").update(c).eq("id", params[0]).select());
  if (!rows.length) throw notFound();
  await audit(db, admin.email, "client.update", "client", params[0], null);
  return rows[0];
});

// ---- sites
route("POST", "/sites", async ({ db, admin, body }) => {
  const domain = clean(body.domain, 255).toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!domain || !body.client_id) throw bad("client and domain are required");
  const status = SITE_STATUSES.includes(body.status) ? body.status : "active";
  const row = must(await db.from("sites").insert({ client_id: body.client_id, domain, status, notes: clean(body.notes, 1000) || null }).select())[0];
  await audit(db, admin.email, "site.create", "site", row.id, { domain });
  return row;
});

route("PATCH", "/sites/" + UUID, async ({ db, admin, body, params }) => {
  const patch = {};
  if ("status" in body) {
    if (!SITE_STATUSES.includes(body.status)) throw bad("invalid status");
    patch.status = body.status;
  }
  if ("notes" in body) patch.notes = clean(body.notes, 1000) || null;
  const rows = must(await db.from("sites").update(patch).eq("id", params[0]).select());
  if (!rows.length) throw notFound();
  await audit(db, admin.email, "site.update", "site", params[0], patch);
  return rows[0];
});

// ---- services (catalog)
route("GET", "/services", async ({ db }) =>
  must(await db.from("services").select("*").order("active", { ascending: false }).order("name")));

route("POST", "/services", async ({ db, admin, body }) => {
  const name = clean(body.name, 200);
  if (!name) throw bad("service name is required");
  const price = cents(body.default_price_cents);
  if (price < 0) throw bad("price can't be negative");
  const row = must(await db.from("services").insert({
    name, description: clean(body.description, 1000) || null, default_price_cents: price, active: true,
  }).select())[0];
  await audit(db, admin.email, "service.create", "service", row.id, { name, price });
  return row;
});

route("PATCH", "/services/" + UUID, async ({ db, admin, body, params }) => {
  const patch = {};
  if ("name" in body) { patch.name = clean(body.name, 200); if (!patch.name) throw bad("service name is required"); }
  if ("description" in body) patch.description = clean(body.description, 1000) || null;
  if ("default_price_cents" in body) {
    patch.default_price_cents = cents(body.default_price_cents);
    if (patch.default_price_cents < 0) throw bad("price can't be negative");
  }
  if ("active" in body) patch.active = Boolean(body.active);
  const rows = must(await db.from("services").update(patch).eq("id", params[0]).select());
  if (!rows.length) throw notFound();
  await audit(db, admin.email, "service.update", "service", params[0], patch);
  return rows[0];
});

// ---- issuer (company on the invoice)
const ISSUER_FIELDS = ["address", "email", "phone", "zelle_contact", "payment_note"];

route("GET", "/issuer", async ({ db }) => defaultIssuer(db));

route("PATCH", "/issuer", async ({ db, admin, body }) => {
  const issuer = await defaultIssuer(db);
  const patch = pick(body, ISSUER_FIELDS, 1000);
  if (patch.email && !isValidEmail(patch.email)) throw bad("email looks wrong");
  if (patch.zelle_contact && !patch.zelle_contact.includes("@") && patch.zelle_contact.replace(/\D/g, "").length > 11) {
    throw bad("Zelle contact should be an email or phone number, never a bank account number");
  }
  if ("default_terms_days" in body) {
    const d = Number(body.default_terms_days);
    if (!Number.isInteger(d) || d < 0 || d > 120) throw bad("payment terms must be 0–120 days");
    patch.default_terms_days = d;
  }
  const row = must(await db.from("issuers").update(patch).eq("id", issuer.id).select())[0];
  await audit(db, admin.email, "issuer.update", "issuer", issuer.id, Object.keys(patch));
  return row;
});

// ---- invoices
route("GET", "/invoices", async ({ db, query }) => {
  let q = db.from("invoices").select("*, clients(name,business)").order("created_at", { ascending: false }).limit(300);
  if (["draft", "sent", "paid", "void"].includes(query.status)) q = q.eq("status", query.status);
  return must(await q).map((i) => ({ ...i, display_status: displayStatus(i), balance_cents: balanceDue(i) }));
});

route("GET", "/invoices/" + UUID, async ({ db, params }) => invoiceDetail(db, params[0]));

route("POST", "/invoices", async ({ db, admin, body }) => {
  if (!body.client_id) throw bad("pick a client");
  const clients = must(await db.from("clients").select("id").eq("id", body.client_id).limit(1));
  if (!clients.length) throw bad("client not found");
  const issuer = await defaultIssuer(db);

  const issueDate = isIsoDate(body.issue_date) ? body.issue_date : today();
  const dueDate = isIsoDate(body.due_date) ? body.due_date : addDays(issueDate, issuer.default_terms_days);
  if (dueDate < issueDate) throw bad("due date is before the issue date");

  let items; let totals;
  try {
    items = normalizeItems(body.items);
    totals = computeTotals(items, body.discount_cents || 0);
  } catch (e) { throw bad(e.message); }

  const number = must(await db.rpc("next_invoice_number", { p_issuer: issuer.id, p_year: Number(issueDate.slice(0, 4)) }));
  const inv = must(await db.from("invoices").insert({
    issuer_id: issuer.id,
    client_id: body.client_id,
    number,
    status: "draft",
    issue_date: issueDate,
    due_date: dueDate,
    ...totals,
    notes: clean(body.notes, 2000) || null,
    public_token: randomToken(),
    created_by: admin.email,
  }).select())[0];

  const ins = await db.from("invoice_items").insert(items.map((it) => ({ ...it, invoice_id: inv.id })));
  if (ins.error) {
    await db.from("invoices").delete().eq("id", inv.id);
    must(ins);
  }
  await audit(db, admin.email, "invoice.create", "invoice", inv.id, { number, total_cents: totals.total_cents });
  return invoiceDetail(db, inv.id);
});

route("PATCH", "/invoices/" + UUID, async ({ db, admin, body, params }) => {
  const inv = await loadInvoice(db, params[0]);
  if (inv.status !== "draft") throw bad("only drafts can be edited. Void it and create a new invoice instead");

  const patch = { updated_at: new Date().toISOString() };
  if (body.client_id) patch.client_id = body.client_id;
  if ("notes" in body) patch.notes = clean(body.notes, 2000) || null;
  if ("issue_date" in body) { if (!isIsoDate(body.issue_date)) throw bad("invalid issue date"); patch.issue_date = body.issue_date; }
  if ("due_date" in body) { if (!isIsoDate(body.due_date)) throw bad("invalid due date"); patch.due_date = body.due_date; }
  if ((patch.due_date || inv.due_date) < (patch.issue_date || inv.issue_date)) throw bad("due date is before the issue date");

  let items = null;
  if ("items" in body || "discount_cents" in body) {
    try {
      items = "items" in body
        ? normalizeItems(body.items)
        : must(await db.from("invoice_items").select("*").eq("invoice_id", inv.id).order("position"));
      Object.assign(patch, computeTotals(items, "discount_cents" in body ? body.discount_cents : inv.discount_cents));
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw bad(e.message);
    }
  }

  must(await db.from("invoices").update(patch).eq("id", inv.id));
  if ("items" in body) {
    must(await db.from("invoice_items").delete().eq("invoice_id", inv.id));
    must(await db.from("invoice_items").insert(items.map((it) => ({ ...it, invoice_id: inv.id }))));
  }
  await audit(db, admin.email, "invoice.update", "invoice", inv.id, { total_cents: patch.total_cents });
  return invoiceDetail(db, inv.id);
});

// Marks a draft as sent (you send the link or PDF yourself).
route("POST", "/invoices/" + UUID + "/send", async ({ db, admin, params }) => {
  const inv = await loadInvoice(db, params[0]);
  if (inv.status !== "draft") throw bad("only drafts can be marked as sent");
  if (inv.total_cents <= 0) throw bad("invoice total must be more than $0");
  must(await db.from("invoices").update({ status: "sent", sent_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", inv.id));
  await audit(db, admin.email, "invoice.send", "invoice", inv.id, { number: inv.number });
  return invoiceDetail(db, inv.id);
});

route("POST", "/invoices/" + UUID + "/void", async ({ db, admin, params, body }) => {
  const inv = await loadInvoice(db, params[0]);
  if (inv.status === "void") throw bad("already void");
  if (inv.paid_cents > 0) throw bad("this invoice has payments. Refund them first, then void");
  must(await db.from("invoices").update({ status: "void", voided_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", inv.id));
  await audit(db, admin.email, "invoice.void", "invoice", inv.id, { number: inv.number, reason: clean(body.reason, 500) || null });
  return invoiceDetail(db, inv.id);
});

// Records a Zelle (or other) payment by hand.
route("POST", "/invoices/" + UUID + "/payments", async ({ db, admin, params, body }) => {
  const inv = await loadInvoice(db, params[0]);
  if (inv.status !== "sent") throw bad("payments can only be recorded on sent, unpaid invoices");
  const amount = cents(body.amount_cents);
  if (amount <= 0) throw bad("amount must be more than $0");
  if (amount > balanceDue(inv)) throw bad("amount is more than the balance due");
  const method = ["zelle", "other"].includes(body.method) ? body.method : "zelle";
  const paidOn = isIsoDate(body.paid_on) ? body.paid_on : today();
  const pay = must(await db.from("payments").insert({
    invoice_id: inv.id, amount_cents: amount, method, reference: clean(body.reference, 200) || null,
    paid_on: paidOn, recorded_by: admin.email,
  }).select())[0];
  await refreshPaid(db, inv.id);
  await audit(db, admin.email, "payment.record", "invoice", inv.id, { amount_cents: amount, method });
  return { payment: pay, invoice: await invoiceDetail(db, inv.id) };
});

route("DELETE", "/payments/" + UUID, async ({ db, admin, params }) => {
  const rows = must(await db.from("payments").select("*").eq("id", params[0]).limit(1));
  if (!rows.length) throw notFound();
  if (rows[0].method === "stripe") throw bad("Stripe payments are removed by refunding them in Stripe");
  must(await db.from("payments").delete().eq("id", params[0]));
  await refreshPaid(db, rows[0].invoice_id);
  await audit(db, admin.email, "payment.delete", "invoice", rows[0].invoice_id, { amount_cents: rows[0].amount_cents });
  return { ok: true };
});

route("GET", "/audit", async ({ db }) =>
  must(await db.from("audit_log").select("*").order("created_at", { ascending: false }).limit(200)));

// ---------------------------------------------------------------- handler
function subPath(event) {
  const p = event.path || "/";
  const m = p.match(/^\/(?:api\/admin|\.netlify\/functions\/admin)(\/.*)?$/);
  return m ? (m[1] || "/").replace(/\/+$/, "") || "/" : null;
}

exports.handler = async (event, context) => {
  const admin = getAdmin(context);
  if (!admin) return json(401, { error: "unauthorized" });

  const path = subPath(event);
  if (path === null) return json(404, { error: "not_found" });
  const method = event.httpMethod;

  let body = {};
  if (["POST", "PATCH", "PUT"].includes(method)) {
    if ((event.body || "").length > 100000) return json(413, { error: "too_large" });
    try { body = parseBody(event); } catch (e) { return json(400, { error: "invalid_json" }); }
  }

  for (const r of routes) {
    if (r.method !== method) continue;
    const m = path.match(r.re);
    if (!m) continue;
    try {
      const db = getSupabaseAdmin();
      const data = await r.fn({ db, admin, body, query: event.queryStringParameters || {}, params: m.slice(1) });
      return json(200, data);
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: e.message });
      console.error("admin route failed", method, path, e && e.message);
      return json(500, { error: "server_error" });
    }
  }
  return json(404, { error: "not_found" });
};

exports._test = { subPath, routes };
