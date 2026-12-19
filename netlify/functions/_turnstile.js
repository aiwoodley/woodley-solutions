// Server-side Cloudflare Turnstile check. The widget alone does not stop
// bots: every token must be confirmed with the siteverify API, and each
// token can only be confirmed once.
const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

async function verifyTurnstile(token, remoteip, fetchImpl) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  // Fail closed: with no secret configured, nothing gets through.
  if (!secret) return { success: false, "error-codes": ["missing-secret"] };
  if (!token || typeof token !== "string" || token.length > 2048) {
    return { success: false, "error-codes": ["missing-input-response"] };
  }

  const body = new URLSearchParams({ secret, response: token });
  if (remoteip) body.set("remoteip", remoteip);

  try {
    const res = await (fetchImpl || fetch)(SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(10000),
    });
    const outcome = await res.json();
    return outcome && typeof outcome === "object" ? outcome : { success: false };
  } catch (e) {
    console.error("turnstile siteverify failed", e && e.message);
    return { success: false, "error-codes": ["internal-error"] };
  }
}

// Optional: reject tokens issued for another hostname (set TURNSTILE_HOSTNAMES
// to a comma-separated list, e.g. "woodleysolutions.tech,www.woodleysolutions.tech").
function hostnameAllowed(outcome) {
  const list = (process.env.TURNSTILE_HOSTNAMES || "")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!list.length || !outcome.hostname) return true;
  return list.includes(String(outcome.hostname).toLowerCase());
}

module.exports = { verifyTurnstile, hostnameAllowed, SITEVERIFY_URL };
