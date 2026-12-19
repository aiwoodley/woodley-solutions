// Invoice math and shaping, shared by the admin API, the public invoice
// page and the Stripe webhook. All money is whole cents (integers).

const MAX_ITEMS = 50;
const MAX_CENTS = 100000000; // $1,000,000 cap per line / invoice, a sanity limit

function toCents(value) {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  throw new Error("amount must be whole cents");
}

// Validates and normalizes line items from the admin editor.
function normalizeItems(items) {
  if (!Array.isArray(items) || items.length === 0) throw new Error("add at least one line item");
  if (items.length > MAX_ITEMS) throw new Error("too many line items");
  return items.map((it, i) => {
    const description = String((it && it.description) || "").trim().slice(0, 500);
    if (!description) throw new Error(`line ${i + 1}: description is required`);
    const quantity = Math.round(Number(it.quantity) * 100) / 100;
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 100000) {
      throw new Error(`line ${i + 1}: quantity must be more than 0`);
    }
    const unit = toCents(it.unit_price_cents);
    if (unit < 0 || unit > MAX_CENTS) throw new Error(`line ${i + 1}: price is out of range`);
    return {
      position: i,
      description,
      quantity,
      unit_price_cents: unit,
      line_total_cents: Math.round(quantity * unit),
      site_id: it.site_id || null,
    };
  });
}

function computeTotals(items, discountCents) {
  const discount = toCents(discountCents || 0);
  if (discount < 0) throw new Error("discount can't be negative");
  const subtotal = items.reduce((sum, it) => sum + it.line_total_cents, 0);
  if (discount > subtotal) throw new Error("discount can't be more than the subtotal");
  const total = subtotal - discount;
  if (total > MAX_CENTS) throw new Error("invoice total is out of range");
  return { subtotal_cents: subtotal, discount_cents: discount, total_cents: total };
}

function balanceDue(invoice) {
  return Math.max(0, (invoice.total_cents || 0) - (invoice.paid_cents || 0));
}

// "overdue" is derived, not stored: sent, unpaid and past the due date.
function displayStatus(invoice, today) {
  const t = today || new Date().toISOString().slice(0, 10);
  if (invoice.status === "sent" && invoice.due_date < t && balanceDue(invoice) > 0) return "overdue";
  return invoice.status;
}

function addDays(isoDate, days) {
  const d = new Date(isoDate + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function isIsoDate(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z"));
}

// What a client sees on the private invoice link. No internal ids, notes
// from the admin side, or other clients' data.
function publicInvoice(invoice, items, client, issuer) {
  return {
    number: invoice.number,
    status: displayStatus(invoice),
    issue_date: invoice.issue_date,
    due_date: invoice.due_date,
    subtotal_cents: invoice.subtotal_cents,
    discount_cents: invoice.discount_cents,
    total_cents: invoice.total_cents,
    paid_cents: invoice.paid_cents,
    balance_cents: balanceDue(invoice),
    notes: invoice.notes || "",
    items: (items || []).map((it) => ({
      description: it.description,
      quantity: Number(it.quantity),
      unit_price_cents: it.unit_price_cents,
      line_total_cents: it.line_total_cents,
    })),
    bill_to: {
      name: client.name,
      business: client.business || "",
      email: client.email || "",
      address: client.billing_address || "",
    },
    issuer: {
      name: issuer.name,
      address: issuer.address || "",
      email: issuer.email || "",
      phone: issuer.phone || "",
      zelle_contact: issuer.zelle_contact || "",
      payment_note: issuer.payment_note || "",
    },
    stripe_enabled: Boolean(process.env.STRIPE_SECRET_KEY),
  };
}

module.exports = {
  normalizeItems, computeTotals, balanceDue, displayStatus, addDays, isIsoDate, publicInvoice, toCents,
};
