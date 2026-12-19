// Local test server: serves the static site and runs the Netlify Functions
// against the in-memory fake database, with a fake Netlify Identity.
// For UI testing only. Usage: node tests/local-server.js [port]
const http = require("http");
const fs = require("fs");
const path = require("path");
const { createFakeDb } = require("./fake-db");

const ROOT = path.join(__dirname, "..");
const FN = path.join(ROOT, "netlify", "functions");
const db = createFakeDb({ issuers: [{ id: "11111111-1111-4111-8111-111111111111", name: "Woodley Web Services LLC", invoice_prefix: "WWS", next_number: 1, default_terms_days: 14, is_default: true }] });
db.defineRpc("next_invoice_number", ({ p_issuer, p_year }, t) => {
  const iss = t.issuers.find((i) => i.id === p_issuer);
  return `${iss.invoice_prefix}-${p_year}-${String(iss.next_number++).padStart(4, "0")}`;
});
const sent = [];
require.cache[require.resolve(path.join(FN, "_supabase.js"))] = { exports: { getSupabaseAdmin: () => db }, loaded: true, id: "s" };
require.cache[require.resolve(path.join(FN, "_resend.js"))] = { exports: { getResend: () => ({ emails: { send: async (m) => { sent.push(m); return {}; } } }), FROM_ADDRESS: "t@example.test" }, loaded: true, id: "r" };
process.env.ADMIN_EMAILS = "owner@example.test";
process.env.TURNSTILE_SECRET_KEY = "secret";
process.env.TURNSTILE_SITE_KEY = "test-site-key";
const realFetch = global.fetch;
global.fetch = async (url, opts) => String(url).includes("siteverify")
  ? { json: async () => ({ success: opts.body.get("response") === "good" }) }
  : realFetch(url, opts);

const fns = {
  intake: require(path.join(FN, "intake.js")),
  admin: require(path.join(FN, "admin.js")),
  invoice: require(path.join(FN, "invoice.js")),
};
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".woff2": "font/woff2" };

http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", async () => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/__debug") { res.end(JSON.stringify({ tables: db.tables, sent })); return; }
    if (url.pathname === "/.netlify/identity/token") {
      const p = new URLSearchParams(body);
      const ok = p.get("grant_type") === "refresh_token" || (p.get("username") === "owner@example.test" && p.get("password") === "correct horse battery");
      res.writeHead(ok ? 200 : 400, { "Content-Type": "application/json" });
      res.end(JSON.stringify(ok ? { access_token: "fake.owner", refresh_token: "r", expires_in: 3600 } : { error_description: "Invalid email or password" }));
      return;
    }
    const m = url.pathname.match(/^\/api\/(intake|admin|invoice)(\/.*)?$/);
    if (m) {
      const auth = req.headers.authorization || "";
      const ctx = auth === "Bearer fake.owner" ? { clientContext: { user: { email: "owner@example.test" } } } : {};
      const r = await fns[m[1]].handler({
        httpMethod: req.method, path: url.pathname, headers: req.headers, body,
        queryStringParameters: Object.fromEntries(url.searchParams),
      }, ctx);
      res.writeHead(r.statusCode, r.headers || {}); res.end(r.body); return;
    }
    let file = path.join(ROOT, decodeURIComponent(url.pathname));
    if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!fs.existsSync(file)) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
}).listen(Number(process.argv[2]) || 8888, () => console.log("listening"));
