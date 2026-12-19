// /api/intake -> /.netlify/functions/intake
//   GET  -> { siteKey }  (public Turnstile site key, so it isn't hard-coded in HTML)
//   POST -> the homepage "inquiry" form and the /start/ "client-onboarding" form.
// A submission is saved only if the honeypot is empty AND Cloudflare confirms
// the Turnstile token server-side. Then it emails a confirmation to the
// person (inquiry form) and an alert to the team.
//
// Env: TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY, INQUIRY_NOTIFY_EMAIL (team inbox),
//      REPLY_TO_EMAIL (reply-to on confirmations), SITE_URL.
const { getSupabaseAdmin } = require("./_supabase");
const { getResend, FROM_ADDRESS } = require("./_resend");
const { verifyTurnstile, hostnameAllowed } = require("./_turnstile");
const { isValidEmail, json, parseBody, clean, esc, clientIp } = require("./_util");

const FORMS = ["inquiry", "client-onboarding"];
const HONEYPOT = "company_website";
const SKIP = new Set(["form-name", HONEYPOT, "cf-turnstile-response", "g-recaptcha-response", "goal_opt"]);
const MAX_FIELDS = 60;

const NEXT_STEPS = {
  "Free audit":
    "We'll review your website, Google and map listings, reviews and social, then email your 0–10 scorecard and top five fixes within three business days.",
  "Website & listings":
    "We'll look at what you have now and reply within one business day with a few questions and a time for a short call.",
  "Social media":
    "We'll look at your current profiles and reply within one business day with a few questions and a time for a short call.",
  "Paid ads":
    "We'll reply within one business day to learn your goals and budget. Ads always run from an ad account in your name, so you see every dollar.",
  "Event sponsorships":
    "We'll reply within one business day to learn about your event, audience and dates, so we can see which brands are a fit.",
};

function confirmationEmail(d) {
  const site = process.env.SITE_URL || "https://woodleysolutions.tech";
  const need = NEXT_STEPS[d.need] ? d.need : "Free audit";
  const first = (d.name || "").trim().split(/\s+/)[0] || "there";
  const html = `<div style="font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;color:#14213D;max-width:560px">
<p>Hi ${esc(first)},</p>
<p>Thanks for reaching out about <strong>${esc(need.toLowerCase())}</strong>${d.business ? ` for ${esc(d.business)}` : ""}. We got your request.</p>
<p><strong>What happens next:</strong> ${esc(NEXT_STEPS[need])}</p>
<p>If anything is time-sensitive, just reply to this email.</p>
<p>Woodley Solutions<br><a href="${esc(site)}" style="color:#8A6224">${esc(site.replace(/^https?:\/\//, ""))}</a></p>
</div>`;
  const text = `Hi ${first},\n\nThanks for reaching out about ${need.toLowerCase()}${d.business ? ` for ${d.business}` : ""}. We got your request.\n\nWhat happens next: ${NEXT_STEPS[need]}\n\nIf anything is time-sensitive, just reply to this email.\n\nWoodley Solutions\n${site}`;
  return { subject: "We got your request | Woodley Solutions", html, text };
}

function alertEmail(formName, row, data) {
  const site = process.env.SITE_URL || "https://woodleysolutions.tech";
  const label = formName === "client-onboarding" ? "Client onboarding" : "New inquiry";
  const rows = Object.entries(data)
    .map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;color:#666;vertical-align:top">${esc(k)}</td><td style="padding:4px 0">${esc(v)}</td></tr>`)
    .join("");
  return {
    subject: `${label}: ${row.business || row.name || "website form"}`,
    html: `<div style="font-family:Helvetica,Arial,sans-serif;font-size:14px;color:#161616">
<p><strong>${esc(label)}</strong></p>
<table style="border-collapse:collapse">${rows}</table>
<p><a href="${esc(site)}/admin/#/inquiries">Open in admin</a></p></div>`,
    text: `${label}\n\n` +
      Object.entries(data).map(([k, v]) => `${k}: ${v}`).join("\n") +
      `\n\nOpen in admin: ${site}/admin/#/inquiries`,
  };
}

exports.handler = async (event) => {
  if (event.httpMethod === "GET") {
    return json(200, { siteKey: process.env.TURNSTILE_SITE_KEY || null });
  }
  if (event.httpMethod !== "POST") return json(405, { error: "method_not_allowed" });
  if ((event.body || "").length > 50000) return json(413, { error: "too_large" });

  let body;
  try {
    body = parseBody(event);
  } catch (e) {
    return json(400, { error: "invalid_body" });
  }

  const formName = clean(body["form-name"], 40);
  if (!FORMS.includes(formName)) return json(400, { error: "unknown_form" });

  // Honeypot filled in → a bot. Answer "ok" so it learns nothing, save nothing.
  if (clean(body[HONEYPOT], 200)) return json(200, { ok: true });

  const outcome = await verifyTurnstile(body["cf-turnstile-response"], clientIp(event));
  if (!outcome.success || !hostnameAllowed(outcome)) {
    console.warn("turnstile rejected", outcome["error-codes"]);
    return json(403, { error: "verification_failed" });
  }

  const email = clean(body.email, 254).toLowerCase();
  if (!isValidEmail(email)) return json(400, { error: "invalid_email" });

  // Keep every submitted field (minus the spam fields), capped in size.
  const data = {};
  for (const [k, v] of Object.entries(body)) {
    if (SKIP.has(k) || Object.keys(data).length >= MAX_FIELDS) continue;
    const key = clean(k, 60);
    const val = clean(v, 4000);
    if (key && val) data[key] = val;
  }

  const row = {
    form_name: formName,
    name: clean(body.name, 200) || null,
    email,
    business: clean(body.business || body.business_name, 200) || null,
    phone: clean(body.phone || body.contact_phone || body.public_phone, 50) || null,
    need: clean(body.need, 100) || null,
    data,
    user_agent: clean(event.headers && event.headers["user-agent"], 300) || null,
  };

  const supabase = getSupabaseAdmin();
  const { error: dbError } = await supabase.from("inquiries").insert(row);
  if (dbError) {
    console.error("supabase insert (inquiries) failed", dbError.message);
    return json(500, { error: "save_failed" });
  }

  // Email never blocks the submission: it's already saved and visible in admin.
  try {
    const resend = getResend();
    const sends = [];
    const team = process.env.INQUIRY_NOTIFY_EMAIL;
    if (team) {
      sends.push(resend.emails.send({ from: FROM_ADDRESS, to: team, replyTo: row.email, ...alertEmail(formName, row, data) }));
    }
    if (formName === "inquiry") {
      const msg = { from: FROM_ADDRESS, to: row.email, ...confirmationEmail(row) };
      if (process.env.REPLY_TO_EMAIL) msg.replyTo = process.env.REPLY_TO_EMAIL;
      sends.push(resend.emails.send(msg));
    }
    const results = await Promise.allSettled(sends);
    results.forEach((r) => { if (r.status === "rejected") console.error("email failed", r.reason && r.reason.message); });
  } catch (e) {
    console.error("email setup failed", e && e.message);
  }

  return json(200, { ok: true });
};

module.exports.NEXT_STEPS = NEXT_STEPS;
