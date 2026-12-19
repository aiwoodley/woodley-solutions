// Admin check for Netlify Functions.
// Layer 1: Netlify Identity. When a request carries a valid Identity token
//          (Authorization: Bearer <jwt>), Netlify verifies it and puts the
//          user in context.clientContext.user. No valid token → no user.
// Layer 2: an allow-list of admin emails (ADMIN_EMAILS, comma-separated).
//          Anyone who somehow gets an Identity account but isn't listed is
//          still refused.
function adminEmails() {
  return (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function getAdmin(context) {
  const user = context && context.clientContext && context.clientContext.user;
  if (!user || !user.email) return null;
  const email = String(user.email).toLowerCase();
  const allowed = adminEmails();
  if (!allowed.length || !allowed.includes(email)) return null;
  // Token expiry is checked by Netlify, but double-check `exp` when present.
  if (user.exp && Number(user.exp) * 1000 < Date.now()) return null;
  return { email, sub: user.sub };
}

module.exports = { getAdmin, adminEmails };
