const crypto = require("crypto");

function isValidEmail(email) {
  return typeof email === "string" && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function json(statusCode, body, extraHeaders) {
  return {
    statusCode,
    headers: Object.assign(
      { "Content-Type": "application/json", "Cache-Control": "no-store" },
      extraHeaders || {}
    ),
    body: JSON.stringify(body),
  };
}

// Parses a JSON or form-urlencoded request body into a plain object.
function parseBody(event) {
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").toString("utf8")
    : event.body || "";
  const type = String(
    (event.headers && (event.headers["content-type"] || event.headers["Content-Type"])) || ""
  ).toLowerCase();
  if (type.includes("application/json")) {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  }
  const out = {};
  for (const [k, v] of new URLSearchParams(raw)) {
    out[k] = k in out ? out[k] + ", " + v : v;
  }
  return out;
}

// Trims a value to a string of at most `max` characters ("" for null/undefined).
function clean(value, max) {
  if (value === undefined || value === null) return "";
  return String(value).trim().slice(0, max || 500);
}

function esc(s) {
  return String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// 32-character URL-safe random token for private invoice links.
function randomToken() {
  return crypto.randomBytes(24).toString("base64url");
}

function clientIp(event) {
  const h = event.headers || {};
  return (
    h["x-nf-client-connection-ip"] ||
    (h["x-forwarded-for"] || "").split(",")[0].trim() ||
    undefined
  );
}

module.exports = { isValidEmail, json, parseBody, clean, esc, randomToken, clientIp };
