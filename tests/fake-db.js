// Tiny in-memory stand-in for the supabase-js query builder, enough for the
// functions' tests. Not a full implementation.
const crypto = require("crypto");

function createFakeDb(seed) {
  const tables = JSON.parse(JSON.stringify(seed || {}));
  const rpcs = {};
  let seq = 0;

  function table(name) { return (tables[name] = tables[name] || []); }

  class Query {
    constructor(name) {
      this.name = name; this.filters = []; this.op = "select"; this.payload = null;
      this.returning = false; this.limitN = null; this.orders = []; this.countHead = false; this.joins = [];
    }
    select(cols, opts) {
      if (this.op === "select") {
        if (opts && opts.head) this.countHead = true;
        const m = /(\w+)\(([^)]*)\)/.exec(cols || "");
        if (m) this.joins.push(m[1]);
      } else this.returning = true;
      return this;
    }
    insert(rows) { this.op = "insert"; this.payload = Array.isArray(rows) ? rows : [rows]; return this; }
    update(patch) { this.op = "update"; this.payload = patch; return this; }
    delete() { this.op = "delete"; return this; }
    upsert(rows) { return this.insert(rows); }
    eq(col, val) { this.filters.push((r) => r[col] === val); return this; }
    gte(col, val) { this.filters.push((r) => r[col] >= val); return this; }
    order(col, opts) { this.orders.push([col, !opts || opts.ascending !== false]); return this; }
    limit(n) { this.limitN = n; return this; }
    match(rows) { return rows.filter((r) => this.filters.every((f) => f(r))); }
    run() {
      const rows = table(this.name);
      if (this.op === "insert") {
        const out = [];
        for (const r of this.payload) {
          const row = { id: r.id || crypto.randomUUID(), created_at: new Date(Date.now() + seq++).toISOString(), ...r };
          if (this.name === "payments" && row.stripe_checkout_session_id &&
              rows.some((x) => x.stripe_checkout_session_id === row.stripe_checkout_session_id)) {
            return { data: null, error: { code: "23505", message: "duplicate key" } };
          }
          if (this.name === "inquiries") row.status = row.status || "new";
          rows.push(row); out.push(row);
        }
        return { data: this.returning ? out : null, error: null };
      }
      const hit = this.match(rows);
      if (this.op === "update") { hit.forEach((r) => Object.assign(r, this.payload)); return { data: this.returning ? hit : null, error: null }; }
      if (this.op === "delete") { tables[this.name] = rows.filter((r) => !hit.includes(r)); return { data: null, error: null }; }
      let out = hit.slice();
      for (const [col, asc] of this.orders.slice().reverse()) {
        out.sort((a, b) => (a[col] > b[col] ? 1 : a[col] < b[col] ? -1 : 0) * (asc ? 1 : -1));
      }
      if (this.limitN != null) out = out.slice(0, this.limitN);
      if (this.countHead) return { data: null, count: hit.length, error: null };
      out = out.map((r) => {
        const copy = { ...r };
        for (const j of this.joins) copy[j] = table(j).find((x) => x.id === r.client_id) || null;
        return copy;
      });
      return { data: out, error: null };
    }
    then(res, rej) { try { return Promise.resolve(this.run()).then(res, rej); } catch (e) { return Promise.reject(e).then(res, rej); } }
  }

  return {
    tables,
    from: (name) => new Query(name),
    rpc: async (fn, args) => ({ data: rpcs[fn](args, tables), error: null }),
    defineRpc: (fn, impl) => { rpcs[fn] = impl; },
  };
}

module.exports = { createFakeDb };
